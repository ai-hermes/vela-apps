"""Loopback-only operator console for Super Agent S0."""

import base64
import hmac
import json
import os
import re
import secrets
import sqlite3
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote

from publisher import publish
from s0 import Rejected, database, dispatch, json_load, load_ticket, read_candidate, verify_assignment
from services import GitHub, JsonAPI, Vela


TICKET_PATH = re.compile(r"/tickets/(s0-[0-9a-f]{32})")
TICKET_LIST_PATH = re.compile(r"/(?:\?before=([0-9]{1,19}))?")
TICKET_PAGE_SIZE = 50
ACTIONS = ("dispatch", "check-answer", "publish", "reconcile")
GITHUB_ACTIONS = ("publish", "reconcile", "reset")
RESET_WARNING = (
    "An empty lookup alone cannot rule out a request still in flight. Reset only after confirming the earlier "
    "request can no longer complete. Reset clears local creation intent and preserves the inspected plan, "
    "commit and any existing branch. Only a subsequent explicit publish can attempt creation again."
)
CONSOLE_SCHEMA = """
CREATE TABLE IF NOT EXISTS console_result (
    ticket_id TEXT PRIMARY KEY REFERENCES ticket(id),
    last_error TEXT, last_result TEXT, check_result TEXT
)
"""
STYLE = """
:root{background:#f8fafc;color:#1e293b;font:16px/1.5 system-ui,sans-serif}
body{max-width:88rem;margin:2rem auto;padding:0 1rem} a{color:#184eba}
section,.scroll{background:white;border:1px solid #cbd5e1;border-radius:.5rem;margin:1rem 0}
section{padding:1rem} .scroll{overflow:auto} table{border-collapse:collapse;width:100%}
th,td{text-align:left;vertical-align:top;padding:.65rem;border-bottom:1px solid #e2e8f0}
th{background:#e9eff8} code,pre,td,dd{overflow-wrap:anywhere} pre{white-space:pre-wrap}
dt{font-weight:bold} dd{margin:0 0 .5rem} button{min-height:44px;margin:.25rem;padding:0 .75rem}
summary{cursor:pointer;color:#922d16} :focus-visible{outline:3px solid #2563eb;outline-offset:2px}
"""


def env_token(name):
    value = os.environ.get(name, "")
    return value if "\n" not in value and "\r" not in value else ""


