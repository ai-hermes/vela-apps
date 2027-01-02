import tempfile, unittest
from dataclasses import replace; from pathlib import Path; from unittest.mock import patch; from uuid import uuid4
from main import process_lock; from publisher import publish, publish_followup
from s0 import Rejected, database, dispatch, ingest, route_followup; from services import GitHub, Vela
from test_s0 import POLICY, SECRET, FakeGitHub, FakeVela, envelope, payload
from worker import MAX_FAILURES, POLL_SECONDS, Worker
COMMAND2, COMMAND3 = "/vela repair-link docs/second.md missing.md other.md", "/vela repair-link README.md docs/guide.md docs/other.md"
REPAIR2, REPAIR3 = {"path": "docs/second.md", "old": "missing.md", "new": "other.md"}, {"path": "README.md", "old": "docs/guide.md", "new": "docs/other.md"}
SECOND = b"# Second\n\n[Second](missing.md)\n"; PR_ISSUE = {"id": 46, "number": 1, "state": "open", "pull_request": {}}

class FollowupTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.db_path, self.vela_api, self.now = root / "s0.db", FakeVela(), 1000
        self.vela = Vela(self.vela_api, POLICY.vela_tenant, POLICY.vela_agent)
        self.git = FakeGitHub(root / "demo")
        self.github = lambda mandate: GitHub(self.git, mandate)
        (self.git.path / "docs/second.md").write_bytes(SECOND)
        (self.git.path / "docs/other.md").write_text("# Other\n")
        self.git.git("add", ".")
        self.git.git("commit", "-m", "Add second document")
        signature, raw = envelope(payload())
        with database(self.db_path) as db:
            self.ticket = ingest(db, POLICY, SECRET, "issue_comment", str(uuid4()), signature, raw)["ticket"]
        self.locked(dispatch, self.vela, self.ticket)
        self.locked(publish, POLICY, self.vela, self.github, self.ticket)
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
    def row(self, query, args=()):
        with database(self.db_path) as db:
            return db.execute(query, args).fetchone()
    def rows(self, query, args=()):
        with database(self.db_path) as db:
            return db.execute(query, args).fetchall()
    def worker(self):
        return Worker(self.db_path, replace(POLICY, automation="full"), self.vela_api, self.git,
                      process_lock, clock=lambda: self.now)
    def test_routes_followups_and_triages_out_of_mandate(self):
        issue_receipt = self.followup()
        self.assertEqual((issue_receipt["decision"], issue_receipt["ticket"]), ("followup", self.ticket))
        pr_receipt = self.followup(48, issue=PR_ISSUE)
        self.assertEqual((pr_receipt["decision"], pr_receipt["ticket"]), ("followup", self.ticket))
        self.assertEqual(self.followup(49, "Please refactor the whole docs site", PR_ISSUE), {"decision": "needs_triage"})
        body = payload(COMMAND2)
        body["comment"]["id"], body["sender"], body["comment"]["user"] = 51, {"id": 999, "type": "User"}, {"id": 999, "type": "User"}
        self.assertEqual(self.ingest(body), {"decision": "denied_sender"})
        drifted = payload(COMMAND2)
        drifted["comment"]["id"] = 53
        self.assertEqual(self.ingest(drifted, replace(POLICY, publisher_id=99)), {"decision": "denied_mandate"})
        self.assertEqual(self.row("SELECT COUNT(*) AS n FROM ticket")["n"], 1)
    def test_running_request_uses_input_and_then_publishes(self):
        self.vela_api.status = "admitted"
        fid = self.followup()["followup"]
        with process_lock(self.db_path), database(self.db_path) as db:
            route_followup(db, POLICY, self.vela, self.github, fid)
        assignment = self.vela_api.requests[self.ticket]["id"]
        sent_assignment, sent = self.vela_api.inputs[0]
        self.assertEqual((sent_assignment, sent["kind"], sent["payload"]["mode"]), (assignment, "message", "followUp"))
        self.assertEqual((sent["idempotencyKey"], self.row("SELECT vela_request_id FROM followup WHERE id=?", (fid,))["vela_request_id"]),
                         ("vela-followup:" + fid, assignment))
        self.vela_api.status, self.vela_api.answer = "completed", REPAIR2
        with process_lock(self.db_path), database(self.db_path) as db:
            publish_followup(db, POLICY, self.vela, self.github, fid)
        self.assertEqual((len(self.git.prs), self.row("SELECT status FROM followup WHERE id=?", (fid,))["status"]), (1, "published"))
    def test_merged_pr_is_refreshed_and_denies_followup_before_vela(self):
        self.git.prs[1].update(state="closed", merged=True)
        self.git.prs[1]["head"]["sha"] = "f" * 40
        fid = self.followup()["followup"]
        worker = self.worker()
        self.assertEqual((worker.step(), worker.step()), (True, False))
        self.assertEqual((self.row("SELECT pr_state FROM ticket WHERE id=?", (self.ticket,))["pr_state"],
                          self.row("SELECT status FROM followup WHERE id=?", (fid,))["status"]), ("merged", "denied_thread"))
        self.assertEqual((len(self.vela_api.requests), self.followup(48)), (1, {"decision": "denied_thread"}))
    def test_followup_advance_failure_keeps_ticket_consistent_for_later_followups(self):
        original = self.row("SELECT commit_sha FROM ticket WHERE id=?", (self.ticket,))["commit_sha"]
        self.vela_api.answer = REPAIR2
        first = self.followup()["followup"]
        worker = self.worker()
        self.assertTrue(worker.step())
        original_history = GitHub.verify_base_history
        calls = []
        def flaky(github, pinned, current):
            calls.append(1)
            if len(calls) > 2:
                raise Rejected("temporary GitHub failure")
            return original_history(github, pinned, current)
        with patch.object(GitHub, "verify_base_history", flaky):
            for failures in range(1, MAX_FAILURES + 1):
                self.assertTrue(worker.step())
                row = self.row("SELECT status, failures, next_run FROM followup WHERE id=?", (first,))
                self.assertEqual(row["failures"], failures)
                if failures < MAX_FAILURES:
                    self.now += POLL_SECONDS * 2 ** (failures - 1)
                else:
                    self.assertEqual((row["status"], row["next_run"]), ("failed", None))
            self.assertFalse(worker.step())
        failed_commit = self.row("SELECT commit_sha FROM followup WHERE id=?", (first,))["commit_sha"]
        self.assertEqual(self.row("SELECT commit_sha FROM ticket WHERE id=?", (self.ticket,))["commit_sha"], failed_commit)
        self.vela_api.answer = REPAIR3
        second = self.followup(48, COMMAND3)["followup"]
        self.assertEqual((worker.step(), worker.step()), (True, True))
        self.assertEqual(self.row("SELECT status FROM followup WHERE id=?", (second,))["status"], "published")
        request = next(item for item in self.vela_api.requests.values() if item["requestId"] == second)
        self.assertEqual((len(self.git.prs), request["aggregateId"]), (1, self.ticket))
        self.assertEqual(self.git.git("rev-parse", "vela/" + self.ticket + "^").decode().strip(), failed_commit)

    def test_legacy_database_maps_issue_and_pr_followups_to_existing_ticket(self):
        with database(self.db_path) as db, db:
            db.execute("DELETE FROM subscription")
        issue_receipt = self.followup()
        self.assertEqual((issue_receipt["decision"], issue_receipt["ticket"]), ("followup", self.ticket))
        pr_receipt = self.followup(48, issue=PR_ISSUE)
        self.assertEqual((pr_receipt["decision"], pr_receipt["ticket"]), ("followup", self.ticket))
        with database(self.db_path) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) AS n FROM subscription").fetchone()["n"], 2)
        self.assertEqual(self.followup(), issue_receipt)
        self.assertEqual(self.followup(48, issue=PR_ISSUE), pr_receipt)
        self.assertEqual(self.followup(51)["ticket"], self.ticket)
        self.assertEqual(self.followup(52, issue=PR_ISSUE)["ticket"], self.ticket)
        self.assertEqual(self.row("SELECT COUNT(*) AS n FROM ticket")["n"], 1)
    def test_legacy_ambiguous_issue_routes_to_triage(self):
        with database(self.db_path) as db, db:
            db.execute("INSERT INTO trigger_event VALUES (41, 99, 45, 43, 'legacy', 'accepted')")
            db.execute("INSERT INTO ticket(id, repo_id, comment_id, mandate, prompt) "
                       "SELECT 's0-legacy', repo_id, 99, mandate, prompt FROM ticket WHERE id=?", (self.ticket,))
            db.execute("DELETE FROM subscription")
        self.assertEqual(self.followup(50), {"decision": "needs_triage"})
        self.assertEqual(self.row("SELECT COUNT(*) AS n FROM ticket")["n"], 2)
        self.assertEqual(self.row("SELECT COUNT(*) AS n FROM subscription")["n"], 0)
    def finalize_queued(self, state, merged):
        self.followup(47)
        self.followup(48)
        self.git.prs[1].update(state=state, merged=merged)
        worker = self.worker()
        self.assertEqual((worker.step(), worker.step()), (True, False))
        self.assertEqual([row["status"] for row in self.rows("SELECT status FROM followup ORDER BY rowid")],
                         ["denied_thread", "denied_thread"])
        self.assertEqual(self.row("SELECT pr_state FROM ticket WHERE id=?", (self.ticket,))["pr_state"],
                         "merged" if merged else "closed")
        self.assertEqual(len(self.vela_api.requests), 1)
        self.assertEqual(self.followup(49), {"decision": "denied_thread"})
    def test_merged_pr_finalizes_queued_followups(self):
        self.finalize_queued("closed", True)
    def test_closed_pr_finalizes_queued_followups(self):
        self.finalize_queued("closed", False)

if __name__ == "__main__":
    unittest.main()
