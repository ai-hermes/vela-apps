"""Advance only accepted S0 Tickets and their fixed issue replies."""

import logging
import time

from publisher import policy_check, publish, publish_followup, send_reply
from s0 import AssignmentPending, Rejected, database, dispatch, load_ticket, route_followup
from services import GitHub, GitHubCredentialError, GitHubRateLimit, UpstreamError, Vela


LOG = logging.getLogger(__name__)
POLL_SECONDS = 5
VELA_POLL_SECONDS = 30
RATE_LIMIT_SECONDS = 60
MAX_RATE_LIMIT_SECONDS = 900
MAX_FAILURES = 5

NEXT_TICKET = """
WITH work AS (
    SELECT ticket.id, CASE
        WHEN assignment_id IS NULL THEN 'dispatch'
        WHEN :full AND pr_number IS NULL AND pr_attempted THEN 'reconcile'
        WHEN :full AND pr_number IS NULL THEN 'publish'
        WHEN :full AND outbox.ticket_id IS NOT NULL AND outbox.comment_id IS NULL THEN 'reply'
    END AS stage
    FROM ticket LEFT JOIN outbox ON outbox.ticket_id = ticket.id
)
SELECT work.*, COALESCE(progress.failures, 0) AS failures
FROM work LEFT JOIN worker_progress AS progress
    ON work.id = progress.ticket_id AND (
        work.stage = progress.stage
        OR (work.stage = 'publish' AND progress.stage = 'reconcile' AND progress.next_run IS NULL)
    )
WHERE work.stage IS NOT NULL
    AND (progress.ticket_id IS NULL OR progress.next_run <= :now)
ORDER BY COALESCE(progress.next_run, 0), work.id
LIMIT 1
"""


NEXT_FOLLOWUP = """
SELECT followup.* FROM followup JOIN ticket ON ticket.id = followup.ticket_id
WHERE followup.status IN ('accepted', 'dispatched')
    AND ticket.pr_number IS NOT NULL AND ticket.pr_state = 'open'
    AND NOT EXISTS (SELECT 1 FROM followup AS earlier WHERE earlier.ticket_id = followup.ticket_id
        AND earlier.rowid < followup.rowid AND earlier.status NOT IN ('published', 'failed', 'denied_thread'))
    AND (followup.next_run IS NULL OR followup.next_run <= :now)
ORDER BY followup.rowid
LIMIT 1
"""


class Stopped(UpstreamError):
    def __init__(self):
        super().__init__("worker stop file is present", unsent=True)


class GuardedAPI:
    def __init__(self, api, check_stop):
        self.api, self.check_stop = api, check_stop

    @property
    def origin(self):
        return self.api.origin

    def __call__(self, method, path, body=None, **options):
        if method != "GET":
            self.check_stop()
        return self.api(method, path, body, **options)


