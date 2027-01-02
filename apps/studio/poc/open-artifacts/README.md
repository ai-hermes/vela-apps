# Studio Docs Editor

The editor is opt-in and requires Studio OIDC. This local setup uses distinct loopback origins and synthetic data. The reference editor is the unmodified Node host from [openartifactsai/open-artifacts v0.38.0](https://github.com/openartifactsai/open-artifacts/releases/tag/v0.38.0), commit `09681343eb3d8c4e5b17ce5836486336690f7bd6`. Keep this editor data directory, Studio schema and identity provider separate from real environments.

## Run locally

Use Node 24.10+, the repository-pinned pnpm, PostgreSQL, Docker for the example Dex, and `htpasswd` for the fixture. Run from `apps/studio/`. These ports can be changed together with the corresponding origins and Dex callback.

```sh
pnpm install --frozen-lockfile
pnpm run build
poc=$(mktemp -d)
export OPEN_ARTIFACTS_CHECKOUT="$poc/open-artifacts"
git clone --depth 1 --branch v0.38.0 https://github.com/openartifactsai/open-artifacts.git "$OPEN_ARTIFACTS_CHECKOUT"
(cd "$OPEN_ARTIFACTS_CHECKOUT" && npm ci && npm run build)

alice=$(htpasswd -bnBC 10 '' synthetic-alice | cut -d: -f2)
bob=$(htpasswd -bnBC 10 '' synthetic-bob | cut -d: -f2)
sed -e "s|ALICE_HASH|$alice|" -e "s|BOB_HASH|$bob|" poc/open-artifacts/dex.example.yaml > "$poc/dex.yaml"
docker run --rm -d --name studio-docs-dex -p 127.0.0.1:15556:5556 \
  -v "$poc/dex.yaml:/tmp/dex.yaml:ro" ghcr.io/dexidp/dex:v2.42.0 dex serve /tmp/dex.yaml
docker run --rm -d --name studio-docs-pg -p 127.0.0.1:55447:5432 \
  -e POSTGRES_USER=vela -e POSTGRES_PASSWORD=local-vela-only -e POSTGRES_DB=vela postgres:17-bookworm

export STUDIO_DOCS_SECRET=$(openssl rand -hex 32)
export STUDIO_PUBLIC_URL=http://127.0.0.1:28787 STUDIO_DOCS_EDITOR_PORT=14900
export OA_DATA_DIR="$poc/editor-data"
```

Start the following three processes with that environment. The editor launcher verifies the upstream checkout and starts the host with an explicit environment that excludes Studio's cookies, Vela key and OIDC secret.

```sh
# Terminal 1
./poc/open-artifacts/start-editor.sh

# Terminal 2
node poc/open-artifacts/fake-vela.ts poc/open-artifacts/sample.md

# Terminal 3
PORT=28787 STUDIO_STATIC_DIR="$PWD/dist" STUDIO_DB_SCHEMA=studio_docs_poc STUDIO_SCHEDULER=off \
  DATABASE_URL=postgresql://vela:local-vela-only@127.0.0.1:55447/vela \
  STUDIO_DOCS_EDITOR=true STUDIO_DOCS_EDITOR_ORIGIN=http://localhost:14900 \
  STUDIO_OIDC_ISSUER=http://127.0.0.1:15556/dex STUDIO_OIDC_CLIENT_ID=studio-docs-poc \
  STUDIO_OIDC_CLIENT_SECRET=synthetic-dex-client STUDIO_OIDC_ALLOWED_EMAILS=alice@example.test,bob@example.test \
  STUDIO_OIDC_ALLOW_HTTP_LOOPBACK=true STUDIO_VELA_TENANT_ID=synthetic-tenant \
  VELA_CONTROL_URL=http://127.0.0.1:8808 VELA_TENANT_KEY=synthetic-tenant-key pnpm run server
```

1. Open `http://127.0.0.1:28787/api/auth/oidc/login`. Sign in as `alice@example.test` with `synthetic-alice`. Submit any synthetic chat prompt. Fake Vela returns a completed request with a D3-style `producedArtifacts` entry and a downloadable Markdown source.
2. Click **编辑文档**, **准备编辑器**, then **在新标签页打开编辑器**. Edit the paragraph. Select a few words and use the native **Comment** command. Wait for the edit and comment to save.
3. Back in Studio, click **刷新已保存的评论**. Choose **发送给 Agent** on the saved selection comment. **返回会话** reloads the same conversation, where fake Vela returns a synthetic candidate answer. When a send times out, use **重试发送** in the feedback receipts section. The review page loads receipts independently of the source preview.
4. Publish and open a second document in the same browser. Return to the first editor and verify you can still edit and save. Each document's grant lasts up to 20 minutes. The editor wrapper warns two minutes before expiry and links to the exact Studio review page. Confirm that edits are saved, follow the renewal link, and return to the same editor tab after confirmation. The wrapper keeps the editor loaded. If the native token approaches its 12-hour expiry, or the Studio login session changed, confirm that changes are saved before using the wrapper’s reload control.
5. Restart the editor with the same `OA_DATA_DIR` and bridge secret, then reload and verify the saved text and comment. In a second profile, sign in as Bob (`bob@example.test` / `synthetic-bob`), publish and open his own sample, then paste Alice's outer `/a/<id>` URL. Bob's editor session has no access to Alice's copy.

The public entry for Studio is the loopback BFF serving the built app. The editor uses `localhost`, with native content served under per-artifact `*.content.localhost` origins. Do not use a proxy, production credential, or real document in this setup. Stop the three processes and discard both test containers and the temporary directory when done.

## Configuration

Set `STUDIO_DOCS_EDITOR=true` on the Studio BFF. `STUDIO_DOCS_POC=true` is a one-release compatibility alias and is used only when the new flag is unset. `STUDIO_DOCS_EDITOR=false` takes precedence. Both require OIDC and `STUDIO_DOCS_SECRET`. Use separate `127.0.0.1` (Studio) and `localhost` (editor) origins for loopback, or HTTPS for both origins in production. Use distinct registrable domains for Studio and the editor site, with a dedicated wildcard origin for per-artifact content. Preserve each public Host through ingress. Set the plugin’s `studioOrigin` to `STUDIO_PUBLIC_URL`. HTTPS launches use a Secure, host-only editor cookie.

For the Kubernetes topology in PR #26, set `STUDIO_DOCS_EDITOR_ORIGIN` to the public HTTPS editor origin and `STUDIO_DOCS_EDITOR_SERVICE_ORIGIN` to `http://studio-editor.vela-studio.svc.cluster.local:4900`. Enable `OA_TRUST_PROXY=1` on the editor so it recognizes the public host and scheme on bridge requests. Set `studioServiceOrigin` in the plugin config to the internal Studio HTTP Service origin. With editor DNS egress disabled, use the Studio Service ClusterIP and port `80` and update the config if that IP changes. Both internal settings are optional and default to the corresponding public origin. Limit the internal HTTP paths carrying the bridge secret to the private network paths between the workloads.

Set `OPEN_ARTIFACTS_CHECKOUT` to the absolute path of the clean, dependency-installed v0.38.0 checkout for Markdown. Studio requires Git on the BFF host and verifies the pinned commit at startup. Provision the checkout and Git when running the BFF in a packaged environment. The packaged Studio image (`apps/studio/Dockerfile`) already does this: it installs Git, clones the pinned commit at build time (with the same commit guard as the editor image, so no runtime fetch of unpinned code) into `/opt/open-artifacts`, runs `npm ci`, and sets `OPEN_ARTIFACTS_CHECKOUT=/opt/open-artifacts` in the image. Standalone deployments must provision the checkout and Git themselves. With the checkout unset, native Docs ZIPs still open and Markdown preparation reports converter unavailability. The worker uses the pinned [`readImport` and `docFromImport`](https://github.com/openartifactsai/open-artifacts/blob/v0.38.0/packages/type-server/src/docs/import.ts) API, with an empty environment, scoped filesystem permissions, a 128 KiB source limit, a 2 MiB converted ZIP limit and a five-second deadline. The pinned Markdown reader decodes supported embedded images and handles remote images as links without fetching them. The worker's Node `--permission` invocation leaves network access available. Oversized sources, timeouts and conversion failures have distinct messages and the ordinary download URL remains available.

### Migration 007 rollout

1. Set `STUDIO_DOCS_POC=false` and `STUDIO_DOCS_EDITOR=false` across Studio and complete that rollout on the old image before starting any process that applies migration 007. Drain in-flight Docs requests. Docs launches and active editor grants are unavailable during this window.
2. Deploy the new BFF with Docs still disabled so migration 007 runs, and deploy the matching host plugin. The old BFF's claim upsert requires the composite primary key that migration 007 replaces.
3. After all old BFF replicas are gone and the updated plugin is ready, set `STUDIO_DOCS_EDITOR=true`. Rolling back to the old BFF after migration 007 requires keeping its Docs flag off.

## Integration and boundaries

- Studio requires the existing OIDC subject, `ownedRequest`, membership in `producedArtifacts`, current uploaded metadata, matching tenant and matching SHA-256. Supported D3 media types are `text/markdown` (converted to Docs) and the native `application/vnd.vela.open-artifacts.{docs,slides,sheets}.v1+zip`. Every archive has one enclosing folder: Docs holds only `doc/doc.json`, its `doc/tabs/*.json` and optionally a native `.artifact.json`; Slides holds `project/**`; Sheets holds `sheet/**`; the last two may also carry `_blobs/<32 hex>.<image or font>`. A `.artifact.json` marker must name the same type. The first import verifies the downloaded bytes and caps ZIP entries and expanded size (128 KiB source, 2 MiB saved export). The ordinary artifact download entry remains independent.
- The Studio BFF uses the host's ZIP import API. A PostgreSQL claim coordinates first import across Studio processes while downloads and host imports run outside database transactions. Studio records a copy only after import succeeds and the source and its ownership are revalidated. A distinct server-only principal owns each new import attempt. The reconciliation job runs at startup and every minute. It looks up expired attempts by owner, stores the host ID before trashing, rechecks that it has no mapping, and purges it. Empty lookups retry hourly while the claim is within 24 hours of expiry. The first successful empty lookup after that window removes the claim. Lookup errors keep the claim, and a copy that appears after its claim is removed requires host-side recovery. Claims from before migration 007 lack correlation and cannot identify older orphans. The official [`auth.authenticate` and `authz.role` plugin hooks](https://github.com/openartifactsai/open-artifacts/blob/v0.38.0/docs/plugins.md) authenticate the editor and grant editor access for the matching mapped document. A one-use POST exchanges a launch code for a distinct, host-only, HttpOnly cookie named for the document. Renewal rotates the browser grant and keeps the document binding for the same Studio session. The pinned host resolves the native page token against that binding and checks its current role on fresh access. The outer editor URL contains no credential. The role hook uses zero cache and rechecks Studio session, conversation ownership and source availability on fresh access. The editor receives neither Studio's session/CSRF tokens nor Vela's key. The host plugin disables guest/public sharing, external page networking, model/media access, remote MCP/Link approvals, and arbitrary imports by browser users.
- **发送给 Agent** is a Studio action. A plain native comment never contacts Vela. Studio re-reads the [native ZIP archive export](https://github.com/openartifactsai/open-artifacts/blob/v0.38.0/packages/host/src/core/app/library.ts) and parses each [Docs text selection anchor](https://github.com/openartifactsai/open-artifacts/blob/v0.38.0/packages/docs-editor/src/comments/anchor.ts) individually: a Slides comment keeps its JSON anchor while the slide it names is still `project/slides/<id>.html`, and a Sheets comment keeps its `cells:<sheet>/<row>/<column>[:<row>/<column>]` text anchor. The version hashes the persisted document and eligible comments. The prompt names the type and carries that type's own saved files as data: the deck index and slide HTML, or the sheet meta and its edit log. An outdated preview cannot create a new receipt. The receipt records the OIDC author, source, exact snapshot/digest, comment and anchor in the submitted payload. Studio commits that receipt before the HTTP request and derives a stable Vela request key from the copy, thread and message. Retries reuse the saved payload after later edits or source expiry, and Studio checks the tenant, receipt author and current aggregate ownership on each attempt. Vela's idempotency is scoped to tenant and original agent, and the payload uses the original aggregate. The snapshot is included directly in the bounded prompt so a candidate can be proposed without artifact download credentials.
- The hosted [`wake.deliver` hook](https://github.com/openartifactsai/open-artifacts/blob/v0.38.0/docs/plugins.md#hooks) receives request ID/text/time but no structured comment or revision, and some thread sends bypass it entirely. Hosted archive export also has no atomic compare-and-swap spanning the document and comment files. Studio binds to the snapshot it actually read from the saved files, with a fresh digest check before first submission. It does not claim that this is the native comment's creation revision or that historical character anchors will still resolve. After source expiry, ownership loss, or logout, new editor loads, content requests and writes are denied. Previously loaded browser content and open upstream event streams are outside that revocation guarantee. The upstream cookie-free content addresses and page tokens are capabilities within their active grant and must not be treated as safe share URLs.
- Studio currently records the bound version for sent feedback only. A candidate remains a new request in the original conversation. Applying a candidate as a new working revision, persistent save-by-save Studio history, rollback, multi-writer conflict handling, a complete stream revocation design, and two-tenant production-style isolation are follow-up scope. The fake control plane supplies a canned candidate and does not model the Vela runtime import or model execution. A host crash during unpacking, before the host creates its catalog entry, requires host-side storage recovery.

## Checks

```sh
STUDIO_TEST_DATABASE_URL=postgresql://vela:local-vela-only@127.0.0.1:55447/vela pnpm test
# OPEN_ARTIFACTS_CHECKOUT also enables the pinned converter in the PostgreSQL fixture,
# and runs the native Slides/Sheets end-to-end test against the real pinned host
# (a dependency-installed v0.38.0 checkout: npm ci; no build is needed).
# In the built Open Artifacts checkout, with Chrome available
node --test --test-name-pattern='Slides: PDF|Sheets: Excel|Docs: Word' e2e/host-exports.test.mjs
```

The PostgreSQL suite uses fake Vela and a narrow editor HTTP fixture to cover Studio behavior, including D3 Markdown import and feedback, ZIP compatibility, conversion errors with original downloads, a lost editor import reply and retryable purge, and a Vela acceptance followed by a lost HTTP reply, Studio restart, newer saved edits and replay of the original payload. It also covers native Slides and Sheets archives: source validation per type, a refused import when the editor answers with another type, and per-type comment anchors. That fixture is separate from the live upstream verification above. `test/server/native-editor-e2e.test.ts` adds the live-host check for native Slides and Sheets: with `OPEN_ARTIFACTS_CHECKOUT` set it starts the real pinned host (`packages/host/src/node/main.ts serve`), publishes a temporary deck and workbook through Studio, edits each through the editor's page APIs with a unique marker, and verifies the saved content (exported archive and workbook ops), the changed Studio snapshot version, and the same content and version after reopening in a fresh Studio OIDC session. It needs the checkout's `node_modules` (`npm ci`), not a UI build: the host is given stub `OA_UI_DIR`/`OA_ASSETS_DIR` pages because only its API and page APIs are exercised. Upstream's browser suite checks hosted export of Docs Word/Markdown, Slides PowerPoint and Sheets Excel sample files, including Office package contents. It does not cover importing exported Office files back into the editor or sending Slides and Sheets feedback through Studio.

Observed locally on the pinned host with Dex and fake Vela. Alice's new Studio chat published the source ZIP. The native editor opened with role `editor` and Ask disabled. The content iframe was cross-origin and the editor had no opener. An edited paragraph and its saved word-range comment survived host restart and reload. Before the explicit Studio send there was one request in the aggregate, and after it there were two, including the fake candidate. Bob opened his own copy and received `403` on Alice's outer editor URL and `404` on her editor metadata, ZIP export, and Studio snapshot. The original D3 bytes were also compared in the PostgreSQL test. Additional upstream samples passed a Slides stage-edit/save/undo test and a Sheets formula-write test. Studio's own Slides and Sheets path is also covered by the fixture suite, and the automated live-host check in `test/server/native-editor-e2e.test.ts` edits a native deck and workbook, saves, confirms the version change and reopens both in a new Studio session.
