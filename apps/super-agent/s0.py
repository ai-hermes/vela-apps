"""Durable GitHub intake and Vela assignment for the S0 demo."""

import hashlib
import hmac
import json
import re
import sqlite3
from contextlib import contextmanager
from dataclasses import dataclass
from uuid import uuid4


class Rejected(Exception):
    def __init__(self, message, status=409):
        super().__init__(message)
        self.status = status


class AssignmentPending(Rejected):
    pass


LIMIT = 256 * 1024
NAME = r"[A-Za-z0-9][A-Za-z0-9_-]*"
RELATIVE = rf"(?:{NAME}/)*{NAME}\.md"
DOCUMENT = rf"(?:{NAME}\.md|docs/{RELATIVE})"
COMMAND = re.compile(rf"/vela repair-link ({DOCUMENT}) ({RELATIVE}) ({RELATIVE})", re.ASCII)
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
JSON_FENCE = re.compile(r"```(?:json)?[ \t]*\r?\n(.*?)\r?\n```", re.DOTALL)


def positive(value):
    return type(value) is int and value > 0


def object_at(document, key):
    value = document.get(key)
    return value if isinstance(value, dict) else {}


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


def json_load(raw):
    return json.loads(raw, object_pairs_hook=unique_object)


@dataclass(frozen=True)
class Policy:
    repository: str
    repository_id: int
    installation_id: int
    base: str
    requester_ids: frozenset
    publisher_id: int
    vela_tenant: str
    vela_agent: str
    vela_url: str
    automation: str = "off"

    def __post_init__(self):
        if not (
            re.fullmatch(rf"{NAME}/{NAME}", self.repository)
            and self.repository.lower() != "ai-hermes/vela-apps"
            and re.fullmatch(NAME, self.base)
            and positive(self.repository_id)
            and positive(self.installation_id)
            and positive(self.publisher_id)
            and self.requester_ids and all(map(positive, self.requester_ids))
            and self.vela_tenant and UUID.fullmatch(self.vela_agent)
            and self.automation in ("off", "dispatch", "full")
        ):
            raise ValueError("invalid demo policy")


SCHEMA = """
CREATE TABLE IF NOT EXISTS thread (
    repo_id INTEGER NOT NULL, issue_id INTEGER NOT NULL, issue_number INTEGER NOT NULL,
    PRIMARY KEY (repo_id, issue_id)
);
CREATE TABLE IF NOT EXISTS trigger_event (
    repo_id INTEGER NOT NULL, comment_id INTEGER NOT NULL, issue_id INTEGER NOT NULL,
    sender_id INTEGER NOT NULL, digest TEXT NOT NULL, decision TEXT NOT NULL,
    PRIMARY KEY (repo_id, comment_id),
    FOREIGN KEY (repo_id, issue_id) REFERENCES thread(repo_id, issue_id)
);
CREATE TABLE IF NOT EXISTS ticket (
    id TEXT PRIMARY KEY, repo_id INTEGER NOT NULL, comment_id INTEGER NOT NULL,
    mandate TEXT NOT NULL, prompt TEXT NOT NULL, assignment_id TEXT UNIQUE,
    plan TEXT, commit_sha TEXT, pr_attempted INTEGER NOT NULL DEFAULT 0,
    pr_number INTEGER, pr_state TEXT,
    UNIQUE (repo_id, comment_id),
    FOREIGN KEY (repo_id, comment_id) REFERENCES trigger_event(repo_id, comment_id)
);
CREATE TABLE IF NOT EXISTS delivery (
    guid TEXT PRIMARY KEY, event TEXT NOT NULL, digest TEXT NOT NULL, receipt TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
    ticket_id TEXT PRIMARY KEY NOT NULL REFERENCES ticket(id),
    body TEXT NOT NULL, attempted INTEGER NOT NULL DEFAULT 0, comment_id INTEGER
);
CREATE TABLE IF NOT EXISTS worker_progress (
    ticket_id TEXT PRIMARY KEY NOT NULL REFERENCES ticket(id),
    stage TEXT NOT NULL, failures INTEGER NOT NULL, next_run REAL,
    error TEXT
);
CREATE TABLE IF NOT EXISTS subscription (
    repo_id INTEGER NOT NULL, number INTEGER NOT NULL, ticket_id TEXT NOT NULL REFERENCES ticket(id), PRIMARY KEY (repo_id, number)
);
CREATE TABLE IF NOT EXISTS followup (
    id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES ticket(id), repo_id INTEGER NOT NULL,
    comment_id INTEGER NOT NULL, repair TEXT NOT NULL, prompt TEXT NOT NULL, input_key TEXT UNIQUE,
    vela_request_id TEXT, plan TEXT, commit_sha TEXT, status TEXT NOT NULL DEFAULT 'accepted',
    failures INTEGER NOT NULL DEFAULT 0, next_run REAL, error TEXT, UNIQUE (repo_id, comment_id)
);
"""


