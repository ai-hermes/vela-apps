# Vela Studio — cluster deployment (kind-substrate)

Scope: context `kind-substrate`, dedicated namespace **`vela-studio`**. Studio
is one Node BFF image that (with `STUDIO_STATIC_DIR=/app/dist`) also serves the
built SPA, plus its own PostgreSQL (schema `studio`). It talks to the
control-plane API over the cluster network. Nothing here touches
`vela-control-plane`, `vela-monitoring`, the runtime/substrate namespaces, or
the ambient databases.

Files:

| File | Purpose |
| --- | --- |
| `studio.yaml` | Namespace, PostgreSQL, Studio BFF, Services, NetworkPolicies, and the two ConfigMaps (`studio-config`, `studio-bundle`). |
| `studio-secrets.example.yaml` | Template for Secret `studio-secrets` (`pg-password`, `vela-tenant-key`, optional `STUDIO_OIDC_CLIENT_SECRET` and `STUDIO_DOCS_SECRET`). Documentation only. |
| `studio-bundle.example.yaml` | Optional third-party bundle overlay (OIDC/Dex, control-plane address, tenant). Same ConfigMap name as the `{}` placeholder in `studio.yaml`. |
| `studio-editor.yaml` | Optional Open Artifacts PVC, Deployment, Service and bridge NetworkPolicies. The example starts at zero replicas. |
| `studio-ingress.example.yaml` | Example Studio, editor and per-artifact HTTPS routes and permission for the Ingress controller to reach Studio. |

