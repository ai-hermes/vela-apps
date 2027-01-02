# Super Agent S0

S0 handles an explicitly authorized Markdown link repair in one demo repository. An allowlisted GitHub user requests the repair with an exact comment on an open issue. An operator dispatches the resulting Ticket to a dedicated Vela Agent and separately publishes the checked result as a draft PR.

```text
GitHub issue_comment → signed intake → SQLite Thread / Trigger / Ticket / Mandate
                                          │
                                   operator dispatch
                                          ↓
                                  Vela dedicated Actor
                                          │ completed answer (untrusted)
                                          ↓
                                  operator publish → checked Git objects → draft PR
```

## Local verification

Use Python 3.11+ on macOS or Linux and Git 2.28+. There are no third-party Python dependencies. From the repository root:

```sh
cd apps/super-agent
python3 -m unittest discover -s tests -v
```

Tests send signed deliveries to a loopback HTTP server, run the app against Vela and GitHub test doubles, and inspect the resulting commits in disposable Git fixture repositories. They use no external network or credentials.

## Demo configuration

Keep the configuration and SQLite database in a private local directory. Use the same local filesystem and canonical database path across commands. SQLite commits the delivery receipt, Trigger, Thread and Ticket together. A local process lock serializes dispatch, publication and reconciliation across invocations.

Example `demo.json` with placeholder IDs and a loopback Vela API:

```json
{
  "repository": "example/docs-demo",
  "repository_id": 41,
  "installation_id": 42,
  "base": "main",
  "requester_ids": [43],
  "publisher_id": 44,
  "vela_tenant": "demo-tenant",
  "vela_agent": "d7f8bb21-d474-42dc-95ea-c6fdfe2bb3f6",
  "vela_url": "http://127.0.0.1:9000",
  "automation": "off"
}
```

- Use a dedicated demo GitHub App installation, subscribe to `issue_comment`, and configure JSON webhook deliveries. Use a unique webhook secret. `publisher_id` is the numeric GitHub user ID of the publishing App bot. Supply the publisher with a short-lived installation token scoped to the one demo repository with Contents and Pull requests write access. Intake checks the signed installation ID. The publisher checks the token’s accessible repository list, GitHub-assigned bot author before any ref or PR mutation, and the PR creator, and relies on the operator to mint the token from the configured installation. The operator owns token issuance and refresh.
- Register the Vela Agent with `isolationPolicy: "dedicated"`. The app requires an enabled Agent with the configured ID, tenant and explicit `dedicated` policy from `GET /v1/agents/:agentId`. Use a Vela deployment that exposes this field to tenant clients. Run this Agent without shell, write tools, GitHub credentials, or access to the publisher and its state. The prompt contains only the normalized repair proposal.
- Expose only `POST /github/webhook` through a TLS endpoint if testing a live demo. The built-in intake binds to loopback. Keep the webhook secret in the intake environment, the Vela tenant credential in the Vela client commands, and the GitHub installation token only in the publisher and full-mode worker environments. Treat filesystem access and the ability to invoke the publisher or full-mode worker with that token as an operator privilege. Restrict writes to `vela/s0-*` branches to the publisher identity and protect the default branch against force pushes.

The accepted comment is a single exact command with no surrounding prose:

```text
/vela repair-link README.md docs/stale.md docs/guide.md
```

The source must be a top-level `.md` file or under `docs/`. Both destinations are relative to the source file’s directory and must be `.md` paths without traversal, URLs, anchors, or query strings. The new target must exist in the pinned base as a regular file. The old destination must appear in exactly one standalone Markdown link, optionally on a `- ` list line, with blank lines or file boundaries on either side. S0 rejects source documents containing HTML delimiters, fenced-code markers, NUL bytes, or bare carriage returns. It preserves the rest of the document byte for byte. This deliberately narrow syntax keeps the change reviewable and limits where a link can be changed.

