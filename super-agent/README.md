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
cd super-agent
python3 -m unittest discover -s tests -v
```

Tests send signed deliveries to a loopback HTTP server, run the app against Vela and GitHub test doubles, and inspect the resulting commits in disposable Git fixture repositories. They use no external network or credentials.

## Demo configuration

Keep the configuration and SQLite database in a private local directory. Use the same local filesystem and canonical database path for all three commands. SQLite commits the delivery receipt, Trigger, Thread and Ticket together. A local process lock serializes dispatch and publish across invocations.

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
  "vela_url": "http://127.0.0.1:9000"
}
```

- Use a dedicated demo GitHub App installation, subscribe to `issue_comment`, and configure JSON webhook deliveries. Use a unique webhook secret. `publisher_id` is the numeric GitHub user ID of the publishing App bot. Supply the publisher with a short-lived installation token scoped to the one demo repository with Contents and Pull requests write access. Intake checks the signed installation ID. The publisher checks the token’s accessible repository list and the PR creator, and relies on the operator to mint the token from the configured installation. The operator owns token issuance and refresh.
- Register the Vela Agent with `isolationPolicy: "dedicated"`. Vela’s tenant request API exposes the assignment identifiers, while dedicated isolation is set and verified in the Vela admin configuration. Run this Agent without shell, write tools, GitHub credentials, or access to the publisher and its state. The Actor only emits JSON. The app never includes credentials, arbitrary issue text, or GitHub-provided URLs in its prompt.
- Expose only `POST /github/webhook` through a TLS endpoint if testing a live demo. The built-in intake binds to loopback. Keep the webhook secret in the intake environment, the Vela tenant credential in dispatch and publish, and the GitHub installation token only in the publisher environment. Treat filesystem access and the ability to invoke the publisher with that token as an operator privilege. Restrict writes to `vela/s0-*` branches to the publisher identity and protect the default branch against force pushes.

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

# Operator publishes a completed result using S0_VELA_TOKEN and S0_GITHUB_TOKEN.
python3 main.py --config demo.json --db state.sqlite3 publish "$ticket"
```

## Retry and reconciliation

- Intake verifies HMAC-SHA256 over the exact request bytes. It deduplicates delivery IDs and detects conflicting reuses. The unique repository/comment identity prevents a redelivery under a different delivery ID from changing the original Gate decision or creating another Ticket. Edited comments, PR threads, bots and users outside the numeric allowlist cannot authorize work.
- Each Ticket has one Vela `aggregateId` and uses it as its Vela submission idempotency key. A lost dispatch response can be retried using the saved prompt. The publisher reads the completed request directly from Vela and verifies the tenant, Agent, request, aggregate and assignment IDs before comparing the answer to the stored Mandate.
- The publisher independently reads the source and target from the pinned Git tree. It constructs a single-file change, records the plan, persists the planned commit SHA before creating the ref, and creates only the Ticket’s branch. A ref already at that commit can be reused. A foreign ref, changed base before first publication, or rewritten base history during open-PR reconciliation fails closed. No ref update or force-push endpoint is available.
- The publisher records creation intent before calling GitHub. On retry it looks up all PR states by exact head branch, then verifies the Ticket marker, author, repository, base, head and commit. It can restore the title on the same open PR, records a closed or merged PR without reopening it, and never submits a second create attempt for the Ticket. If creation failed ambiguously and no PR is visible, the Ticket stays unresolved until GitHub shows the PR or an operator investigates. This includes a crash after saving intent but before sending the request. An interrupted object write can leave unreachable Git objects. The publisher has no merge or issue-comment operation.

## Follow-on scope

Live GitHub App and Vela Actor execution, credentials and network isolation still need a demo integration check. This implementation uses operator commands for dispatch and publication and has no deployment configuration.

- **S1** adds subscriptions and follow-up routing on the same Ticket and aggregate, reauthorization of continuations, and the applicable Vela input-policy integration.
- **S2** adds triage and observe/auto modes plus clarification routed back to the source thread.
- **S3** adds Feishu intake and feedback.