The default targets the [Vela control-plane deployment](https://github.com/ai-hermes/vela/tree/main/control-plane/deploy/kubernetes) and its `control-plane:8080` Service in `vela-control-plane`. To use another Vela endpoint, set `VELA_CONTROL_URL` in `studio-config` and allow the endpoint through `allow-studio-egress`. The browser continues to use the Studio origin.

## Deploy

Run the commands from `apps/studio/deploy/kubernetes/`.

1. **Image.** The [Studio workflow](../../../../.github/workflows/studio.yml) builds the image on pull requests and publishes `ghcr.io/ai-hermes/vela-apps-studio` on `main`, including manual runs on `main`. It publishes `main`, `latest`, and `sha-<full commit>` tags and records the image digest in the run summary. The manifest uses the `main` tag and a digest-pinned PostgreSQL image. Pin Studio to a tested digest for a rollout, or substitute the full refs for your mirror:

   ```bash
   STUDIO_IMAGE='ghcr.io/ai-hermes/vela-apps-studio@sha256:<published-digest>'
   POSTGRES_IMAGE=$(sed -n 's/^ *image: \(postgres:.*\)$/\1/p' studio.yaml)
   sed -e "s|ghcr.io/ai-hermes/vela-apps-studio:main|${STUDIO_IMAGE}|" \
       -e "s|postgres:18-alpine@sha256:[0-9a-f]*|${POSTGRES_IMAGE}|" \
       studio.yaml > /tmp/studio.rendered.yaml
   ```

2. **Apply `/tmp/studio.rendered.yaml`.** It includes the `vela-studio` Namespace and the
   ConfigMaps, so it creates those first; the pods stay pending until the
   Secret exists. To create the Namespace (and Secret) before the full apply,
   run `kubectl --context kind-substrate create namespace vela-studio` first —
   the later `apply` re-applies it idempotently.

3. **Secret** (out of band, never committed):

   ```bash
   kubectl --context kind-substrate -n vela-studio create secret generic studio-secrets \
     --from-literal=pg-password="$(openssl rand -hex 16)" \
     --from-literal=vela-tenant-key="acp_xxx"
   # add --from-literal=STUDIO_OIDC_CLIENT_SECRET=... only for OIDC mode
   ```

   Use a URL-safe (alphanumeric) `pg-password`: the Deployment composes
   `DATABASE_URL` from `$(PG_PASSWORD)` and Kubernetes does not URL-encode the
   substitution. To rotate, patch the Secret and restart the Deployments.

4. **Third-party bundle** (optional). Replace the empty `studio-bundle`
   ConfigMap with a flat JSON env map — see
   [`studio-bundle.example.yaml`](studio-bundle.example.yaml) — then restart
   Studio:

   ```bash
   kubectl --context kind-substrate apply -f studio-bundle.example.yaml
   kubectl --context kind-substrate -n vela-studio rollout restart deployment/studio
   ```

5. **Apply / rollout.**

   ```bash
   kubectl --context kind-substrate -n vela-studio rollout status deployment/studio-postgres
   kubectl --context kind-substrate -n vela-studio rollout status deployment/studio
   ```

   The BFF runs its own migrations on startup (`server/migrations/*.sql`,
   recorded in `studio.schema_migrations`, serialized with a PostgreSQL
   advisory lock). Verify the schema and health:

   ```bash
   kubectl --context kind-substrate -n vela-studio exec deploy/studio-postgres -- \
     psql -U vela -d vela -c '\dt studio.*'
   kubectl --context kind-substrate -n vela-studio exec deploy/studio -- \
     node -e 'fetch("http://127.0.0.1:8787/healthz").then(r=>r.text()).then(console.log)'
   ```

## Cut over an existing deployment

The old `ghcr.io/ai-hermes/vela-studio` package belongs to `ai-hermes/vela`. Wait for a successful `main` publish from this repository. A newly published GHCR package is private by default. Set its visibility to public for anonymous pulls, or configure the cluster to pull it with authorized registry credentials. Verify the digest is pullable from the target environment before changing the Deployment.

Update the image in your deployment source of truth. For an existing manually managed deployment, change just the image and watch the rollout. Keep the current namespace, PostgreSQL volume and schema, Secrets, bundle, and Vela endpoint. Record the currently running digest for rollback.

```bash
kubectl --context kind-substrate -n vela-studio set image deployment/studio \
  studio=ghcr.io/ai-hermes/vela-apps-studio@sha256:<published-digest>
kubectl --context kind-substrate -n vela-studio rollout status deployment/studio
```

Verify `/healthz`, sign-in, and Vela API access before retiring the old publisher. Keep the old digest or a mirror available for rollback. The migration retains the existing PostgreSQL migrations and API routes.

## Access

```bash
kubectl --context kind-substrate -n vela-studio port-forward svc/studio 5174:80
# open http://localhost:5174
```

`port-forward` works even with the restrictive NetworkPolicies because the
kubelet proxies into the pod network namespace (unfiltered). The `allow-studio-ingress`
policy additionally permits the control-plane gateway (`app: gateway`) to reach
the Service on 80/8787 for a future gateway/Ingress front door.

- **Non-OIDC (lab default).** Log in with the Vela tenant key via
  「数据源与账号」 (the browser holds a cookie session; writes need
  `X-CSRF-Token`). `VELA_TENANT_ID=vela` locks the single tenant.
- **OIDC.** Configure the bundle (issuer/client id/allowed emails+groups/
  `STUDIO_PUBLIC_URL`) with a redirect URI of
  `https://studio.example.com/api/auth/oidc/callback`, keep
  `STUDIO_OIDC_CLIENT_SECRET` in `studio-secrets`, and route **all** `/api/*`
  through the BFF without stripping `/api`. See
  [`../dex/README.md`](../dex/README.md).

## Personal Agent (read-only sessions)

In OIDC mode Studio can show each user's [Personal Agent](../../../personal-agent/README.md)
sessions (list + request history) through a read-only server-to-server bridge
(`/api/studio/personal/sessions[...]`). Without a working pair the page returns
`503 Personal Agent is not configured`, so configure both sides together:

1. **Minimal Studio configuration.** Set the non-secret base URL in the
   `studio-bundle` ConfigMap (`PERSONAL_AGENT_URL`, HTTPS) and the shared token
   in Secret `studio-secrets` (`PERSONAL_AGENT_STUDIO_TOKEN`, 32–512 bytes).
   `studio.yaml` already injects the token from the Secret (optional); apply
   the examples and restart Studio:

   ```bash
   kubectl --context kind-substrate apply -f studio-bundle.example.yaml
   kubectl --context kind-substrate -n vela-studio create secret generic studio-secrets \
     --from-literal=PERSONAL_AGENT_STUDIO_TOKEN="$(openssl rand -hex 32)" \
     --dry-run=client -o yaml | kubectl --context kind-substrate apply -f -  # merge with existing keys
   kubectl --context kind-substrate -n vela-studio rollout restart deployment/studio
   ```

   `PERSONAL_AGENT_STUDIO_TOKEN` must equal Personal Agent's
   `PERSONAL_STUDIO_TOKEN`, and Personal Agent's `PERSONAL_OIDC_ISSUER` must
   equal Studio's `STUDIO_OIDC_ISSUER` byte-for-byte (Studio forwards its
   verified issuer + subject; the issuer is the cross-check that the subject
   came from the same provider). Secrets never reach the browser.

