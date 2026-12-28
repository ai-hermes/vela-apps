"""Command-line entry points for the intake, dispatcher and publisher."""

import argparse
import fcntl
import json
import os
import re
import sqlite3
import sys
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from publisher import publish
from s0 import LIMIT, Policy, Rejected, database, dispatch, ingest, json_load, load_ticket, read_candidate
from services import GitHub, JsonAPI, Vela
from worker import Worker


class WebhookHandler(BaseHTTPRequestHandler):
    timeout = 5

    def header(self, name):
        values = self.headers.get_all(name, [])
        return values[0] if len(values) == 1 else ""

    def do_POST(self):
        try:
            receipt = self.receive()
            self.respond(202, receipt)
        except Rejected as error:
            self.respond(error.status, {"error": str(error)})
        except TimeoutError:
            self.respond(408, {"error": "request timed out"})
        except sqlite3.Error:
            self.log_error("webhook database unavailable")
            self.respond(503, {"error": "webhook database unavailable"})

    def receive(self):
        if self.path != "/github/webhook":
            raise Rejected("unknown endpoint", 404)
        if self.headers.get_all("Transfer-Encoding") or self.headers.get_content_type() != "application/json":
            raise Rejected("expected an application/json body with a content length", 400)
        size = self.header("Content-Length")
        if not re.fullmatch(r"[0-9]{1,9}", size):
            raise Rejected("invalid content length", 400)
        if int(size) > LIMIT:
            raise Rejected("payload too large", 413)
        raw = self.rfile.read(int(size))
        if len(raw) != int(size):
            raise Rejected("incomplete body", 400)
        with database(self.server.db_path) as db:
            return ingest(db, self.server.policy, self.server.secret, self.header("X-GitHub-Event"),
                          self.header("X-GitHub-Delivery"), self.header("X-Hub-Signature-256"), raw)

    def respond(self, status, payload):
        raw = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_request(self, code="-", size="-"):
        self.log_message("webhook HTTP %s", code)


class WebhookServer(ThreadingHTTPServer):
    def __init__(self, address, db_path, policy, secret):
        super().__init__(address, WebhookHandler)
        self.db_path, self.policy, self.secret = db_path, policy, secret


@contextmanager
def process_lock(db_path):
    # The lock file stays in place so dispatch/publish always lock the same inode.
    with db_path.with_suffix(db_path.suffix + ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def credential(name):
    value = os.environ.get(name)
    if not value or "\n" in value or "\r" in value:
        raise ValueError(f"set {name} for this command")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--db", type=Path, required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    serve = commands.add_parser("serve")
    serve.add_argument("--port", type=int, default=8081)
    commands.add_parser("tickets")
    commands.add_parser("worker", help="advance Tickets according to the configured automation mode")
    commands.add_parser("dispatch").add_argument("ticket")
    commands.add_parser("check-answer", help="verify the completed Vela answer without GitHub access").add_argument("ticket")
    commands.add_parser("publish").add_argument("ticket")
    reconcile = commands.add_parser("reconcile", help="verify and record an existing PR without GitHub writes")
    reconcile.add_argument("ticket")
    reconcile.add_argument("--reset", action="store_true",
                           help="clear uncertain creation intent after investigating and confirming no request is in flight")
    console = commands.add_parser("console", help="serve the local Ticket operations console")
    console.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()

    os.umask(0o077)
    config = json_load(args.config.read_bytes())
    config["requester_ids"] = frozenset(config["requester_ids"])
    policy = Policy(**config)
    db_path = args.db.resolve()
    if args.command == "console":
        from console import ConsoleServer

        with ConsoleServer(args.port, db_path, policy, credential("S0_CONSOLE_TOKEN"), process_lock) as server:
            print(f"Super Agent console: {server.origin}", flush=True)
            server.serve_forever()
        return
    if args.command == "serve":
        with WebhookServer(("127.0.0.1", args.port), db_path, policy,
                           credential("S0_WEBHOOK_SECRET").encode()) as server:
            server.serve_forever()
        return
    if args.command == "tickets":
        with database(db_path) as db:
            rows = db.execute("SELECT id, assignment_id, pr_attempted, pr_number, pr_state FROM ticket ORDER BY rowid")
            print(json.dumps([dict(row) for row in rows]))
        return
    if args.command == "worker":
        if policy.automation != "off":
            vela_api = JsonAPI(policy.vela_url, credential("S0_VELA_TOKEN"))
            github_api = None
            if policy.automation == "full":
                github_api = JsonAPI("https://api.github.com", credential("S0_GITHUB_TOKEN"), github=True)
            try:
                Worker(db_path, policy, vela_api, github_api, process_lock).run()
            except KeyboardInterrupt:
                pass
        return

    vela = None
    if args.command != "reconcile":
        vela = Vela(JsonAPI(policy.vela_url, credential("S0_VELA_TOKEN")), policy.vela_tenant, policy.vela_agent)
    with process_lock(db_path), database(db_path) as db:
        if args.command == "dispatch":
            result = {"assignment": dispatch(db, vela, args.ticket)}
        elif args.command == "check-answer":
            ticket, mandate = load_ticket(db, args.ticket)
            result = {"repair": read_candidate(vela, ticket, mandate)}
        else:
            git_api = JsonAPI("https://api.github.com", credential("S0_GITHUB_TOKEN"), github=True)
            reconcile_only = args.command == "reconcile"
            result = publish(db, policy, vela, lambda mandate: GitHub(git_api, mandate), args.ticket,
                             reconcile_only=reconcile_only, reset=reconcile_only and args.reset)
        print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (Rejected, ValueError, OSError, sqlite3.Error) as error:
        sys.exit(str(error))