@contextmanager
def database(path):
    db = sqlite3.connect(path, timeout=10)
    try:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        db.executescript(SCHEMA)
        with db:
            db.execute("BEGIN IMMEDIATE")
            columns = {row["name"] for row in db.execute("PRAGMA table_info(ticket)")}
            if "previous_branch_sha" not in columns:
                db.execute("ALTER TABLE ticket ADD COLUMN previous_branch_sha TEXT")
        yield db
    finally:
        db.close()


def candidate_from_command(body):
    match = COMMAND.fullmatch(body) if isinstance(body, str) and len(body) <= 300 else None
    if match and match[2] != match[3]:
        return dict(zip(("path", "old", "new"), match.groups()))
    return None


def prompt_for(repair):
    return (
        "Propose this exact documentation link repair. Use no tools. "
        "Return only this JSON object without Markdown fences:\n" + json.dumps(repair)
    )


def ingest(db, policy, secret, event, guid, signature, raw):
    if len(raw) > LIMIT:
        raise Rejected("payload too large", 413)
    expected = "sha256=" + hmac.digest(secret, raw, "sha256").hex()
    if not re.fullmatch(r"sha256=[0-9a-f]{64}", signature) or not hmac.compare_digest(signature, expected):
        raise Rejected("invalid signature", 401)
    if not re.fullmatch(r"[a-z_]{1,64}", event) or not UUID.fullmatch(guid):
        raise Rejected("invalid delivery headers", 400)
    try:
        body = json_load(raw.decode("utf-8"))
    except (ValueError, RecursionError):
        raise Rejected("invalid JSON", 400) from None
    if not isinstance(body, dict):
        raise Rejected("expected a JSON object", 400)
    digest = hashlib.sha256(raw).hexdigest()

    with db:
        db.execute("BEGIN IMMEDIATE")
        previous = db.execute("SELECT * FROM delivery WHERE guid=?", (guid,)).fetchone()
        if previous:
            if (previous["event"], previous["digest"]) != (event, digest):
                raise Rejected("delivery identifier conflict")
            return json_load(previous["receipt"])
        receipt = {"decision": "ignored"}
        if event == "issue_comment" and body.get("action") == "created":
            receipt = accept_comment(db, policy, body, digest)
        db.execute("INSERT INTO delivery VALUES (?, ?, ?, ?)", (guid, event, digest, json.dumps(receipt)))
        return receipt


def policy_check(policy, mandate, ticket_id):
    expected = {"version": 1, "operation": "open_or_update_pr", "repository": policy.repository,
                "repository_id": policy.repository_id, "installation_id": policy.installation_id,
                "base": policy.base, "publisher_id": policy.publisher_id, "branch": "vela/" + ticket_id}
    if any(mandate.get(k) != v for k, v in expected.items()) or mandate["sender_id"] not in policy.requester_ids:
        raise Rejected("ticket Mandate differs from current publisher policy")