2. **Prerequisites on the Personal Agent side.** The app must be deployed
   (independent PostgreSQL with a non-superuser role, `personal_agent` schema
   with RLS), registered with Dex as a confidential OIDC client (PKCE S256,
   `client_secret_post`, redirect `${PERSONAL_PUBLIC_URL}/auth/callback`), and
   wired to a dedicated Vela Agent (`isolationPolicy: dedicated`, `VELA_PERSONAL_AGENT_ID`)
   with the Actor/MCP egress described in
   [`apps/personal-agent/README.md`](../../../personal-agent/README.md).

3. **Egress.** `allow-studio-egress` only opens DNS, the Studio PostgreSQL and
   the control-plane API. The Studio pod must also reach `PERSONAL_AGENT_URL`
   over HTTPS and trust its certificate (`NODE_EXTRA_CA_CERTS` for a lab CA);
   for an in-cluster Personal Agent service add a `to:` rule for its pods/port
   to `allow-studio-egress`.

4. **Verify prerequisites.** Run the read-only deployment prerequisite
   check; it exits non-zero listing every blocker (missing URL, missing or
   mismatched token, unreachable Personal Agent, undeployed workload) and
   never prints secret values:

   ```bash
   python3 apps/studio/deploy/kubernetes/check-personal-agent-prerequisites.py
   ```

   Once the pair is configured, run the repeatable dual-user acceptance script
   `apps/studio/test/acceptance/personal-agent-isolation.mjs` (live-lab and
   local-fixture modes; see its header) to verify alice/bob session lists and
   detail, memory read/write isolation, and cross-user access denial.

## Third-party configuration / bundle

Studio reads environment-specific configuration at runtime, so nothing has to
be baked into the image.

- **Format.** `studio-bundle` ConfigMap key `studio.config.json`, mounted at
  `/etc/studio/studio.config.json` and selected by `STUDIO_CONFIG_FILE`. It is a
  flat JSON object: key = environment variable name, value = string.
- **Priority.** Explicit process env wins over the bundle (bundle loader fills
  only what is not already set). `envFrom: studio-config` also counts as
  explicit env, so a key set in `studio-config` (e.g. `VELA_CONTROL_URL`) will
  not be overridden by the bundle until you remove it there.
- **ConfigMap vs Secret.** ConfigMaps for non-secret values (issuer URL, client
  id, allowed emails/groups, public URL, control-plane address, tenant id,
  auth mode). Secret `studio-secrets` for anything sensitive (`pg-password`,
  `vela-tenant-key`, `STUDIO_OIDC_CLIENT_SECRET`, `STUDIO_DOCS_SECRET`); reference it with
  `secretKeyRef`.
- **Change without rebuilding the image.** Edit/apply the ConfigMap then
  `rollout restart deployment/studio` (mounted ConfigMaps are refreshed
  eventually, but a restart makes it deterministic):

  ```bash
  kubectl --context kind-substrate -n vela-studio create configmap studio-bundle \
    --from-file=studio.config.json=./studio.config.json --dry-run=client -o yaml \
    | kubectl --context kind-substrate apply -f -
  ```

