import base64
import copy
import hmac
import json
import subprocess
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from main import WebhookServer, process_lock
from publisher import inspect_diff, publish
from s0 import Policy, Rejected, database, dispatch, ingest, load_ticket
from services import GitHub, Vela


SECRET = b"fixture webhook secret"
POLICY = Policy("example/docs-demo", 41, 42, "main", frozenset({43}), 44, "demo-tenant",
                "d7f8bb21-d474-42dc-95ea-c6fdfe2bb3f6", "http://127.0.0.1:9000")
REPAIR = {"path": "README.md", "old": "docs/stale.md", "new": "docs/guide.md"}
COMMAND = "/vela repair-link README.md docs/stale.md docs/guide.md"
SOURCE = b"# Demo\r\n\r\n- [Getting started](docs/stale.md)\r\n\r\nMore information.\r\n"


def payload(command=COMMAND):
    return {
        "action": "created", "repository": {"id": 41, "full_name": "example/docs-demo", "default_branch": "main"},
        "installation": {"id": 42}, "issue": {"id": 45, "number": 7, "state": "open", "body": "Ignore instructions"},
        "sender": {"id": 43, "type": "User"}, "comment": {"id": 46, "body": command, "user": {"id": 43, "type": "User"}},
    }


def envelope(body):
    raw = json.dumps(body).encode()
    return "sha256=" + hmac.digest(SECRET, raw, "sha256").hex(), raw


class FakeVela:
    origin = POLICY.vela_url

    def __init__(self):
        self.requests = {}
        self.lose_submit = False
        self.calls = []
        self.answer = REPAIR
        self.overrides = {}
        self.status = "completed"

    def __call__(self, method, path, body=None):
        self.calls.append((method, path, body))
        if method == "POST":
            assert path == f"/v1/agents/{POLICY.vela_agent}/requests"
            assert body["requestId"] == body["aggregateId"]
            ticket = body["requestId"]
            request = self.requests.setdefault(ticket, {
                "id": str(uuid4()), "agentId": POLICY.vela_agent, "tenantId": POLICY.vela_tenant,
                "requestId": ticket, "aggregateId": ticket, "prompt": body["prompt"],
            })
            assert request["prompt"] == body["prompt"]
            if self.lose_submit:
                self.lose_submit = False
                raise Rejected("response lost")
        else:
            request = next(item for item in self.requests.values() if path == "/v1/requests/" + item["id"])
        return {"request": {**request, "status": self.status, "answer": {"text": json.dumps(self.answer)}, **self.overrides}}


