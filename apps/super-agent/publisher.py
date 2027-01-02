"""Inspect the authorized diff, then publish through a fixed GitHub API surface."""

import hashlib
import json
import re
from pathlib import PurePosixPath

from s0 import (Rejected, json_load, load_followup, load_ticket, policy_check, read_candidate,
                read_followup_candidate)
from services import UpstreamError


def inspect_diff(raw, repair):
    """Return a replacement preserving every byte outside one unambiguous link destination."""
    try:
        text = raw.decode("utf-8")
    except UnicodeError:
        raise Rejected("expected UTF-8 Markdown") from None
    if any(ch in text for ch in ("<", "\x00", "```", "~~~")) or "\r" in text.replace("\r\n", ""):
        raise Rejected("Markdown contains syntax outside S0 scope")
    link = re.compile(r"(?:- )?\[[^\[\]\x00-\x1f\\]+\]\((" + re.escape(repair["old"]) + r")\)")
    # Preserve LF and CRLF and reject ambiguous link placement (e.g. list continuations).
    lines = text.split("\n")
    found = []
    for index, raw_line in enumerate(lines):
        line = raw_line.removesuffix("\r")
        match = link.fullmatch(line)
        if match and (index == 0 or not lines[index - 1].strip()) and (
            index + 1 == len(lines) or not lines[index + 1].strip()
        ):
            found.append((index, match.span(1)))
    if len(found) != 1:
        raise Rejected("expected exactly one standalone authorized Markdown link")
    index, (start, end) = found[0]
    line = lines[index]
    lines[index] = line[:start] + repair["new"] + line[end:]
    return "\n".join(lines)


def inspect_plan(github, tree, repair):
    source = github.document(tree, repair["path"])
    target = str(PurePosixPath(repair["path"]).parent / repair["new"])
    github.document(tree, target)
    text = inspect_diff(github.blob(source), repair)
    return {"source": source, "path": repair["path"],
            "content_digest": hashlib.sha256(text.encode()).hexdigest()}, text


def prepare_plan(github, repair):
    base = github.ref(github.mandate["base"])
    tree = github.tree_for(base)
    plan, text = inspect_plan(github, tree, repair)
    return {"base": base, "tree": tree, **plan}, text


def verify_ticket_pr(github, ticket, pr, marker):
    commit = ticket["commit_sha"]
    if not commit or not ticket["pr_attempted"] or not ticket["plan"]:
        raise Rejected("pull request existed before this ticket attempted creation")
    github.verify_pr(pr, commit, marker)
    if ticket["pr_number"] and pr["number"] != ticket["pr_number"]:
        raise Rejected("pull request number differs from the ticket")
    if pr["state"] == "open":
        if github.ref(github.mandate["branch"], missing=True) != commit:
            raise Rejected("ticket branch differs from the inspected commit")
        github.verify_base_history(json_load(ticket["plan"])["base"], github.ref(github.mandate["base"]))


def reply_marker(ticket_id):
    return f"<!-- vela-s0:ticket={ticket_id} -->"


def publication_result(db, ticket_id, mandate, pr, enqueue_reply):
    state = "merged" if pr.get("merged") is True else pr["state"]
    repo_url = "https://github.com/" + mandate["repository"]
    pr_url = f"{repo_url}/pull/{pr['number']}"
    reply = f"Documentation link repair PR: {pr_url}"
    with db:
        db.execute("UPDATE ticket SET pr_number=?, pr_state=? WHERE id=?", (pr["number"], state, ticket_id))
        db.execute("INSERT OR IGNORE INTO subscription VALUES (?, ?, ?)",
                   (mandate["repository_id"], pr["number"], ticket_id))
        if enqueue_reply:
            db.execute("INSERT OR IGNORE INTO outbox(ticket_id, body) VALUES (?, ?)",
                       (ticket_id, f"{reply}\n\n{reply_marker(ticket_id)}"))
    return {"number": pr["number"], "state": state, "pr_url": pr_url,
            "issue_url": f"{repo_url}/issues/{mandate['issue_number']}", "issue_reply": reply}