def accept_comment(db, policy, body, digest):
    repo = object_at(body, "repository")
    install = object_at(body, "installation")
    if (not positive(repo.get("id")) or repo["id"] != policy.repository_id
            or repo.get("full_name") != policy.repository or repo.get("default_branch") != policy.base
            or not positive(install.get("id")) or install["id"] != policy.installation_id):
        return {"decision": "denied_repository"}
    issue, comment, sender = (object_at(body, key) for key in ("issue", "comment", "sender"))
    author = object_at(comment, "user")
    if not all(positive(value) and value <= 2**63 - 1 for value in (
        repo["id"], issue.get("id"), issue.get("number"), comment.get("id"), sender.get("id")
    )):
        return {"decision": "denied_event_shape"}

    keys = (repo["id"], comment["id"])
    previous = db.execute("""
        SELECT trigger_event.decision, COALESCE(ticket.id, followup.ticket_id) AS ticket, followup.id AS followup
        FROM trigger_event LEFT JOIN ticket USING (repo_id, comment_id)
        LEFT JOIN followup ON followup.repo_id = trigger_event.repo_id AND followup.comment_id = trigger_event.comment_id
        WHERE trigger_event.repo_id=? AND trigger_event.comment_id=?
    """, keys).fetchone()
    if previous:
        receipt = receipt_for(previous["decision"], previous["ticket"])
        if previous["followup"]:
            receipt["followup"] = previous["followup"]
        return receipt

    repair = candidate_from_command(comment.get("body"))
    subscription = db.execute("SELECT ticket_id FROM subscription WHERE repo_id=? AND number=?",
                              (repo["id"], issue["number"])).fetchone()
    sub_ticket = subscription["ticket_id"] if subscription else None
    if subscription is None:
        matches = [row for row in db.execute(
            "SELECT id, mandate, pr_number FROM ticket WHERE repo_id=?", (repo["id"],)
        ).fetchall() if row["pr_number"] == issue["number"]
            or json_load(row["mandate"]).get("issue_number") == issue["number"]]
        if len(matches) == 1:
            sub_ticket = matches[0]["id"]
            db.execute("INSERT OR IGNORE INTO subscription VALUES (?, ?, ?)", (repo["id"], issue["number"], sub_ticket))
        elif len(matches) > 1:
            sub_ticket = False
    sender_ok = (sender.get("type") == author.get("type") == "User" and positive(author.get("id"))
                 and sender["id"] == author["id"] and sender["id"] in policy.requester_ids)
    ticket_id = followup_id = None
    if not sender_ok:
        decision = "denied_sender"
    elif issue.get("state") != "open":
        decision = "denied_thread"
    elif sub_ticket is False:
        decision = "needs_triage"
    elif sub_ticket is not None:
        ticket_id = sub_ticket
        ticket, mandate = load_ticket(db, ticket_id)
        if ticket["pr_state"] in ("closed", "merged"):
            decision = "denied_thread"
        elif repair is None:
            decision = "needs_triage"
        else:
            try:
                policy_check(policy, mandate, ticket_id)
            except Rejected:
                decision = "denied_mandate"
            else:
                decision = "followup"
    elif "pull_request" in issue:
        decision = "denied_thread"
    elif repair is None:
        decision = "denied_command"
    else:
        decision = "accepted"

    db.execute("INSERT OR IGNORE INTO thread VALUES (?, ?, ?)", (repo["id"], issue["id"], issue["number"]))
    db.execute("INSERT INTO trigger_event VALUES (?, ?, ?, ?, ?, ?)", (*keys, issue["id"], sender["id"], digest, decision))
    if decision in ("needs_triage", "denied_mandate"):
        return {"decision": decision}
    if decision == "followup":
        followup_id = "f-" + uuid4().hex
        db.execute("INSERT INTO followup(id, ticket_id, repo_id, comment_id, repair, prompt) VALUES (?, ?, ?, ?, ?, ?)",
                   (followup_id, ticket_id, *keys, json.dumps(repair), prompt_for(repair)))
        return {"decision": decision, "ticket": ticket_id, "followup": followup_id}
    if decision != "accepted":
        return receipt_for(decision)

    ticket_id = "s0-" + uuid4().hex
    mandate = {
        "version": 1, "repository": policy.repository, "repository_id": policy.repository_id,
        "installation_id": policy.installation_id, "base": policy.base,
        "branch": f"vela/{ticket_id}", "publisher_id": policy.publisher_id,
        "sender_id": sender["id"], "comment_id": comment["id"], "issue_number": issue["number"],
        "operation": "open_or_update_pr", "repair": repair,
        "vela": [policy.vela_url, policy.vela_tenant, policy.vela_agent],
    }
    db.execute("INSERT INTO ticket(id, repo_id, comment_id, mandate, prompt) VALUES (?, ?, ?, ?, ?)",
               (ticket_id, *keys, json.dumps(mandate), prompt_for(repair)))
    db.execute("INSERT INTO subscription VALUES (?, ?, ?)", (repo["id"], issue["number"], ticket_id))
    return receipt_for(decision, ticket_id)