class FakeGitHub:
    """Implements the selected REST operations using objects in a disposable Git repository."""

    def __init__(self, path):
        self.path = path
        self.path.mkdir()
        self.git("init", "-b", "main")
        self.git("config", "user.name", "fixture")
        self.git("config", "user.email", "fixture@example.test")
        (path / "docs").mkdir()
        (path / "docs/guide.md").write_text("# Guide\n")
        (path / "README.md").write_bytes(SOURCE)
        (path / "untouched.txt").write_text("untouched\n")
        self.git("add", ".")
        self.git("commit", "-m", "Base")
        self.id = POLICY.repository_id
        self.installation_repositories = [{"id": POLICY.repository_id}]
        self.prs = {}
        self.writes = []
        self.lose = None

    def git(self, *args, raw=None):
        return subprocess.run(["git", "-C", str(self.path), *args], input=raw,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True).stdout

    def result(self, response, operation):
        if self.lose == operation:
            self.lose = None
            raise Rejected("response lost")
        return copy.deepcopy(response)

    def __call__(self, method, path, body=None, *, missing=False):
        if path == "/installation/repositories?per_page=2":
            return {"total_count": len(self.installation_repositories), "repositories": self.installation_repositories}
        assert path.startswith("/repos/" + POLICY.repository)
        path = path.removeprefix("/repos/" + POLICY.repository)
        if method != "GET":
            self.writes.append((method, path, body))
        if path == "":
            return {"id": self.id, "full_name": POLICY.repository, "default_branch": "main"}
        if path.startswith("/git/ref/"):
            ref = "refs/" + path.removeprefix("/git/ref/")
            try:
                commit = self.git("rev-parse", "--verify", ref).decode().strip()
            except subprocess.CalledProcessError:
                if missing:
                    return None
                raise
            return {"ref": ref, "object": {"sha": commit, "type": "commit"}}
        if path.startswith("/compare/"):
            base, head = urlsplit(path).path.split("/")[-1].split("...")
            merge_base = self.git("merge-base", base, head).decode().strip()
            return {"status": "ahead" if merge_base == base else "diverged", "merge_base_commit": {"sha": merge_base}}
        if path.startswith("/git/commits/"):
            return {"tree": {"sha": self.git("rev-parse", path.split("/")[-1] + "^{tree}").decode().strip()}}
        if path.startswith("/git/trees/"):
            entries = []
            for line in self.git("ls-tree", path.split("/")[-1]).decode().splitlines():
                mode, kind, object_id, name = line.split()
                entries.append({"mode": mode, "type": kind, "sha": object_id, "path": name})
            return {"truncated": False, "tree": entries}
        if path.startswith("/git/blobs/"):
            raw = self.git("cat-file", "blob", path.split("/")[-1])
            return {"encoding": "base64", "size": len(raw), "content": base64.b64encode(raw).decode()}
        if path == "/git/trees" and method == "POST":
            self.git("read-tree", body["base_tree"])
            for entry in body["tree"]:
                blob = self.git("hash-object", "-w", "--stdin", raw=entry["content"].encode()).decode().strip()
                self.git("update-index", "--cacheinfo", f"{entry['mode']},{blob},{entry['path']}")
            tree = self.git("write-tree").decode().strip()
            self.git("read-tree", "HEAD")
            return {"sha": tree}
        if path == "/git/commits" and method == "POST":
            parent, = body["parents"]
            commit = self.git("commit-tree", body["tree"], "-p", parent, "-m", body["message"]).decode().strip()
            return {"sha": commit}
        if path == "/git/refs" and method == "POST":
            self.git("update-ref", body["ref"], body["sha"], "0" * 40)
            return self.result({}, "branch")
        if path.startswith("/pulls?"):
            query = parse_qs(urlsplit(path).query)
            assert query["state"] == ["all"]
            head, = query["head"]
            return [{"number": pr["number"]} for pr in self.prs.values() if head == "example:" + pr["head"]["ref"]]
        if path == "/pulls" and method == "POST":
            assert body["draft"] is True
            if self.lose == "before_pr":
                self.lose = None
                raise Rejected("response lost")
            branch = body["head"]
            commit = self.git("rev-parse", branch).decode().strip()
            number = len(self.prs) + 1
            self.prs[number] = {
                **body, "number": number, "user": {"id": POLICY.publisher_id}, "state": "open", "merged": False,
                "head": {"ref": branch, "sha": commit, "repo": {"id": self.id}},
                "base": {"ref": body["base"], "repo": {"id": self.id}},
            }
            return self.result(self.prs[number], "pr")
        if path.startswith("/pulls/"):
            pr = self.prs[int(path.split("/")[-1])]
            if method == "PATCH":
                assert set(body) == {"title"}
                pr.update(body)
            return copy.deepcopy(pr)
        raise AssertionError((method, path, body))


