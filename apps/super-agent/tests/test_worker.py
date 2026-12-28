import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from threading import Barrier
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from main import process_lock
from publisher import publish
from s0 import database, ingest, load_ticket
from services import UpstreamError
from test_s0 import POLICY, SECRET, FakeGitHub, FakeVela, envelope, payload
from worker import MAX_FAILURES, POLL_SECONDS, Worker


class Crash(BaseException):
    pass


class ReplyGitHub(FakeGitHub):
    def __init__(self, path):
        super().__init__(path)
        self.comments = []
        self.reply_error = None
        self.hook = lambda method, path: None

    def __call__(self, method, path, body=None, *, missing=False):
        self.hook(method, path)
        if urlsplit(path).path != f"/repos/{POLICY.repository}/issues/7/comments":
            return super().__call__(method, path, body, missing=missing)
        if method == "GET":
            query = parse_qs(urlsplit(path).query)
            size, page = int(query["per_page"][0]), int(query["page"][0])
            return self.comments[(page - 1) * size:page * size]
        assert method == "POST" and set(body) == {"body"}
        self.writes.append((method, "/issues/7/comments", body))
        comment = {**body, "id": len(self.comments) + 100, "user": {"id": POLICY.publisher_id}}
        self.comments.append(comment)
        if self.reply_error:
            raise self.reply_error
        return comment


class WorkerTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.db_path = root / "s0.db"
        self.git = ReplyGitHub(root / "demo")
        self.vela = FakeVela()
        self.now = 1000
        self.policy = replace(POLICY, automation="full")
        signature, raw = envelope(payload())
        with database(self.db_path) as db:
            self.ticket = ingest(db, self.policy, SECRET, "issue_comment", str(uuid4()), signature, raw)["ticket"]

    def worker(self, mode="full"):
        return Worker(self.db_path, replace(self.policy, automation=mode), self.vela, self.git,
                      process_lock, clock=lambda: self.now)

    def row(self, table):
        with database(self.db_path) as db:
            return db.execute("SELECT * FROM " + table).fetchone()

    def finish(self):
        while self.worker().step():
            pass

    def assert_finished_once(self):
        self.assertEqual(len(self.vela.requests), 1)
        self.assertEqual(len(self.git.prs), 1)
        self.assertEqual(len(self.git.comments), 1)
        body = f"Documentation link repair PR: https://github.com/{POLICY.repository}/pull/1"
        self.assertEqual(self.git.comments[0]["body"], body + f"\n\n<!-- vela-s0:ticket={self.ticket} -->")
        self.assertEqual(self.row("outbox")["comment_id"], self.git.comments[0]["id"])
        self.assertEqual(sum(path == "/pulls" for _, path, _ in self.git.writes), 1)
        self.assertEqual(sum(path == "/issues/7/comments" for _, path, _ in self.git.writes), 1)

    def test_off_dispatch_and_full_with_restarts_and_vela_polling(self):
        self.assertEqual(POLICY.automation, "off")
        self.assertFalse(self.worker("off").step())
        self.assertEqual(self.vela.calls, [])
        self.assertTrue(self.worker("dispatch").step())
        self.assertFalse(self.worker("dispatch").step())
        self.assertEqual(self.git.writes, [])
        for status in ("queued", "admitted"):
            self.vela.status = status
            self.assertTrue(self.worker().step())
            self.assertEqual(self.row("worker_progress")["failures"], 0)
            self.assertFalse(self.worker().step())
            self.now += POLL_SECONDS
        self.assertEqual(self.git.writes, [])
        self.vela.status = "completed"
        self.assertTrue(self.worker().step())
        self.assertEqual(len(self.git.prs), 1)
        self.assertEqual(self.git.comments, [])
        self.assertIsNone(self.row("outbox")["comment_id"])
        self.assertTrue(self.worker().step())
        self.assertFalse(self.worker().step())
        self.assert_finished_once()

    def test_restart_after_lost_dispatch_branch_pr_and_reply_responses(self):
        self.vela.lose_submit = True
        with self.assertLogs("worker", "WARNING"):
            self.worker().step()
        self.assertFalse(self.worker().step())
        self.now += POLL_SECONDS
        self.worker().step()
        self.git.lose = "branch"
        with self.assertLogs("worker", "WARNING"):
            self.worker().step()
        self.now += POLL_SECONDS
        self.git.lose = "pr"
        with self.assertLogs("worker", "WARNING"):
            self.worker().step()
        self.assertIsNone(self.row("outbox"))
        self.worker().step()
        self.git.reply_error = UpstreamError("fixture lost reply response")
        with self.assertLogs("worker", "WARNING"):
            self.worker().step()
        self.assertIsNone(self.row("outbox")["comment_id"])
        self.now += POLL_SECONDS
        self.finish()
        self.assert_finished_once()

    def test_crash_after_remote_reply_before_recording_receipt(self):
        self.worker().step()
        self.worker().step()
        self.git.reply_error = Crash()
        with self.assertRaises(Crash):
            self.worker().step()
        self.assertIsNone(self.row("outbox")["comment_id"])
        self.finish()
        self.assert_finished_once()

    def test_two_workers_share_the_process_lock(self):
        start = Barrier(2)

        def run():
            start.wait(timeout=5)
            self.finish()

        with ThreadPoolExecutor(max_workers=2) as pool:
            runs = [pool.submit(run) for _ in range(2)]
            for run_result in runs:
                run_result.result(timeout=15)
        self.assert_finished_once()

    def test_stop_file_blocks_dispatch_and_new_writes_during_publish(self):
        worker = self.worker()
        worker.stop_file.touch()
        self.assertFalse(worker.step())
        self.assertEqual(self.vela.calls, [])
        worker.stop_file.unlink()
        worker.step()

        def stop_after_ref(method, path):
            if method == "GET" and "/git/ref/heads/vela/" in path:
                worker.stop_file.touch()

        self.git.hook = stop_after_ref
        self.assertFalse(worker.step())
        self.assertEqual(self.git.writes, [])
        worker.stop_file.unlink()
        self.git.hook = lambda method, path: None
        worker.step()
        worker.stop_file.touch()
        self.assertFalse(worker.step())
        self.assertEqual(self.git.comments, [])
        worker.stop_file.unlink()
        self.finish()
        self.assert_finished_once()

    def test_uncertain_pr_stays_parked_even_after_manual_reset(self):
        self.worker().step()
        self.git.lose = "before_pr"
        with self.assertLogs("worker", "WARNING"):
            self.worker().step()
            self.worker().step()
        self.assertIsNone(self.row("worker_progress")["next_run"])
        self.assertEqual(self.row("ticket")["pr_attempted"], 1)
        self.assertIsNone(self.row("outbox"))
        with process_lock(self.db_path), database(self.db_path) as db:
            publish(db, self.policy, None, self.worker().github, self.ticket, reconcile_only=True, reset=True)
        self.assertFalse(self.worker().step())
        self.assertEqual(sum(path == "/pulls" for _, path, _ in self.git.writes), 1)

    def test_uncertain_reply_only_retries_lookup_then_parks(self):
        self.worker().step()
        self.worker().step()
        with database(self.db_path) as db, db:
            db.execute("UPDATE outbox SET attempted=1")
        with self.assertLogs("worker", "WARNING"):
            for failures in range(1, MAX_FAILURES + 1):
                self.assertTrue(self.worker().step())
                progress = self.row("worker_progress")
                self.assertEqual(progress["failures"], failures)
                self.assertFalse(self.worker().step())
                if failures < MAX_FAILURES:
                    self.now += POLL_SECONDS * 2 ** (failures - 1)
                    self.assertEqual(progress["next_run"], self.now)
        self.assertIsNone(progress["next_run"])
        self.assertEqual(self.row("outbox")["attempted"], 1)
        self.assertEqual(self.git.comments, [])

    def test_reply_ignores_user_marker_and_requires_current_publisher(self):
        self.worker().step()
        self.worker().step()
        body = self.row("outbox")["body"]
        self.git.comments.extend({"body": body, "id": i, "user": {"id": 43}} for i in range(1, 31))
        self.git.author_email = "foreign@example.test"
        with self.assertLogs("worker", "WARNING"):
            self.worker().step()
        self.assertEqual(len(self.git.comments), 30)
        self.git.author_email = f"{POLICY.publisher_id}+fixture[bot]@users.noreply.github.com"
        self.now += POLL_SECONDS
        self.git.reply_error = Crash()
        with self.assertRaises(Crash):
            self.worker().step()
        self.finish()
        self.assertEqual(len(self.git.comments), 31)
        self.assertEqual(self.row("outbox")["comment_id"], self.git.comments[-1]["id"])

    def test_reply_rechecks_pr_identity_before_github_writes(self):
        self.worker().step()
        self.worker().step()
        self.git.prs[1]["user"]["id"] = 43
        writes = list(self.git.writes)
        with self.assertLogs("worker", "WARNING"):
            self.worker().step()
        self.assertEqual(writes, self.git.writes)
        self.assertEqual(self.row("outbox")["attempted"], 0)

    def test_changed_publisher_comment_with_marker_blocks_duplicate(self):
        self.worker().step()
        self.worker().step()
        self.git.comments.append({"id": 51, "user": {"id": POLICY.publisher_id},
                                  "body": f"Edited reply\n\n<!-- vela-s0:ticket={self.ticket} -->"})
        writes = list(self.git.writes)
        with self.assertLogs("worker", "WARNING"):
            self.worker().step()
        self.assertEqual(writes, self.git.writes)
        self.assertIsNone(self.row("outbox")["comment_id"])

    def test_existing_manual_pr_is_not_backfilled(self):
        worker = self.worker("dispatch")
        worker.step()
        with process_lock(self.db_path), database(self.db_path) as db:
            publish(db, POLICY, worker.vela, worker.github, self.ticket)
        self.assertFalse(self.worker().step())
        self.assertIsNone(self.row("outbox"))
        self.assertEqual(self.git.comments, [])

    def test_pr_record_rolls_back_when_enqueue_fails(self):
        self.worker().step()
        with database(self.db_path) as db, db:
            db.execute("""
                CREATE TRIGGER fail_outbox BEFORE INSERT ON outbox
                BEGIN SELECT RAISE(ABORT, 'fixture outbox failure'); END
            """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.worker().step()
        with database(self.db_path) as db, db:
            ticket, _ = load_ticket(db, self.ticket)
            self.assertIsNone(ticket["pr_number"])
            db.execute("DROP TRIGGER fail_outbox")
        self.finish()
        self.assert_finished_once()
