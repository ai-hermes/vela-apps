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
| `studio-secrets.example.yaml` | Template for Secret `studio-secrets` (`pg-password`, `vela-tenant-key`, optional `STUDIO_OIDC_CLIENT_SECRET`). Documentation only — never commit real values. |
| `studio-bundle.example.yaml` | Optional third-party bundle overlay (OIDC/Dex, control-plane address, tenant). Same ConfigMap name as the `{}` placeholder in `studio.yaml`. |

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
  `vela-tenant-key`, `STUDIO_OIDC_CLIENT_SECRET`); reference it with
  `secretKeyRef`.
- **Change without rebuilding the image.** Edit/apply the ConfigMap then
  `rollout restart deployment/studio` (mounted ConfigMaps are refreshed
  eventually, but a restart makes it deterministic):

  ```bash
  kubectl --context kind-substrate -n vela-studio create configmap studio-bundle \
    --from-file=studio.config.json=./studio.config.json --dry-run=client -o yaml \
    | kubectl --context kind-substrate apply -f -
  ```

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