## Open Artifacts editor

The image builds the upstream Node host at `v0.38.0` and checks out commit
`09681343eb3d8c4e5b17ce5836486336690f7bd6`. It loads the existing
[Studio Docs PoC plugin](../../poc/open-artifacts/host-plugin.mjs). The Studio
workflow builds the editor image without publishing it. From the repository
root, run:

```sh
docker build -f apps/studio/editor/Dockerfile -t studio-editor:v0.38.0 .
```

For a disposable kind cluster, load the image with `kind load docker-image
studio-editor:v0.38.0 --name <cluster>`. Otherwise publish to your registry
and set the editor `image` to its digest. Apply `studio.yaml` before the editor
manifest so the namespace, Studio Service and default-deny policy exist.

The Studio BFF image also bakes the **Markdown → Docs converter**: Git plus a
dependency-installed Open Artifacts checkout pinned to the same commit
`09681343…` at `/opt/open-artifacts`, with `OPEN_ARTIFACTS_CHECKOUT` set in the
image. D3 Markdown preparation needs no runtime fetch or extra provisioning;
to use a different checkout, override `OPEN_ARTIFACTS_CHECKOUT` via
`studio-config` (explicit process env wins over the bundle and the image ENV).

### Activating the editor (after [#14](https://github.com/ai-hermes/vela-apps/issues/14) / [#32](https://github.com/ai-hermes/vela-apps/pull/32))

The split HTTPS + internal Service topology is supported by the packaged
plugin and Studio BFF. The example starts at one replica; configure it as
follows:

- Studio bundle (`studio-bundle`): `STUDIO_DOCS_EDITOR=true`,
  `STUDIO_DOCS_EDITOR_ORIGIN=https://<editor-origin>` (public browser
  origin), `STUDIO_DOCS_EDITOR_SERVICE_ORIGIN=http://studio-editor.vela-studio.svc.cluster.local:4900`
  (BFF ZIP import/export and snapshot reads over the cluster network), and
  `STUDIO_DOCS_SECRET` in `studio-secrets` (`openssl rand -hex 32`).
