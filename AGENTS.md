# Vela Apps contributor guide

| Path | Stack | CI workflow |
| --- | --- | --- |
| `apps/studio/` | TypeScript, React, Vite, Node BFF, PostgreSQL | `.github/workflows/studio.yml` |
| `apps/super-agent/` | Python 3.11+, standard library, SQLite | `.github/workflows/super-agent.yml` |
| `apps/personal-agent/` | Node 24, PostgreSQL with row-level security | `.github/workflows/personal-agent.yml` |
| `apps/memory-mcp/` | Go 1.22+, PostgreSQL with row-level security | `.github/workflows/memory-mcp.yml` |

The workflows are the source of truth for CI commands and path filters. Studio and Personal Agent also run when the root package manifest, workspace configuration, or lockfile changes. Super Agent has its own Python matrix.

## Verify your changes

For Node projects, use Node 24.10+ and the pnpm version pinned in the root `package.json`. Run from the repository root:

```sh
pnpm install --frozen-lockfile
```

### Studio

Use a disposable PostgreSQL 17 database. These local credentials are for tests only. Choose an unused port if `55441` is taken.

```sh
studio_test_db=$(docker run --rm -d -p 127.0.0.1:55441:5432 \
  -e POSTGRES_USER=vela -e POSTGRES_PASSWORD=local-vela-only -e POSTGRES_DB=vela postgres:17-bookworm)
trap 'docker stop "$studio_test_db" >/dev/null' EXIT
for attempt in $(seq 1 30); do
  docker exec "$studio_test_db" pg_isready -h 127.0.0.1 -U vela -d vela && break
  sleep 1
done
pnpm --filter vela-studio typecheck
pnpm --filter vela-studio build
STUDIO_TEST_DATABASE_URL=postgresql://vela:local-vela-only@127.0.0.1:55441/vela pnpm --filter vela-studio test
```

Run this block in a dedicated shell so the exit trap cleans up the container. The full suite needs `STUDIO_TEST_DATABASE_URL`. The test database must be safe to reset.

### Personal Agent

```sh
pnpm --filter vela-personal-agent test
```

The test runner starts PostgreSQL 17 with Docker on a random local port and creates a role without superuser or `BYPASSRLS`. To supply PostgreSQL yourself, set `PERSONAL_TEST_DATABASE_URL` to an empty disposable database owned by a login role with `NOSUPERUSER NOBYPASSRLS`, as in the workflow. Running as a superuser would bypass the policy the tests are intended to verify.

### Super Agent

```sh
(cd apps/super-agent && python3 -m unittest discover -s tests -v && python3 -m compileall -q .)
```

Run with Python 3.11 or newer and Git installed. CI tests both Python 3.11 and 3.14. No Node dependencies or external database are needed.

### Memory MCP

Use Go 1.23 to match CI. From `apps/memory-mcp`, run `gofmt -l .` (expect no output), `go vet ./...`, and `go test -race -count=1 ./...`. To include the PostgreSQL tests, set `MEMORY_TEST_DATABASE_URL` to a disposable PostgreSQL 17 database owned by a login role with `NOSUPERUSER NOBYPASSRLS` so the tests exercise row-level security. See [Memory MCP tests](apps/memory-mcp/README.md#postgresql-tests).

## Changes and pull requests

- Edit the paths listed in the issue. Keep shared-file edits limited to what the feature needs and coordinate overlapping changes before pushing.
- Add a database migration without editing one that has already shipped. Where an app uses an incremental schema file, append the new change.
- Keep real credentials and deployment secrets out of git, test fixtures, and logs.
- Aim for approximately 500 changed lines per PR. Split independently reviewable changes when needed.
- Omit `Co-authored-by` trailers. In the PR description, link the issue, map the implementation to the acceptance criteria, and list the verification performed and any gaps.
- If a dependency change touches `pnpm-lock.yaml`, rebase onto current `main` and regenerate the lockfile with `pnpm install` from the root using the pinned pnpm version. Resolve dependency changes in the manifests and regenerate on conflict. Verify with `pnpm install --frozen-lockfile`.

## Vela contracts

Use the [Vela documentation](https://github.com/ai-hermes/vela/tree/main/docs), especially the [API contract](https://github.com/ai-hermes/vela/blob/main/docs/api-contract.md). Record any ambiguity or conflict with the issue in the PR and seek clarification before relying on either interpretation.