```sh
# Intake environment contains S0_WEBHOOK_SECRET.
python3 main.py --config demo.json --db state.sqlite3 serve

# Operator lists durable Ticket IDs, then dispatches one using S0_VELA_TOKEN.
python3 main.py --config demo.json --db state.sqlite3 tickets
python3 main.py --config demo.json --db state.sqlite3 dispatch "$ticket"

# Operator can verify the completed answer using S0_VELA_TOKEN alone.
python3 main.py --config demo.json --db state.sqlite3 check-answer "$ticket"

# Operator publishes a completed result using S0_VELA_TOKEN and S0_GITHUB_TOKEN.
python3 main.py --config demo.json --db state.sqlite3 publish "$ticket"

# Operator can recover the verified PR link using S0_GITHUB_TOKEN alone.
python3 main.py --config demo.json --db state.sqlite3 reconcile "$ticket"
```

After verifying a PR, `publish` and `reconcile` include `issue_url`, `pr_url` and `issue_reply` for the operator to share. Full-mode worker publication queues its own reply.

## Worker automation

`automation` defaults to `off`, which keeps the manual flow and makes `worker` exit without loading credentials. `dispatch` advances accepted Tickets using only `S0_VELA_TOKEN`. `full` also polls Vela for a completed answer, uses the existing publisher to create or recover the draft PR, and sends the fixed `issue_reply`. Full mode additionally needs `S0_GITHUB_TOKEN` with Issues write permission on the same single-repository installation.

```sh
python3 main.py --config demo.json --db state.sqlite3 worker
```

The worker shares the CLI process lock. It records the verified PR and one outbox entry in the same SQLite transaction. Each reply has a hidden Ticket marker. The worker checks the recorded PR and looks for the exact marked reply from the configured publisher before posting. It verifies the active publisher credential before sending and stores the returned comment ID. Tickets with PRs already recorded by manual commands stay on the manual reply flow.

Create `<db>.stop` (for example `state.sqlite3.stop`) to pause all workers on that database. The worker checks the file under the process lock and before every GitHub or Vela write request. A request already in flight can still finish and its outcome can be recorded. Remove the file to resume. Changes to `automation` take effect at worker restart.

Queued or admitted Vela requests are polled every 30 seconds without contacting GitHub while waiting for the first completed answer. Ticket failures retry after 5, 10, 20 and 40 seconds and park the stage on the fifth failure. Worker warnings report the Ticket, stage and reason. SQLite stores these in `worker_progress`, where a `NULL` `next_run` marks a parked stage. `outbox.attempted=1` with no `comment_id` means a send may have occurred.

If GitHub rejects the token with HTTP `401`, the worker exits with an error. Supply a fresh, single-repository `S0_GITHUB_TOKEN` and restart `worker` with the same config and database. Eligible Tickets resume with their existing retry schedules and attempt state. GitHub rate limits pause the worker process without charging Tickets. Keep the process running so it can resume after the later of GitHub's retry deadline and its local backoff, which starts at one minute and doubles up to 15 minutes. Restarting during a rate-limit pause discards that process's timer.

For a Ticket parked by an older worker, stop all workers and use the worker logs and `worker_progress.error` to verify the cause. If the stage parked solely because of a GitHub credential error or rate limit, reset `failures` and `next_run` to `0` and `error` to `NULL` on that Ticket's parked progress row, matching the Ticket ID, stage and verified error. Preserve the Ticket and outbox attempt fields so the worker can reconcile any earlier write before trying again.

An uncertain PR parks immediately for operator reconciliation. An ambiguous comment send retries lookup only. If the worker cannot verify the reply after those attempts, inspect the issue and the outbox before taking over manually. A crash after intent is saved but before GitHub receives the request can also require operator recovery.

## Local operator console

Set `S0_CONSOLE_TOKEN` to a long, random secret in the operator environment and start the console with the same configuration and database you use for the CLI.

```sh
python3 main.py --config demo.json --db state.sqlite3 console --port 8765
```

Open `http://127.0.0.1:8765/` and use `operator` as the username and the console token as the password. The console listens on IPv4 loopback and uses local HTTP. Use the printed address and keep the listener local. The browser sends Basic authentication on each request. Use a private browsing window if you want the browser to discard its cached login when you close it.