class ConsoleServer(ThreadingHTTPServer):
    def __init__(self, port, db_path, policy, token, process_lock):
        self.db_path, self.policy, self.process_lock = db_path, policy, process_lock
        self.token = token
        self.basic = base64.b64encode(f"operator:{token}".encode())
        self.csrf = secrets.token_urlsafe(32)
        with database(db_path) as db, db:
            db.execute(CONSOLE_SCHEMA)
        super().__init__(("127.0.0.1", port), ConsoleHandler)
        self.host = "127.0.0.1" if self.server_port == 80 else f"127.0.0.1:{self.server_port}"
        self.origin = "http://" + self.host

    def vela(self, token):
        return Vela(JsonAPI(self.policy.vela_url, token), self.policy.vela_tenant, self.policy.vela_agent)

    def request_status(self, ticket, mandate):
        if not ticket["assignment_id"]:
            return "Not dispatched", None
        token = env_token("S0_VELA_TOKEN")
        if not token:
            return "Assigned · S0_VELA_TOKEN required for status", None
        try:
            vela = self.vela(token)
            vela.check_binding(mandate)
            request = vela.request(ticket["assignment_id"])
            if verify_assignment(request, ticket["id"], mandate) != ticket["assignment_id"]:
                raise Rejected("Vela assignment ID mismatch")
            status = request.get("status")
            error = request.get("lastError")
            if status in ("queued", "admitted", "completed", "failed"):
                return status, error if isinstance(error, str) else None
        except (Rejected, ValueError, KeyError, TypeError):
            pass
        return "Assigned · status unavailable", None

    def redact(self, text):
        credentials = (self.token, self.basic.decode(), *(env_token(name) for name in (
            "S0_VELA_TOKEN", "S0_GITHUB_TOKEN", "S0_WEBHOOK_SECRET",
        )))
        for value in sorted(filter(None, credentials), key=len, reverse=True):
            text = text.replace(value, "[redacted]")
        return text

    def operate(self, action, ticket_id):
        vela_token, github_token = env_token("S0_VELA_TOKEN"), env_token("S0_GITHUB_TOKEN")
        with self.process_lock(self.db_path), database(self.db_path) as db:
            ticket, mandate = load_ticket(db, ticket_id)
            error, result = None, None
            try:
                if action in GITHUB_ACTIONS and not github_token:
                    raise Rejected("Set S0_GITHUB_TOKEN for this action")
                vela = None
                if action in ("dispatch", "check-answer", "publish"):
                    if not vela_token:
                        raise Rejected("Set S0_VELA_TOKEN for this action")
                    vela = self.vela(vela_token)
                if action == "dispatch":
                    result = {"assignment": dispatch(db, vela, ticket_id)}
                elif action == "check-answer":
                    result = {"repair": read_candidate(vela, ticket, mandate)}
                else:
                    api = JsonAPI("https://api.github.com", github_token, github=True)
                    result = publish(db, self.policy, vela, lambda mandate: GitHub(api, mandate), ticket_id,
                                     reconcile_only=action != "publish", reset=action == "reset")
            except Rejected as exc:
                error = self.redact(f"{action}: {exc}")[:2048]
            except (ValueError, KeyError, TypeError, OSError, sqlite3.Error):
                error = f"{action}: configuration, upstream response or local state unavailable"
            output = error or self.redact(f"{action}: {json.dumps(result, ensure_ascii=False)}")
            with db:
                db.execute("""
                    INSERT INTO console_result VALUES (?, ?, ?, ?)
                    ON CONFLICT(ticket_id) DO UPDATE SET last_error=excluded.last_error,
                        last_result=excluded.last_result,
                        check_result=COALESCE(excluded.check_result, console_result.check_result)
                """, (ticket_id, error, output, output if action == "check-answer" else None))