def receipt_for(decision, ticket_id=None):
    return {"decision": decision, "ticket": ticket_id} if ticket_id else {"decision": decision}


def load_ticket(db, ticket_id):
    ticket = db.execute("SELECT * FROM ticket WHERE id=?", (ticket_id,)).fetchone()
    if ticket is None:
        raise Rejected("unknown ticket", 404)
    return ticket, json_load(ticket["mandate"])


def verify_assignment(request, ticket_id, mandate):
    if (not isinstance(request, dict)
            or [request.get(k) for k in ("tenantId", "agentId", "requestId", "aggregateId")]
            != [*mandate["vela"][1:], ticket_id, ticket_id]
            or not UUID.fullmatch(str(request.get("id")))):
        raise Rejected("Vela assignment identity mismatch")
    return request["id"]


def dispatch(db, vela, ticket_id):
    ticket, mandate = load_ticket(db, ticket_id)
    vela.check_binding(mandate)
    vela.check_dedicated()
    if ticket["assignment_id"]:
        return ticket["assignment_id"]
    request = vela.submit(ticket_id, ticket["prompt"])
    assignment_id = verify_assignment(request, ticket_id, mandate)
    with db:
        db.execute("UPDATE ticket SET assignment_id=? WHERE id=?", (assignment_id, ticket_id))
    return assignment_id


def candidate_from_answer(request, expected):
    text = object_at(request, "answer").get("text")
    candidate = None
    try:
        if isinstance(text, str) and len(text) <= 1024:
            text = text.strip()
            fence = JSON_FENCE.fullmatch(text)
            candidate = json_load(fence[1] if fence else text)
    except (ValueError, RecursionError):
        pass
    if candidate != expected:
        raise Rejected("candidate diff exceeds the authorized repair")
    return candidate


def read_candidate(vela, ticket, mandate):
    vela.check_binding(mandate)
    if not ticket["assignment_id"]:
        raise Rejected("ticket has no assignment")
    vela.check_dedicated()
    request = vela.request(ticket["assignment_id"])
    if verify_assignment(request, ticket["id"], mandate) != ticket["assignment_id"]:
        raise Rejected("Vela assignment ID mismatch")
    if request.get("status") in ("queued", "admitted"):
        raise AssignmentPending("Vela assignment has no completed answer")
    if request.get("status") != "completed":
        raise Rejected("Vela assignment has no completed answer")
    return candidate_from_answer(request, mandate["repair"])


def load_followup(db, followup_id):
    followup = db.execute("SELECT * FROM followup WHERE id=?", (followup_id,)).fetchone()
    if followup is None:
        raise Rejected("unknown follow-up", 404)
    ticket, mandate = load_ticket(db, followup["ticket_id"])
    repair = json_load(followup["repair"])
    if (not isinstance(repair, dict) or set(repair) != {"path", "old", "new"}
            or not all(isinstance(repair.get(k), str) and re.fullmatch(p, repair[k])
                       for k, p in (("path", DOCUMENT), ("old", RELATIVE), ("new", RELATIVE))) or repair["old"] == repair["new"]):
        raise Rejected("follow-up repair exceeds the Mandate")
    return followup, ticket, mandate, repair


