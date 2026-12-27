"""Inspect the authorized diff, then publish through a fixed GitHub API surface."""

import hashlib
import json
import re
from pathlib import PurePosixPath

from s0 import Rejected, json_load, load_ticket, read_candidate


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


def policy_check(policy, mandate, ticket_id):
    expected = {
        "version": 1, "operation": "open_or_update_pr", "repository": policy.repository,
        "repository_id": policy.repository_id, "installation_id": policy.installation_id,
        "base": policy.base, "publisher_id": policy.publisher_id, "branch": "vela/" + ticket_id,
    }
    if any(mandate.get(key) != value for key, value in expected.items()) or mandate["sender_id"] not in policy.requester_ids:
        raise Rejected("ticket Mandate differs from current publisher policy")


def prepare_plan(github, repair):
    base = github.ref(github.mandate["base"])
    tree = github.tree_for(base)
    source = github.document(tree, repair["path"])
    target = str(PurePosixPath(repair["path"]).parent / repair["new"])
    github.document(tree, target)
    text = inspect_diff(github.blob(source), repair)
    return {"base": base, "tree": tree, "source": source, "path": repair["path"],
            "content_digest": hashlib.sha256(text.encode()).hexdigest()}, text


def record_pr(db, ticket_id, pr):
    state = "merged" if pr.get("merged") is True else pr["state"]
    with db:
        db.execute("UPDATE ticket SET pr_number=?, pr_state=? WHERE id=?", (pr["number"], state, ticket_id))
    return {"number": pr["number"], "state": state}


def publish(db, policy, vela, github_factory, ticket_id):
    """Called under the database's process lock, with a publisher-only credential."""
    ticket, mandate = load_ticket(db, ticket_id)
    policy_check(policy, mandate, ticket_id)
    github = github_factory(mandate)
    github.check_repository()
    marker = f"<!-- vela-ticket:{ticket_id} -->"
    repair = mandate["repair"]
    title = "Repair documentation link in " + repair["path"]
    pr = github.pr(ticket["pr_number"]) if ticket["pr_number"] else github.find_pr()
    commit = ticket["commit_sha"]
    if pr is not None:
        if not commit or not ticket["pr_attempted"]:
            raise Rejected("pull request existed before this ticket attempted creation")
        github.verify_pr(pr, commit, marker)
        if ticket["pr_number"] and pr["number"] != ticket["pr_number"]:
            raise Rejected("pull request number differs from the ticket")
        if pr["state"] == "open":
            if github.ref(mandate["branch"], missing=True) != commit:
                raise Rejected("ticket branch differs from the inspected commit")
            github.verify_base_history(json_load(ticket["plan"])["base"], github.ref(mandate["base"]))
            if pr.get("title") != title:
                pr = github.update_title(pr["number"], title)
                github.verify_pr(pr, commit, marker)
        return record_pr(db, ticket_id, pr)
    if ticket["pr_attempted"]:
        raise Rejected("PR creation outcome is uncertain; reconcile again when GitHub shows the PR")

    branch = github.ref(mandate["branch"], missing=True)
    if branch is not None and branch != commit:
        raise Rejected("ticket branch has an unexpected commit")
    if not commit:
        candidate = read_candidate(vela, ticket, mandate)
        plan, text = prepare_plan(github, candidate)
        if ticket["plan"] and json_load(ticket["plan"]) != plan:
            raise Rejected("the previously inspected diff or base changed")
        with db:
            db.execute("UPDATE ticket SET plan=? WHERE id=?", (json.dumps(plan), ticket_id))
        commit = github.prepare_commit(plan, text, ticket_id)
        with db:
            db.execute("UPDATE ticket SET commit_sha=? WHERE id=?", (commit, ticket_id))
    else:
        plan = json_load(ticket["plan"])

    if github.ref(mandate["base"]) != plan["base"]:
        raise Rejected("base moved since diff inspection")
    if branch is None:
        github.create_branch(commit)
    check_branch_and_base(github, mandate, plan, commit)
    # There is no GitHub PR-create idempotency key. Persist intent before the first attempt.
    with db:
        db.execute("UPDATE ticket SET pr_attempted=1 WHERE id=?", (ticket_id,))
    pr = github.create_pr(title, f"Documentation link repair requested in issue #{mandate['issue_number']}.\n\n{marker}")
    github.verify_pr(pr, commit, marker)
    github.verify_base_history(plan["base"], github.ref(mandate["base"]))
    return record_pr(db, ticket_id, pr)


def check_branch_and_base(github, mandate, plan, commit):
    if github.ref(mandate["branch"], missing=True) != commit or github.ref(mandate["base"]) != plan["base"]:
        raise Rejected("branch or base moved since diff inspection")