def publish(db, policy, vela, github_factory, ticket_id, *, reconcile_only=False, reset=False, enqueue_reply=False):
    """Called under the database's process lock, with a publisher-only credential."""
    ticket, mandate = load_ticket(db, ticket_id)
    policy_check(policy, mandate, ticket_id)
    commit = ticket["commit_sha"]
    candidate = None
    if not reconcile_only and not commit and not ticket["pr_attempted"] and not ticket["pr_number"]:
        candidate = read_candidate(vela, ticket, mandate)
    github = github_factory(mandate)
    github.check_repository()
    marker = f"<!-- vela-ticket:{ticket_id} -->"
    repair = mandate["repair"]
    title = "Repair documentation link in " + repair["path"]
    pr = github.pr(ticket["pr_number"]) if ticket["pr_number"] else github.find_pr()
    if pr is not None:
        verify_ticket_pr(github, ticket, pr, marker)
        if not reconcile_only and pr["state"] == "open" and pr.get("title") != title:
            github.check_publisher(commit)
            pr = github.update_title(pr["number"], title)
            verify_ticket_pr(github, ticket, pr, marker)
        return publication_result(db, ticket_id, mandate, pr, enqueue_reply)
    if ticket["pr_number"]:
        raise Rejected("recorded pull request could not be verified")
    if reconcile_only:
        if reset and ticket["pr_attempted"]:
            branch = github.ref(mandate["branch"], missing=True)
            if branch is not None and branch != commit:
                raise Rejected("ticket branch has an unexpected commit")
            if github.find_pr() is not None:
                raise Rejected("pull request appeared during reset; reconcile again")
            clear_pr_attempt(db, ticket_id)
            return {"state": "reset"}
        return {"state": "uncertain" if ticket["pr_attempted"] else "unpublished"}
    if ticket["pr_attempted"]:
        raise Rejected("PR creation outcome is uncertain; use reconcile")

    branch = github.ref(mandate["branch"], missing=True)
    previous_branch = ticket["previous_branch_sha"]
    if branch is not None and branch not in (commit, previous_branch):
        raise Rejected("ticket branch has an unexpected commit")
    plan = json_load(ticket["plan"]) if ticket["plan"] else None
    if commit and plan is None:
        raise Rejected("ticket commit has no inspected plan")
    stale = plan is not None and github.ref(mandate["base"]) != plan["base"]
    if candidate is None:
        candidate = read_candidate(vela, ticket, mandate)
    if not commit or stale:
        replacement, text = prepare_plan(github, candidate)
        if plan is not None and not stale and replacement != plan:
            raise Rejected("the previously inspected diff or base changed")
        if branch is not None:
            github.verify_base_history(plan["base"], replacement["base"])
        if github.ref(mandate["branch"], missing=True) != branch or github.find_pr() is not None:
            raise Rejected("ticket branch or pull request changed during diff inspection")
        plan = replacement
        previous_branch = branch
        commit = github.prepare_commit(plan, text, ticket_id, previous_branch)
        with db:
            db.execute("UPDATE ticket SET plan=?, commit_sha=?, previous_branch_sha=? WHERE id=?",
                       (json.dumps(plan), commit, previous_branch, ticket_id))
    else:
        github.check_publisher(commit)

    if github.ref(mandate["base"]) != plan["base"]:
        raise Rejected("base moved since diff inspection")
    if branch is None:
        github.create_branch(commit)
    elif branch != commit:
        github.advance_branch(previous_branch, commit)
    check_branch_and_base(github, mandate, plan, commit)
    # There is no GitHub PR-create idempotency key. Persist intent before the first attempt.
    with db:
        db.execute("UPDATE ticket SET pr_attempted=1, previous_branch_sha=NULL WHERE id=?", (ticket_id,))
    try:
        pr = github.create_pr(title, f"Documentation link repair requested in issue #{mandate['issue_number']}.\n\n{marker}")
    except UpstreamError as error:
        if error.definitely_rejected:
            clear_pr_attempt(db, ticket_id)
        raise
    github.verify_pr(pr, commit, marker)
    github.verify_base_history(plan["base"], github.ref(mandate["base"]))
    return publication_result(db, ticket_id, mandate, pr, enqueue_reply)