def verify_followup_request(request, ticket_id, followup_id, mandate):
    if (not isinstance(request, dict)
            or [request.get(k) for k in ("tenantId", "agentId", "aggregateId", "requestId")]
            != [*mandate["vela"][1:], ticket_id, followup_id]
            or not UUID.fullmatch(str(request.get("id")))):
        raise Rejected("Vela follow-up identity mismatch")
    return request["id"]


def read_followup_candidate(vela, ticket, followup, mandate, repair):
    vela.check_binding(mandate)
    if not followup["vela_request_id"]:
        raise Rejected("follow-up has no Vela assignment")
    vela.check_dedicated()
    request = vela.request(followup["vela_request_id"])
    if followup["vela_request_id"] == ticket["assignment_id"]:
        assignment_id = verify_assignment(request, ticket["id"], mandate)
    else:
        assignment_id = verify_followup_request(request, ticket["id"], followup["id"], mandate)
    if assignment_id != followup["vela_request_id"]:
        raise Rejected("Vela assignment ID mismatch")
    if request.get("status") in ("queued", "admitted"):
        raise AssignmentPending("Vela assignment has no completed answer")
    if request.get("status") != "completed":
        raise Rejected("Vela assignment has no completed answer")
    return candidate_from_answer(request, repair)


def route_followup(db, policy, vela, github_factory, followup_id):
    followup, ticket, mandate, repair = load_followup(db, followup_id)
    policy_check(policy, mandate, ticket["id"])
    vela.check_binding(mandate); vela.check_dedicated()
    if not ticket["assignment_id"] or not ticket["pr_number"]:
        raise Rejected("ticket has no published Vela assignment and pull request")
    github = github_factory(mandate)
    github.check_repository()
    pr = github.pr(ticket["pr_number"])
    marker = f"<!-- vela-ticket:{ticket['id']} -->"
    github.verify_pr(pr, ticket["commit_sha"], marker, identity_only=True)
    state = "merged" if pr.get("merged") is True else pr["state"]
    if state in ("closed", "merged"):
        with db:
            db.execute("UPDATE ticket SET pr_state=? WHERE id=?", (state, ticket["id"]))
            db.execute("UPDATE followup SET status='denied_thread', next_run=NULL, error=NULL WHERE ticket_id=? AND status IN ('accepted', 'dispatched')", (ticket["id"],))
        return
    latest = db.execute("SELECT commit_sha FROM followup WHERE ticket_id=? AND commit_sha IS NOT NULL ORDER BY rowid DESC LIMIT 1", (ticket["id"],)).fetchone()
    expected = ticket["commit_sha"]
    if latest and object_at(pr, "head").get("sha") == latest["commit_sha"] and latest["commit_sha"] != expected:
        with db: db.execute("UPDATE ticket SET commit_sha=? WHERE id=?", (latest["commit_sha"], ticket["id"]))
        expected = latest["commit_sha"]
    github.verify_pr(pr, expected, marker)
    request = vela.request(ticket["assignment_id"])
    assignment_id = verify_assignment(request, ticket["id"], mandate)
    if request.get("status") in ("queued", "admitted"):
        key = "vela-followup:" + followup_id
        receipt = vela.input(assignment_id, key, followup["prompt"])
        if not isinstance(receipt, dict) or receipt.get("requestId") != assignment_id:
            raise Rejected("Vela input receipt identity mismatch")
        updates = (assignment_id, key)
    else:
        new_request = vela.submit(followup["id"], followup["prompt"],
                                  request_id=followup["id"], aggregate_id=ticket["id"])
        assignment_id = verify_followup_request(new_request, ticket["id"], followup["id"], mandate)
        updates = (assignment_id, None)
    with db:
        db.execute("UPDATE followup SET status='dispatched', vela_request_id=?, input_key=? WHERE id=?",
                   (*updates, followup_id))