- Editor: set `OA_APP_ORIGIN`, `OA_CONTENT_ORIGIN` and `OA_FRAME_ANCESTORS`
  to the public HTTPS origins; keep `OA_TRUST_PROXY=1`. The plugin
  `OA_PLUGINS` config needs `studioOrigin` (public Studio origin) and
  `studioServiceOrigin` = `http://<studio-service-clusterIP>` — port 80 is
  the HTTP default and must be omitted (`URL.origin` strips `:80`, so an
  explicit `:80` fails the plugin's validation). Update the ClusterIP if the
  Studio Service is recreated. The editor policy excludes DNS egress, so
  this internal callback uses the Service IP, not its DNS name.
- Content origin must be on a different registrable domain from the editor
  app origin (the host rejects same-site content origins; use a separate
  domain for `*.content.<domain>`), or set `OA_CONTENT_SAME_SITE=true` and
  accept the weaker isolation described in the PoC README.
- Create `studio-editor-signing` with a separate `OA_SIGNING_KEYS` value
  (`openssl rand -hex 32`). Both workloads read `STUDIO_DOCS_SECRET`
  individually; the editor pod receives the bridge and editor signing keys
  only. Restart both workloads together after changing the shared secret.
- OIDC: the Studio BFF must reach its `STUDIO_OIDC_ISSUER` (allow egress to
  the issuer host or route it through the TLS gateway) and trust its
  certificate (`NODE_EXTRA_CA_CERTS` for a lab CA).

Use a CNI that enforces NetworkPolicy. Match `ingressClassName`, the
controller namespace and pod labels in the two example manifests to your
pod-network Ingress controller. The editor policy allows TCP ingress from
that controller and Studio BFF, and egress to the Studio BFF only. The plugin
selects the callback path because NetworkPolicy filters peers and ports.
The base DNS policy excludes the editor. If the controller has default-deny
egress in its own namespace, allow its connections to both Services there.

Verify the HTTPS launch, edit and ZIP round-trip through the example routes:
the editor callback and BFF ZIP requests reach their internal Services, the
Ingress controller reaches the permitted pods, and the policies block traffic
from unrelated pods and editor egress to DNS and the Ingress controller.

### Domains and TLS

| Role | Example | Ingress TLS Secret |
| --- | --- | --- |
| Studio SPA, API and OIDC callback | `studio.example.com` | `studio-tls` |
| Editor app and Docs launch | `editor.example.net` | `studio-editor-tls` |
| Per-artifact content | `*.content.example.org` | `studio-editor-content-tls` |

Set DNS for the two app names and the wildcard to the Ingress address.
`OA_CONTENT_ORIGIN` uses `{id}` for the wildcard label. Use a separate
registrable domain for content, such as `example.org` here. Putting
`*.content.editor.example.net` under the editor app's domain would leave
content same-site with the editor. Cross-site isolation keeps artifact pages
away from the editor session cookie. Leave `OA_CONTENT_SAME_SITE` unset.
See the [PoC isolation notes](../../poc/open-artifacts/README.md#integration-and-boundaries)
and [upstream hosting guide](https://github.com/openartifactsai/open-artifacts/blob/v0.38.0/docs/hosting.md#one-domain-for-both).

Provision the three TLS Secrets in `vela-studio`. The content certificate
must cover `*.content.example.org` exactly (for example, obtain it via ACME
DNS-01). Configure the Ingress to preserve the requested host, overwrite
`X-Forwarded-Host` and `X-Forwarded-Proto` with trusted values, and forward
WebSocket upgrades. Set the Ingress request size limit high enough for the
approved upload size if the controller imposes one. Use HTTPS for all
three routes and register the public Studio `/api/auth/oidc/callback` URI.

### Back up and upgrade

All editor writes go to the PVC at `/var/lib/open-artifacts` (`OA_DATA_DIR`),
including the SQLite catalog and saved artifact files. Keep a single writer.
Scale the editor to zero before taking a volume snapshot or copying the
volume so the catalog and files describe the same point in time. Back up the
Studio database and signing configuration separately. Restore them with the
matching editor data into a disposable environment and verify an existing
document and saved comment before relying on the backup.

For an upgrade, verify the new tag's exact commit and rebuild. On a restored
disposable copy, recheck `auth.authenticate` (service identity and scoped
user grants), `authz.role` (per-document access and revocation), and ZIP
import/export (Docs, saved edits and comment anchors). Run steps 1 and 2 of
the [PoC walkthrough](../../poc/open-artifacts/README.md#run-locally) against
synthetic data before rolling out the new digest.

## Production notes

- **TLS / Ingress.** The lab is HTTP. Terminate TLS at an Ingress/LB, point
  `/api/*` at the Studio BFF (do not strip `/api`) and the rest at the SPA, and
  set `STUDIO_PUBLIC_URL` to the external origin. Tighten
  `allow-studio-ingress` to the ingress-controller source range.
- **Single scheduler.** `STUDIO_SCHEDULER=on` runs an in-process cron loop;
  keep Studio at one replica while it is enabled (`scheduled_runs` has a unique
  constraint, but one scheduler is the intended topology). Scale reads by
  moving the scheduler off first.
- **Secrets.** Do not commit `studio-secrets`; manage it with your secret store
  / sealed-secrets / External Secrets. Rotate `pg-password` and
  `vela-tenant-key` by patching the Secret and restarting the deployments.
- **PostgreSQL.** The lab PG has no TLS and is reachable only inside
  `vela-studio` (see `allow-studio-postgres`). For production use a managed /
  TLS-enabled PostgreSQL and put the full connection string (`sslmode=...`) in
  the Secret instead of composing it from `$(PG_PASSWORD)`.
- **Egress.** `allow-studio-egress` only opens DNS, the local PostgreSQL, and
  the control-plane API. An OIDC deployment must also allow egress to the
  bundle-configured issuer host.