The Ticket list shows stored assignment and PR state, along with any error from the latest console action. It shows 50 tickets per page, newest first, and reads only from the local database. Detail pages fetch live request status and any Vela error for assigned tickets when `S0_VELA_TOKEN` is set. They also show stored trigger and delivery metadata, including redeliveries associated with the Ticket. The intake stores digests and receipts for webhook deliveries. The console saves the latest action outcome and the latest `check-answer` outcome for each Ticket locally. CLI action errors appear in the invoking terminal.

Set `S0_VELA_TOKEN` for dispatch and answer checking. Publish requires both `S0_VELA_TOKEN` and `S0_GITHUB_TOKEN`. Reconciliation and reset require `S0_GITHUB_TOKEN`. The console and CLI share the database's process lock. Reset requires a separate confirmation in the Ticket detail. Review the risk below before confirming.

## Retry and reconciliation

- Intake verifies HMAC-SHA256 over the exact request bytes. It deduplicates delivery IDs and detects conflicting reuses. The unique repository/comment identity prevents a redelivery under a different delivery ID from changing the original Gate decision or creating another Ticket. Edited comments, PR threads, bots and users outside the numeric allowlist cannot authorize work.
- Each Ticket has one Vela `aggregateId` and uses it as its Vela submission idempotency key. A lost dispatch response can be retried using the saved prompt. Before a PR create, the publisher verifies the Agent’s dedicated policy and reads the completed Vela request. It checks the tenant, Agent, request, aggregate and assignment IDs. The parser accepts a bounded `answer.text` containing a single JSON object or a single Markdown fence enclosing that object. The parsed object must exactly match the stored repair.
- The publisher independently reads the source and target from the pinned Git tree. It constructs a single-file change and persists the plan and commit SHA before updating the Ticket branch. When the base advances with no existing PR and no unresolved creation attempt, it re-inspects the current base. If the Ticket branch still points to its recorded commit, a new merge commit preserves that branch's history and makes the change a fast-forward. The publisher checks the branch and PR again before updating the ref. An interrupted update can be retried against either recorded commit, and unexpected refs are refused. Git object writes can leave unreachable objects.
- The publisher records creation intent before calling GitHub. Explicit HTTP rejections such as `401`, `403`, `422` and `429`, plus recognized pre-send DNS or connection refusals, clear intent so an operator can correct the cause and retry on the same inspected branch. HTTP `408`, server errors, timeouts, invalid responses and interruptions retain intent.
- `reconcile` checks all PR states for the exact head branch or reads the recorded PR, then verifies the Ticket marker, author, repository, base, head and commit. It records the verified PR in SQLite, including closed or merged state. `publish` can also restore the title of the same open PR. Open-PR reconciliation checks that the current branch still points at the inspected commit and that base history still contains the inspected base.
- If `reconcile` reports `uncertain`, investigate the original request before resetting. Run `reconcile "$ticket" --reset` with the same `--config` and `--db` only after confirming the earlier request can no longer complete. An empty lookup alone cannot rule out a request still in flight. The reset checks again for an existing PR and rejects a foreign ref. It clears only local creation intent and preserves the inspected plan, commit and any existing branch. Only a subsequent explicit `publish` can attempt creation again.

## Follow-on scope

Local tests cover the Vela tenant response shape, fail-closed answer handling, and the worker pipeline with synthetic services. Live GitHub App publishing and issue replies, Vela Actor output, credentials and network isolation still need a demo integration check. For Vela format verification alone, dispatch an authorized demo Ticket and run `check-answer` after completion with only the Vela credential.

- **S1** routes follow-up comments on a subscribed issue or PR to the same Ticket and aggregate. `worker` revalidates the Mandate, injects into a running Vela request or submits a new request on the same aggregate, and applies only the authorized follow-up diff to the existing branch and PR. Comments outside the Mandate are recorded as `needs_triage` instead of creating a Ticket. Runtime tool-policy hooks remain proposal-only in the Vela contract, so the write boundary is enforced by the publisher's controlled GitHub interface: repository and installation identity, Ticket branch ownership, operation category, authorized path grammar, publisher identity, and exact single-link diff inspection.
- **S2** adds triage and observe/auto modes plus clarification routed back to the source thread.
- **S3** adds Feishu intake and feedback.