def publish_followup(db, policy, vela, github_factory, followup_id):
    """Apply an authorized follow-up repair to the existing Ticket branch and PR."""
    followup, ticket, mandate, repair = load_followup(db, followup_id)
    policy_check(policy, mandate, ticket["id"])
    if not ticket["pr_number"] or ticket["pr_state"] != "open":
        raise Rejected("ticket has no open pull request for the follow-up")
    github = github_factory(mandate)
    github.check_repository()
    marker = f"<!-- vela-ticket:{ticket['id']} -->"
    number = ticket["pr_number"]
    if followup["commit_sha"] is None:
        candidate = read_followup_candidate(vela, ticket, followup, mandate, repair)
        pr = github.pr(number)
        verify_ticket_pr(github, ticket, pr, marker)
        if pr.get("state") != "open": raise Rejected("ticket pull request is not open")
        tree = github.tree_for(ticket["commit_sha"])
        plan, text = inspect_plan(github, tree, candidate)
        plan = {"base": json_load(ticket["plan"])["base"], "tree": tree, **plan}
        commit = github.commit_on_head(plan, text, ticket["id"], ticket["commit_sha"])
        with db:
            db.execute("UPDATE followup SET plan=?, commit_sha=? WHERE id=?",
                       (json.dumps(plan), commit, followup_id))
        followup = db.execute("SELECT * FROM followup WHERE id=?", (followup_id,)).fetchone()
    plan, commit, previous = json_load(followup["plan"]), followup["commit_sha"], ticket["commit_sha"]
    branch = github.ref(mandate["branch"], missing=True)
    if branch == previous and previous != commit:
        pr = github.pr(number)
        verify_ticket_pr(github, ticket, pr, marker)
        if pr.get("state") != "open": raise Rejected("ticket pull request is not open")
        github.advance_pr_branch(previous, commit, number)
    elif branch != commit:
        raise Rejected("ticket branch has an unexpected commit")
    if previous != commit:
        with db: db.execute("UPDATE ticket SET plan=?, commit_sha=?, previous_branch_sha=NULL WHERE id=?",
                            (json.dumps(plan), commit, ticket["id"]))
    pr = github.pr(number)
    github.verify_pr(pr, commit, marker)
    if pr.get("state") != "open" or pr["number"] != number:
        raise Rejected("pull request identity differs from the ticket")
    github.verify_base_history(plan["base"], github.ref(mandate["base"]))
    with db:
        db.execute("UPDATE followup SET status='published', failures=0, next_run=NULL, error=NULL WHERE id=?",
                   (followup_id,))
    return {"followup": followup_id, "ticket": ticket["id"], "pr_number": number, "commit": commit,
            "state": "merged" if pr.get("merged") is True else pr["state"]}


def send_reply(db, policy, github_factory, ticket_id):
    """Called under the same process lock as publication."""
    ticket, mandate = load_ticket(db, ticket_id)
    policy_check(policy, mandate, ticket_id)
    effect = db.execute("SELECT * FROM outbox WHERE ticket_id=?", (ticket_id,)).fetchone()
    github = github_factory(mandate)
    github.check_repository()
    pr = github.pr(ticket["pr_number"])
    verify_ticket_pr(github, ticket, pr, f"<!-- vela-ticket:{ticket_id} -->")
    body = effect["body"]
    comment_id = github.find_reply(body, reply_marker(ticket_id))
    if comment_id is None:
        if effect["attempted"]:
            raise Rejected("issue reply outcome is uncertain")
        github.check_publisher(ticket["commit_sha"])
        with db:
            db.execute("UPDATE outbox SET attempted=1 WHERE ticket_id=?", (ticket_id,))
        try:
            comment_id = github.create_reply(body)
        except UpstreamError as error:
            if error.definitely_rejected:
                with db:
                    db.execute("UPDATE outbox SET attempted=0 WHERE ticket_id=?", (ticket_id,))
            raise
    with db:
        db.execute("UPDATE outbox SET comment_id=? WHERE ticket_id=?", (comment_id, ticket_id))


def clear_pr_attempt(db, ticket_id):
    with db:
        db.execute("UPDATE ticket SET pr_attempted=0 WHERE id=? AND pr_number IS NULL", (ticket_id,))


def check_branch_and_base(github, mandate, plan, commit):
    if github.ref(mandate["branch"], missing=True) != commit or github.ref(mandate["base"]) != plan["base"]:
        raise Rejected("branch or base moved since diff inspection")
