import base64
import json
import os
import re
import select
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, redirect_stdout
from http.client import HTTPConnection
from io import StringIO
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import urlencode
from uuid import uuid4

import console
import main
from s0 import Rejected, database, ingest
from test_s0 import FakeVela, POLICY, REPAIR, SECRET, envelope, payload


TOKEN = "fixture-console-secret"
CREDENTIALS = {"S0_CONSOLE_TOKEN": TOKEN, "S0_VELA_TOKEN": "fixture-vela-secret",
               "S0_GITHUB_TOKEN": "fixture-github-secret"}
AUTH = "Basic " + base64.b64encode(f"operator:{TOKEN}".encode()).decode()


class ConsoleTests(unittest.TestCase):
    def setUp(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db_path = directory / "state.sqlite3"
        self.config = directory / "demo.json"
        self.config.write_text(json.dumps({**vars(POLICY), "requester_ids": sorted(POLICY.requester_ids)}))
        self.enterContext(patch.dict(os.environ, CREDENTIALS, clear=True))
        self.lock_attempted = threading.Event()

        @contextmanager
        def observed_lock(path):
            self.lock_attempted.set()
            with main.process_lock(path):
                yield

        self.server = self.enterContext(console.ConsoleServer(0, self.db_path, POLICY, TOKEN, observed_lock))
        worker = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02})
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(self.server.shutdown)
        self.delivery = str(uuid4())
        signature, raw = envelope(payload())
        with database(self.db_path) as db:
            self.ticket = ingest(db, POLICY, SECRET, "issue_comment", self.delivery, signature, raw)["ticket"]
            self.redelivery = str(uuid4())
            ingest(db, POLICY, SECRET, "issue_comment", self.redelivery, signature, raw)
        self.path = f"/tickets/{self.ticket}"

    def request(self, method="GET", path=None, fields=None, headers=None):
        connection = HTTPConnection(*self.server.server_address, timeout=5)
        request_headers = {"Authorization": AUTH, **(headers or {})}
        body = None
        if fields is not None:
            body = urlencode(fields)
            request_headers["Content-Type"] = "application/x-www-form-urlencoded"
        try:
            connection.request(method, path or self.path, body, request_headers)
            response = connection.getresponse()
            return response.status, response.headers, response.read().decode()
        finally:
            connection.close()

    def post(self, action, **fields):
        return self.request("POST", fields={"action": action, "csrf": self.server.csrf, **fields},
                            headers={"Origin": self.server.origin})

    def test_authentication_and_host(self):
        self.assertEqual(self.server.server_address[0], "127.0.0.1")
        for method in ("GET", "POST", "OPTIONS"):
            with self.subTest(method=method):
                status, headers, body = self.request(method, headers={"Authorization": ""})
                self.assertEqual(status, 401)
                self.assertTrue(headers["WWW-Authenticate"].startswith("Basic "))
                self.assertNotIn(self.ticket, body)
        self.assertEqual(self.request(headers={"Authorization": "Basic wrong"})[0], 401)
        self.assertEqual(self.request(headers={"Host": "example.test"})[0], 403)

    def test_cli_console_requires_startup_token(self):
        args = ["main.py", "--config", str(self.config), "--db", str(self.db_path), "console", "--port", "0"]
        with patch.object(sys, "argv", args), patch.dict(os.environ, {"S0_CONSOLE_TOKEN": ""}):
            with self.assertRaisesRegex(ValueError, "set S0_CONSOLE_TOKEN"):
                main.main()

    def test_writes_require_origin_csrf_and_reset_confirmation(self):
        fields = {"action": "dispatch", "csrf": self.server.csrf}
        with patch.object(self.server, "operate") as operate:
            for origin in ("", "null", "http://example.test", "http://" + self.server.host + ".example.test"):
                self.assertEqual(self.request("POST", fields=fields, headers={"Origin": origin})[0], 403)
            origin = {"Origin": self.server.origin}
            self.assertEqual(self.request("POST", headers=origin)[0], 403)
            for invalid in ({"action": "dispatch"}, {**fields, "csrf": "wrong"}, [*fields.items(), ("csrf", "wrong")]):
                self.assertEqual(self.request("POST", fields=invalid, headers=origin)[0], 403)
            self.assertEqual(self.post("reset")[0], 400)
            operate.assert_not_called()

    def test_pages_escape_untrusted_records_and_omit_credentials(self):
        title = '<img src=x onerror="alert(1)">'
        comment = '<script>alert("comment")</script>'
        assignment = str(uuid4())
        vela = FakeVela()
        vela.requests[self.ticket] = {"id": assignment, "tenantId": POLICY.vela_tenant, "agentId": POLICY.vela_agent,
                                      "requestId": self.ticket, "aggregateId": self.ticket,
                                      "lastError": "failed " + CREDENTIALS["S0_VELA_TOKEN"]}
        with database(self.db_path) as db, db:
            db.execute("UPDATE ticket SET assignment_id=?, plan=?, commit_sha=?, pr_attempted=1, pr_number=12, "
                       "pr_state='open' WHERE id=?", (assignment, '{"base":"base-sha"}', "commit-sha", self.ticket))
            # S0 does not store raw title/comment fields. Inject the same strings into rendered record fields.
            db.execute("UPDATE trigger_event SET decision=?", (title,))
            db.execute("UPDATE delivery SET receipt=json_set(receipt, '$.note', ?) WHERE guid=?",
                       (comment + TOKEN, self.delivery))
        with patch("console.JsonAPI", return_value=vela), patch.dict(os.environ, {"S0_GITHUB_TOKEN": ""}):
            status, headers, listing = self.request(path="/")
            self.assertEqual(status, 200)
            self.assertEqual(headers["Cache-Control"], "no-store")
            for value in (self.path, "example/docs-demo#7", "docs/guide.md", "Assigned", assignment,
                          "base-sha", "commit-sha", "12 · open", "pr_attempted", "<td>yes</td>"):
                self.assertIn(value, listing)
            status, _, detail = self.request()
            self.assertEqual(status, 200)
            for value in (self.delivery, self.redelivery, "Check-answer result", "&lt;img", "&lt;script&gt;",
                          "completed", "failed [redacted]",
                          'value="publish" disabled', 'value="reconcile" disabled', 'value="reset" disabled',
                          "An empty lookup alone cannot rule out a request still in flight."):
                self.assertIn(value, detail)
            for value in ("<img", "<script", AUTH, *CREDENTIALS.values()):
                self.assertNotIn(value, listing + detail)
            with patch("console.publish") as publish:
                self.assertEqual(self.post("publish")[0], 303)
                publish.assert_not_called()
                self.assertIn("Set S0_GITHUB_TOKEN", self.request()[2])

    def test_list_uses_stored_state_when_vela_times_out(self):
        assignment = str(uuid4())
        with database(self.db_path) as db, db:
            db.execute("UPDATE ticket SET assignment_id=? WHERE id=?", (assignment, self.ticket))
            db.execute("INSERT INTO console_result (ticket_id, last_error) VALUES (?, ?)",
                       (self.ticket, "dispatch: response unavailable"))
        with patch("services.build_opener") as build_opener:
            opener = build_opener.return_value
            opener.open.side_effect = TimeoutError("Vela is unresponsive")

            status, _, listing = self.request(path="/")
            self.assertEqual(status, 200)
            self.assertIn(f"Assigned<br><code>{assignment}</code>", listing)
            self.assertIn("dispatch: response unavailable", listing)
            build_opener.assert_not_called()

            status, _, detail = self.request()
            self.assertEqual(status, 200)
            self.assertIn("Assigned · status unavailable", detail)
            opener.open.assert_called_once()

    def test_list_paginates_newest_first(self):
        tickets = [self.ticket]
        with database(self.db_path) as db:
            for comment_id in range(100, 100 + console.TICKET_PAGE_SIZE):
                body = payload()
                body["comment"]["id"] = comment_id
                body["issue"] = {**body["issue"], "id": 1000 + comment_id, "number": 1000 + comment_id}
                signature, raw = envelope(body)
                receipt = ingest(db, POLICY, SECRET, "issue_comment", str(uuid4()), signature, raw)
                tickets.append(receipt["ticket"])
        ticket_links = r'href="/tickets/(s0-[0-9a-f]{32})"'
        status, _, listing = self.request(path="/")
        self.assertEqual(status, 200)
        self.assertIn("Not dispatched", listing)
        self.assertEqual(re.findall(ticket_links, listing), tickets[:0:-1])
        older = re.search(r'href="(/\?before=[0-9]+)">Older tickets</a>', listing)
        self.assertIsNotNone(older)
        status, _, listing = self.request(path=older[1])
        self.assertEqual(status, 200)
        self.assertEqual(re.findall(ticket_links, listing), tickets[:1])
        self.assertIn('<a href="/">Newest tickets</a>', listing)
        self.assertNotIn("Older tickets</a>", listing)
        self.assertEqual(self.request(path="/?before=9223372036854775808")[0], 400)

    def test_actions_match_cli_and_save_check_outcome(self):
        dispatch = Mock(return_value="assignment")
        check = Mock(return_value=REPAIR)
        publish = Mock(return_value={"state": "uncertain"})
        for module in (main, console):
            self.enterContext(patch.multiple(module, dispatch=dispatch, read_candidate=check, publish=publish))
        for action, service, cli_args in (
            ("dispatch", dispatch, ["dispatch", self.ticket]),
            ("check-answer", check, ["check-answer", self.ticket]),
            ("publish", publish, ["publish", self.ticket]),
            ("reconcile", publish, ["reconcile", self.ticket]),
            ("reset", publish, ["reconcile", self.ticket, "--reset"]),
        ):
            with self.subTest(action=action):
                service.reset_mock()
                args = ["main.py", "--config", str(self.config), "--db", str(self.db_path), *cli_args]
                stdout = StringIO()
                with patch.object(sys, "argv", args), redirect_stdout(stdout):
                    main.main()
                cli_call = service.call_args
                service.reset_mock()
                status, headers, body = self.post(action, **({"confirmed": "yes"} if action == "reset" else {}))
                self.assertEqual((status, headers["Location"], body), (303, self.path, ""))
                service.assert_called_once()
                self.assertEqual(service.call_args.kwargs, cli_call.kwargs)
                if service is publish:
                    self.assertEqual(service.call_args.args[1], cli_call.args[1])
                    self.assertEqual(service.call_args.args[-1], self.ticket)
                    self.assertEqual(service.call_args.args[2] is None, cli_call.args[2] is None)
                with database(self.db_path) as db:
                    row = db.execute("SELECT * FROM console_result WHERE ticket_id=?", (self.ticket,)).fetchone()
                    self.assertEqual(json.loads(row["last_result"].split(": ", 1)[1]), json.loads(stdout.getvalue()))
        self.assertIn("docs/guide.md", self.request()[2].split("Check-answer result", 1)[1])
        check.side_effect = Rejected("<invalid answer> " + TOKEN)
        self.assertEqual(self.post("check-answer")[0], 303)
        self.assertIn("&lt;invalid answer&gt; [redacted]", self.request()[2])

    def test_console_waits_for_cli_process_lock(self):
        script = """
import sys
import main
def dispatch(*args):
    print('locked', flush=True)
    sys.stdin.readline()
main.dispatch = dispatch
main.main()
"""
        argv = [sys.executable, "-c", script, "--config", str(self.config), "--db", str(self.db_path),
                "dispatch", self.ticket]
        console_dispatched = threading.Event()

        def dispatch_console(*args):
            console_dispatched.set()
            return "console-assignment"

        with subprocess.Popen(argv, cwd=Path(main.__file__).parent, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, text=True) as cli:
            try:
                self.assertTrue(select.select([cli.stdout], [], [], 5)[0], "CLI did not reach dispatch")
                self.assertEqual(cli.stdout.readline().strip(), "locked")
                with patch("console.dispatch", side_effect=dispatch_console) as dispatch:
                    with ThreadPoolExecutor(1) as pool:
                        pending = pool.submit(self.post, "dispatch")
                        try:
                            self.assertTrue(self.lock_attempted.wait(3))
                            self.assertFalse(console_dispatched.wait(0.2), "console dispatched while CLI held the lock")
                            self.assertFalse(pending.done())
                        finally:
                            cli.stdin.close()
                        self.assertEqual(pending.result(timeout=5)[0], 303)
                    dispatch.assert_called_once()
                self.assertEqual(cli.wait(timeout=5), 0)
            finally:
                if cli.poll() is None:
                    cli.kill()