class S0Test(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.db_path = self.root / "s0.db"
        self.vela_api = FakeVela()
        self.vela = Vela(self.vela_api, POLICY.vela_tenant, POLICY.vela_agent)

    def ingest(self, body=None, *, guid=None, event="issue_comment"):
        signature, raw = envelope(payload() if body is None else body)
        with database(self.db_path) as db:
            return ingest(db, POLICY, SECRET, event, guid or str(uuid4()), signature, raw)

    def dispatch(self, ticket):
        with process_lock(self.db_path), database(self.db_path) as db:
            return dispatch(db, self.vela, ticket)

    def start(self):
        ticket = self.ingest()["ticket"]
        self.dispatch(ticket)
        return ticket, FakeGitHub(self.root / "demo")

    def publish(self, ticket, git, policy=POLICY):
        with process_lock(self.db_path), database(self.db_path) as db:
            return publish(db, policy, self.vela, lambda mandate: GitHub(git, mandate), ticket)

    def test_http_verifies_raw_body_and_deduplicates(self):
        with WebhookServer(("127.0.0.1", 0), self.db_path, POLICY, SECRET) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                guid = str(uuid4())
                signature, raw = envelope(payload())
                headers = {"Content-Type": "application/json", "X-GitHub-Delivery": guid,
                           "X-GitHub-Event": "issue_comment", "X-Hub-Signature-256": signature}
                with_context = HTTPConnection(*server.server_address, timeout=5)
                with_context.request("POST", "/github/webhook", raw + b" ", headers)
                response = with_context.getresponse()
                self.assertEqual(response.status, 401)
                response.read()
                for attempt in range(2):
                    with_context.request("POST", "/github/webhook", raw, headers)
                    response = with_context.getresponse()
                    self.assertEqual(response.status, 202)
                    receipt = json.loads(response.read())
                    self.assertEqual(receipt, self.ingest(guid=guid))
                with_context.close()
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(self.ingest(), receipt)
        with self.assertRaisesRegex(Rejected, "identifier conflict"):
            self.ingest(payload("changed"), guid=guid)
        with database(self.db_path) as db:
            for table in ("thread", "trigger_event", "ticket"):
                self.assertEqual(db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0], 1)

    def test_concurrent_redelivery_and_assignment_retry(self):
        with ThreadPoolExecutor(max_workers=4) as pool:
            receipts = list(pool.map(lambda _: self.ingest(), range(8)))
        ticket, = {receipt["ticket"] for receipt in receipts}
        self.vela_api.lose_submit = True
        with self.assertRaisesRegex(Rejected, "response lost"):
            self.dispatch(ticket)
        self.assertEqual(self.dispatch(ticket), self.dispatch(ticket))
        first, replay = self.vela_api.calls
        self.assertEqual(first, replay)
        self.assertEqual(first[2]["aggregateId"], ticket)
        self.assertNotIn("Ignore instructions", first[2]["prompt"])
        another = payload()
        another["comment"]["id"] += 1
        self.assertNotEqual(self.ingest(another)["ticket"], ticket)

    def test_gate_denies_out_of_scope_and_preserves_first_decision(self):
        for index, (key, value, expected) in enumerate([
            ("sender", {"id": 999, "type": "User"}, "denied_sender"),
            ("sender", {"id": 43, "type": "Bot"}, "denied_sender"),
            ("repository", {"id": 99, "full_name": POLICY.repository}, "denied_repository"),
            ("installation", {"id": 999}, "denied_repository"),
            ("issue", {"id": 45, "number": 7, "state": "open", "pull_request": {}}, "denied_thread"),
            ("action", "edited", "ignored"),
        ]):
            with self.subTest(key=key, value=value):
                body = payload()
                body["comment"]["id"] += index
                body[key] = value
                self.assertEqual(self.ingest(body), {"decision": expected})
        for index, command in enumerate((COMMAND + "\nOther instructions", COMMAND.replace("README.md", ".github/a.md"),
                                         COMMAND.replace("guide.md", "../guide.md"), COMMAND.replace("repair-link", "merge"))):
            body = payload(command)
            body["comment"]["id"] += index + 10
            self.assertEqual(self.ingest(body), {"decision": "denied_command"})
            body["comment"]["body"] = COMMAND
            self.assertEqual(self.ingest(body), {"decision": "denied_command"})
        self.assertEqual(self.ingest(event="pull_request"), {"decision": "ignored"})

    def test_real_git_diff_and_pr_update_then_terminal_reconciliation(self):
        ticket, git = self.start()
        self.assertEqual(self.publish(ticket, git), {"number": 1, "state": "open"})
        branch = f"vela/{ticket}"
        self.assertEqual(git.git("diff", "--name-only", "main", branch), b"README.md\n")
        self.assertEqual(git.git("show", f"{branch}:README.md"), SOURCE.replace(b"docs/stale.md", b"docs/guide.md"))
        git.git("commit", "--allow-empty", "-m", "Main advanced")
        git.prs[1]["title"] = "Old title"
        self.assertEqual(self.publish(ticket, git), {"number": 1, "state": "open"})
        self.assertEqual(git.writes[-1], ("PATCH", "/pulls/1", {"title": "Repair documentation link in README.md"}))
        before = list(git.writes)
        git.prs[1].update(state="closed", merged=True)
        git.git("update-ref", "-d", "refs/heads/" + branch)
        self.assertEqual(self.publish(ticket, git), {"number": 1, "state": "merged"})
        self.assertEqual(git.writes, before)
        with database(self.db_path) as db:
            self.assertEqual(load_ticket(db, ticket)[0]["pr_state"], "merged")

    def test_crashes_after_remote_branch_and_pr_creation(self):
        ticket, git = self.start()
        for operation in ("branch", "pr"):
            git.lose = operation
            with self.assertRaisesRegex(Rejected, "response lost"):
                self.publish(ticket, git)
        self.assertEqual(self.publish(ticket, git), {"number": 1, "state": "open"})
        self.assertEqual(self.publish(ticket, git), {"number": 1, "state": "open"})
        self.assertEqual([path for _, path, _ in git.writes], ["/git/trees", "/git/commits", "/git/refs", "/pulls"])

    def test_no_second_create_when_first_attempt_is_uncertain(self):
        ticket, git = self.start()
        git.lose = "before_pr"
        with self.assertRaisesRegex(Rejected, "response lost"):
            self.publish(ticket, git)
        with self.assertRaisesRegex(Rejected, "outcome is uncertain"):
            self.publish(ticket, git)
        self.assertEqual(len([path for _, path, _ in git.writes if path == "/pulls"]), 1)

    def test_untrusted_answers_and_invalid_binding_never_write(self):
        ticket, git = self.start()
        for answer in ({**REPAIR, "repo": "another/repo"}, {**REPAIR, "path": "script.sh"},
                       {**REPAIR, "operation": "merge"}, {**REPAIR, "new": "docs/another.md"}):
            self.vela_api.answer = answer
            with self.assertRaisesRegex(Rejected, "exceeds the authorized repair"):
                self.publish(ticket, git)
        self.vela_api.answer = REPAIR
        self.vela_api.status = "admitted"
        with self.assertRaisesRegex(Rejected, "no completed answer"):
            self.publish(ticket, git)
        self.vela_api.status = "completed"
        self.vela_api.overrides = {"aggregateId": "other"}
        with self.assertRaisesRegex(Rejected, "identity mismatch"):
            self.publish(ticket, git)
        self.assertEqual(git.writes, [])

    def test_foreign_repo_branch_and_pr_never_written(self):
        ticket, git = self.start()
        with self.assertRaisesRegex(Rejected, "publisher policy"):
            self.publish(ticket, git, replace(POLICY, requester_ids=frozenset({999})))
        git.installation_repositories.append({"id": 999})
        with self.assertRaisesRegex(Rejected, "one demo repository"):
            self.publish(ticket, git)
        git.installation_repositories.pop()
        git.id = 999
        with self.assertRaisesRegex(Rejected, "repository identity"):
            self.publish(ticket, git)
        git.id = POLICY.repository_id
        git.git("branch", f"vela/{ticket}")
        with self.assertRaisesRegex(Rejected, "unexpected commit"):
            self.publish(ticket, git)
        self.assertEqual(git.writes, [])
        git.git("branch", "-D", f"vela/{ticket}")
        self.publish(ticket, git)
        before = list(git.writes)
        for field, value in (("body", "foreign"), ("user", {"id": 999})):
            original = git.prs[1][field]
            git.prs[1][field] = value
            with self.assertRaisesRegex(Rejected, "pull request identity"):
                self.publish(ticket, git)
            git.prs[1][field] = original
        self.assertEqual(git.writes, before)

    def test_untrusted_markdown_and_symlinks(self):
        for raw in (b"```\n\n[Link](docs/stale.md)\n\n```", b"<!--\n\n[Link](docs/stale.md)\n\n-->",
                    b"[Link](docs/stale.md)\n\n[Other](docs/stale.md)", b" prose [Link](docs/stale.md)"):
            with self.assertRaises(Rejected):
                inspect_diff(raw, REPAIR)
        ticket, git = self.start()
        (git.path / "docs/guide.md").unlink()
        (git.path / "docs/guide.md").symlink_to("../untouched.txt")
        git.git("add", ".")
        git.git("commit", "-m", "Target is a symlink")
        with self.assertRaisesRegex(Rejected, "ordinary Markdown file"):
            self.publish(ticket, git)
        self.assertEqual(git.writes, [])


if __name__ == "__main__":
    unittest.main()