class Worker:
    def __init__(self, db_path, policy, vela_api, github_api, process_lock, *, clock=time.time):
        self.db_path, self.policy, self.process_lock = db_path, policy, process_lock
        self.clock = clock
        self.stop_file = db_path.with_suffix(db_path.suffix + ".stop")
        self.vela = Vela(GuardedAPI(vela_api, self.check_stop), policy.vela_tenant, policy.vela_agent)
        self.github_api = GuardedAPI(github_api, self.check_stop)
        self.retry_github_at = 0
        self.rate_limit_delay = RATE_LIMIT_SECONDS

    def check_stop(self):
        try:
            self.stop_file.lstat()
        except FileNotFoundError:
            return
        raise Stopped()

    def github(self, mandate):
        return GitHub(self.github_api, mandate)

    def run(self):
        while True:
            if not self.step():
                time.sleep(POLL_SECONDS)

    def step(self):
        if self.policy.automation == "off":
            return False
        try:
            self.check_stop()
            if self.clock() < self.retry_github_at:
                return False
            with self.process_lock(self.db_path):
                self.check_stop()
                with database(self.db_path) as db:
                    row = db.execute(NEXT_TICKET, {"full": self.policy.automation == "full",
                                                   "now": self.clock()}).fetchone()
                    if row is not None:
                        self.advance(db, row)
                    else:
                        followup = (db.execute(NEXT_FOLLOWUP, {"now": self.clock()}).fetchone()
                                    if self.policy.automation == "full" else None)
                        if followup is None:
                            return False
                        self.advance_followup(db, followup)
        except Stopped:
            return False
        except GitHubRateLimit as error:
            now = self.clock()
            self.retry_github_at = max(now + self.rate_limit_delay, now + error.retry_after, error.reset_at)
            self.rate_limit_delay = min(self.rate_limit_delay * 2, MAX_RATE_LIMIT_SECONDS)
            LOG.warning("%s; worker will retry in %.0f seconds", error, self.retry_github_at - now)
            return False
        return True

    def advance(self, db, row):
        ticket_id, stage, failures = row["id"], row["stage"], row["failures"]
        try:
            self.check_stop()
            if stage == "dispatch":
                _, mandate = load_ticket(db, ticket_id)
                policy_check(self.policy, mandate, ticket_id)
                dispatch(db, self.vela, ticket_id)
            elif stage == "reply":
                send_reply(db, self.policy, self.github, ticket_id)
            else:
                result = publish(db, self.policy, self.vela, self.github, ticket_id,
                                 reconcile_only=stage == "reconcile", enqueue_reply=True)
                if result["state"] == "uncertain":
                    self.record(db, ticket_id, stage, failures, None, "PR creation outcome is uncertain")
                    return
        except (Stopped, GitHubCredentialError, GitHubRateLimit):
            raise
        except AssignmentPending:
            self.record(db, ticket_id, stage, 0, self.clock() + VELA_POLL_SECONDS)
            return
        except Rejected as error:
            self.retry(db, ticket_id, stage, failures, str(error))
            return
        except (KeyError, TypeError, AttributeError, ValueError):
            self.retry(db, ticket_id, stage, failures, "invalid upstream response or stored Ticket")
            return
        if stage != "dispatch":
            self.rate_limit_delay = RATE_LIMIT_SECONDS
        with db:
            db.execute("DELETE FROM worker_progress WHERE ticket_id=?", (ticket_id,))

    def advance_followup(self, db, row):
        followup_id, failures = row["id"], row["failures"]
        try:
            self.check_stop()
            if row["vela_request_id"] is None:
                route_followup(db, self.policy, self.vela, self.github, followup_id)
            else:
                publish_followup(db, self.policy, self.vela, self.github, followup_id)
        except (Stopped, GitHubCredentialError, GitHubRateLimit):
            raise
        except AssignmentPending:
            self.record_followup(db, followup_id, 0, self.clock() + VELA_POLL_SECONDS)
            return
        except Rejected as error:
            self.retry_followup(db, followup_id, failures, str(error))
            return
        except (KeyError, TypeError, AttributeError, ValueError):
            self.retry_followup(db, followup_id, failures, "invalid upstream response or stored follow-up")
            return
        self.rate_limit_delay = RATE_LIMIT_SECONDS
        with db:
            db.execute("UPDATE followup SET failures=0, next_run=NULL, error=NULL WHERE id=?", (followup_id,))

    def retry_followup(self, db, followup_id, failures, error):
        failures += 1
        if failures >= MAX_FAILURES:
            self.record_followup(db, followup_id, failures, None, error, "failed")
            return
        self.record_followup(db, followup_id, failures, self.clock() + POLL_SECONDS * 2 ** (failures - 1), error)

    def record_followup(self, db, followup_id, failures, next_run, error=None, status=None):
        with db:
            db.execute("UPDATE followup SET failures=?, next_run=?, error=?, status=COALESCE(?, status) WHERE id=?",
                       (failures, next_run, error, status, followup_id))
        if error:
            LOG.warning("Follow-up %s %s: %s", followup_id, "failed" if status == "failed" else "stopped" if next_run is None else "will retry", error)

    def retry(self, db, ticket_id, stage, failures, error):
        failures += 1
        next_run = self.clock() + POLL_SECONDS * 2 ** (failures - 1) if failures < MAX_FAILURES else None
        self.record(db, ticket_id, stage, failures, next_run, error)

    def record(self, db, ticket_id, stage, failures, next_run, error=None):
        with db:
            db.execute("""
                INSERT INTO worker_progress(ticket_id, stage, failures, next_run, error) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(ticket_id) DO UPDATE SET stage=excluded.stage, failures=excluded.failures,
                    next_run=excluded.next_run, error=excluded.error
            """, (ticket_id, stage, failures, next_run, error))
        if error:
            LOG.warning("Ticket %s %s %s: %s", ticket_id, stage,
                        "stopped" if next_run is None else "will retry", error)