class ConsoleHandler(BaseHTTPRequestHandler):
    timeout = 5

    def log_message(self, format, *args):
        pass  # Request paths and malformed headers can contain credentials.

    def header(self, name):
        values = self.headers.get_all(name, [])
        return values[0] if len(values) == 1 else ""

    def parse_request(self):
        if not super().parse_request():
            return False
        scheme, _, value = self.header("Authorization").partition(" ")
        if scheme.lower() != "basic" or not hmac.compare_digest(value.encode(), self.server.basic):
            self.page(401, "Authentication required",
                      headers={"WWW-Authenticate": 'Basic realm="Super Agent", charset="UTF-8"'})
            return False
        if self.header("Host") != self.server.host:
            self.page(403, "Invalid host")
            return False
        return True

    def text(self, value):
        return escape(self.server.redact(str(value))) if value is not None else "—"

    def page(self, status, title, body="", headers=None):
        raw = f'''<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>{title} | Super Agent</title>
<style>{STYLE}</style><main><nav><a href="/">Super Agent S0 · Tickets</a></nav><h1>{title}</h1>{body}</main></html>'''.encode()
        if status == 303:
            raw = b""
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; "
                         "form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(raw)

    def do_GET(self):
        listing = TICKET_LIST_PATH.fullmatch(self.path)
        detail = TICKET_PATH.fullmatch(self.path)
        try:
            if listing:
                before = int(listing[1]) if listing[1] else None
                if before is not None and not 0 < before <= 2**63 - 1:
                    self.page(400, "Invalid ticket page")
                    return
                self.ticket_list(before)
            elif detail:
                self.ticket_detail(detail[1])
            else:
                self.page(404, "Page not found")
        except Rejected as exc:
            self.page(exc.status, "Ticket not found")
        except sqlite3.Error:
            self.page(503, "Console database unavailable")

    def do_POST(self):
        if self.header("Origin") != self.server.origin:
            self.page(403, "Same-origin request required")
            return
        size = self.header("Content-Length")
        if (self.header("Content-Type") != "application/x-www-form-urlencoded"
                or self.headers.get_all("Transfer-Encoding") or not re.fullmatch(r"[0-9]{1,4}", size)
                or int(size) > 1024):
            self.page(403, "CSRF verification failed")
            return
        try:
            raw = self.rfile.read(int(size))
            if len(raw) != int(size):
                raise ValueError("incomplete form")
            fields = parse_qs(raw.decode("ascii"), max_num_fields=3, keep_blank_values=True)
        except (ValueError, TimeoutError):
            self.page(403, "CSRF verification failed")
            return
        csrf = fields.get("csrf", [])
        if len(csrf) != 1 or not hmac.compare_digest(csrf[0].encode(), self.server.csrf.encode()):
            self.page(403, "CSRF verification failed")
            return
        path = TICKET_PATH.fullmatch(self.path)
        if not path:
            self.page(404, "Page not found")
            return
        actions = fields.get("action", [])
        if (len(actions) != 1 or actions[0] not in (*ACTIONS, "reset")
                or (actions == ["reset"] and fields.get("confirmed") != ["yes"])):
            self.page(400, "Invalid or unconfirmed action")
            return
        try:
            self.server.operate(actions[0], path[1])
        except Rejected as exc:
            self.page(exc.status, "Ticket not found")
            return
        except sqlite3.Error:
            self.page(503, "Console database unavailable")
            return
        self.page(303, "Action recorded", headers={"Location": self.path})

    def summary(self, ticket, mandate, status, vela_error=None):
        repo, number = mandate["repository"], mandate["issue_number"]
        issue = f"https://github.com/{quote(self.server.redact(repo))}/issues/{quote(self.server.redact(str(number)), safe='')}"
        repair = mandate["repair"]
        return {
            "Source issue": f'<a href="{escape(issue)}">{self.text(f"{repo}#{number}")}</a>',
            "Mandate": f'{self.text(repair["path"])} · {self.text(repair["old"])} → {self.text(repair["new"])}',
            "Vela request": f'{self.text(status)}<br><code>{self.text(ticket["assignment_id"])}</code>',
            "Plan and commit": f'<code>{self.text(ticket["plan"])}<br>{self.text(ticket["commit_sha"])}</code>',
            "PR number and state": f'{self.text(ticket["pr_number"])} · {self.text(ticket["pr_state"])}',
            "pr_attempted": "yes" if ticket["pr_attempted"] else "no",
            "Last error": self.text(ticket["last_error"] or vela_error),
        }

    def ticket_list(self, before):
        where = "WHERE ticket.rowid < ?" if before is not None else ""
        limit = TICKET_PAGE_SIZE + 1
        params = (before, limit) if before is not None else (limit,)
        with database(self.server.db_path) as db:
            tickets = db.execute(f"""
                SELECT ticket.rowid AS list_rowid, ticket.*, console_result.last_error
                FROM ticket LEFT JOIN console_result ON ticket.id=ticket_id
                {where} ORDER BY ticket.rowid DESC LIMIT ?
            """, params).fetchall()
        if not tickets:
            body = ('<p>No older tickets. <a href="/">Newest tickets</a></p>' if before is not None
                    else "<p>No tickets have been recorded.</p>")
            self.page(200, "Tickets", body)
            return
        rows = []
        for ticket in tickets[:TICKET_PAGE_SIZE]:
            status = "Assigned" if ticket["assignment_id"] else "Not dispatched"
            summary = self.summary(ticket, json_load(ticket["mandate"]), status)
            cells = "".join(f"<td>{value}</td>" for value in summary.values())
            link = f'/tickets/{quote(ticket["id"], safe="")}'
            rows.append(f'<tr><th scope="row"><a href="{link}">{self.text(ticket["id"])}</a></th>{cells}</tr>')
        headers = "".join(f'<th scope="col">{label}</th>' for label in ("Ticket", *summary))
        links = []
        if before is not None:
            links.append('<a href="/">Newest tickets</a>')
        if len(tickets) > TICKET_PAGE_SIZE:
            next_before = tickets[TICKET_PAGE_SIZE - 1]["list_rowid"]
            links.append(f'<a href="/?before={next_before}">Older tickets</a>')
        pagination = f'<nav aria-label="Ticket pages">{" · ".join(links)}</nav>' if links else ""
        self.page(200, "Tickets", '<div class="scroll" tabindex="0" role="region" aria-label="Ticket list">'
                  f'<table><thead><tr>{headers}</tr></thead><tbody>{"".join(rows)}</tbody></table></div>{pagination}')

    def ticket_detail(self, ticket_id):
        with database(self.server.db_path) as db:
            ticket = db.execute("SELECT * FROM ticket LEFT JOIN console_result ON ticket.id=ticket_id WHERE id=?",
                                (ticket_id,)).fetchone()
            if ticket is None:
                raise Rejected("unknown ticket", 404)
            trigger = db.execute("SELECT * FROM trigger_event WHERE repo_id=? AND comment_id=?",
                                 (ticket["repo_id"], ticket["comment_id"])).fetchone()
            deliveries = db.execute("SELECT * FROM delivery WHERE json_extract(receipt, '$.ticket')=? ORDER BY rowid",
                                    (ticket_id,)).fetchall()
        mandate = json_load(ticket["mandate"])
        status, vela_error = self.server.request_status(ticket, mandate)
        summary = "".join(f"<dt>{key}</dt><dd>{value}</dd>"
                          for key, value in self.summary(ticket, mandate, status, vela_error).items())
        self.page(200, self.text(ticket_id), f'''<section><h2>Ticket status</h2><dl>{summary}</dl></section>
<section><h2>Operator actions</h2>{self.action_forms()}
<h3>Latest console action</h3><pre>{self.text(ticket["last_result"])}</pre>
<h3>Check-answer result</h3><pre>{self.text(ticket["check_result"])}</pre></section>
<section><h2>Trigger</h2><pre>{self.record(trigger)}</pre>
<h2>Deliveries</h2><pre>{self.record(*deliveries)}</pre></section>''')

    def record(self, *rows):
        return self.text("\n\n".join(json.dumps(dict(row), indent=2, ensure_ascii=False) for row in rows if row) or None)

    def action_forms(self):
        vela, github = env_token("S0_VELA_TOKEN"), env_token("S0_GITHUB_TOKEN")
        csrf = f'<input type="hidden" name="csrf" value="{self.server.csrf}">'
        buttons = []
        for action in ACTIONS:
            enabled = {"dispatch": vela, "check-answer": vela, "publish": vela and github, "reconcile": github}[action]
            buttons.append(f'<button name="action" value="{action}"{"" if enabled else " disabled"}>{action}</button>')
        missing = [name for name, token in (("S0_VELA_TOKEN", vela), ("S0_GITHUB_TOKEN", github)) if not token]
        note = f'<p>Set {", ".join(missing)} to enable the corresponding actions.</p>' if missing else ""
        disabled = "" if github else " disabled"
        return f'''{note}<form method="post">{csrf}{"".join(buttons)}</form>
<details><summary>reconcile --reset</summary><p>{RESET_WARNING}</p><form method="post">{csrf}
<label><input type="checkbox" name="confirmed" value="yes" required{disabled}>
I confirm the earlier request can no longer complete.</label>
<button name="action" value="reset"{disabled}>Confirm reset</button></form></details>'''
