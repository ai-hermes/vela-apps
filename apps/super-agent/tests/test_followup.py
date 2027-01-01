import tempfile, unittest
from dataclasses import replace
from pathlib import Path
from uuid import uuid4
from main import process_lock
from publisher import publish, publish_followup
from s0 import Rejected, database, dispatch, ingest, route_followup
from services import GitHub, Vela
from test_s0 import POLICY, SECRET, FakeGitHub, FakeVela, envelope, payload
from worker import Worker

COMMAND2 = "/vela repair-link docs/second.md missing.md other.md"
REPAIR2 = {"path": "docs/second.md", "old": "missing.md", "new": "other.md"}
SECOND = b"# Second\n\n[Second](missing.md)\n"
PR_ISSUE = {"id": 46, "number": 1, "state": "open", "pull_request": {}}

class FollowupTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.db_path, self.vela_api = root / "s0.db", FakeVela()
        self.vela = Vela(self.vela_api, POLICY.vela_tenant, POLICY.vela_agent)
        self.git = FakeGitHub(root / "demo")
        (self.git.path / "docs/second.md").write_bytes(SECOND)
        (self.git.path / "docs/other.md").write_text("# Other\n")
        self.git.git("add", ".")
        self.git.git("commit", "-m", "Add second document")
        signature, raw = envelope(payload())
        with database(self.db_path) as db:
            self.ticket = ingest(db, POLICY, SECRET, "issue_comment", str(uuid4()), signature, raw)["ticket"]
        self.locked(dispatch, self.vela, self.ticket)
        self.publish_ticket()

    def locked(self, function, *args):
        with process_lock(self.db_path), database(self.db_path) as db:
            return function(db, *args)

    def ingest(self, body, policy=POLICY):
        signature, raw = envelope(body)
        with database(self.db_path) as db:
            return ingest(db, policy, SECRET, "issue_comment", str(uuid4()), signature, raw)

    def followup(self, comment_id=47, command=COMMAND2, issue=None):
        body = payload(command)
        body["comment"]["id"] = comment_id
        if issue is not None:
            body["issue"] = issue
        return self.ingest(body)

    def publish_ticket(self):
        return self.locked(publish, POLICY, self.vela, lambda m: GitHub(self.git, m), self.ticket)

    def publish_followup(self, followup_id):
        return self.locked(publish_followup, POLICY, self.vela, lambda m: GitHub(self.git, m), followup_id)

    def row(self, query, args=()):
        with database(self.db_path) as db:
            return db.execute(query, args).fetchone()

    def test_routes_followups_and_triages_out_of_mandate(self):
        issue_receipt = self.followup()
        self.assertEqual((issue_receipt["decision"], issue_receipt["ticket"]), ("followup", self.ticket))
        self.assertEqual(self.followup(), issue_receipt)
        pr_receipt = self.followup(48, issue=PR_ISSUE)
        self.assertEqual((pr_receipt["decision"], pr_receipt["ticket"]), ("followup", self.ticket))
        self.assertEqual(self.followup(49, "Please refactor the whole docs site", PR_ISSUE), {"decision": "needs_triage"})
        self.assertEqual(self.followup(50, "/vela repair-link .github/a.md missing.md other.md", PR_ISSUE),
                         {"decision": "needs_triage"})
        body = payload(COMMAND2)
        body["comment"]["id"], body["sender"] = 51, {"id": 999, "type": "User"}
        body["comment"]["user"] = {"id": 999, "type": "User"}
        self.assertEqual(self.ingest(body), {"decision": "denied_sender"})
        drifted = payload(COMMAND2)
        drifted["comment"]["id"] = 53
        self.assertEqual(self.ingest(drifted, replace(POLICY, publisher_id=99)), {"decision": "denied_mandate"})
        self.assertEqual(self.row("SELECT COUNT(*) AS n FROM ticket")["n"], 1)
        self.assertEqual(self.row("SELECT COUNT(*) AS n FROM followup")["n"], 2)

    def test_followup_uses_same_aggregate_and_updates_same_pr(self):
        original = self.row("SELECT commit_sha FROM ticket WHERE id=?", (self.ticket,))["commit_sha"]
        fid = self.followup()["followup"]
        self.vela_api.answer = {**REPAIR2, "new": "another.md"}
        self.locked(route_followup, POLICY, self.vela, fid)
        with self.assertRaisesRegex(Rejected, "exceeds the authorized repair"):
            self.publish_followup(fid)
        self.vela_api.answer = REPAIR2
        self.publish_followup(fid)
        request = next(item for item in self.vela_api.requests.values() if item["requestId"] == fid)
        self.assertEqual(request["aggregateId"], self.ticket)
        self.assertEqual(len(self.git.prs), 1)
        branch = "vela/" + self.ticket
        new_commit = self.row("SELECT commit_sha FROM ticket WHERE id=?", (self.ticket,))["commit_sha"]
        self.assertNotEqual(new_commit, original)
        self.assertEqual(self.git.git("rev-parse", branch + "^").decode().strip(), original)
        self.assertEqual(self.git.git("diff", "--name-only", "main", branch), b"README.md\ndocs/second.md\n")
        self.assertEqual(self.git.git("show", f"{branch}:docs/second.md"), SECOND.replace(b"missing.md", b"other.md"))
        self.assertEqual(self.row("SELECT status FROM followup WHERE id=?", (fid,))["status"], "published")
        self.publish_ticket()

    def test_running_request_uses_input_and_then_publishes(self):
        self.vela_api.status = "admitted"
        fid = self.followup()["followup"]
        self.locked(route_followup, POLICY, self.vela, fid)
        assignment = self.vela_api.requests[self.ticket]["id"]
        sent_assignment, sent = self.vela_api.inputs[0]
        self.assertEqual((sent_assignment, sent["kind"], sent["payload"]["mode"]), (assignment, "message", "followUp"))
        self.assertEqual(sent["idempotencyKey"], "vela-followup:" + fid)
        self.assertEqual(self.row("SELECT vela_request_id FROM followup WHERE id=?", (fid,))["vela_request_id"], assignment)
        self.vela_api.status, self.vela_api.answer = "completed", REPAIR2
        self.publish_followup(fid)
        self.assertEqual(len(self.git.prs), 1)
        self.assertEqual(self.row("SELECT status FROM followup WHERE id=?", (fid,))["status"], "published")

    def test_worker_advances_followups(self):
        self.followup()
        self.vela_api.answer = REPAIR2
        worker = Worker(self.db_path, replace(POLICY, automation="full"), self.vela_api, self.git,
                        process_lock, clock=lambda: 1000)
        self.assertTrue(worker.step())
        self.assertTrue(worker.step())
        self.assertFalse(worker.step())
        self.assertEqual((len(self.git.prs), self.row("SELECT status FROM followup")["status"]), (1, "published"))

if __name__ == "__main__":
    unittest.main()
