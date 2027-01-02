#!/usr/bin/env python3
"""Read-only preflight for Studio's read-only Personal Agent bridge.

Checks the deployment prerequisites described in
`apps/studio/deploy/kubernetes/README.md#personal-agent-read-only-sessions`
without mutating the cluster and without printing secret values.

Environment overrides:
  KUBE_CONTEXT            kubectl context (default: kind-substrate)
  STUDIO_NAMESPACE        Studio namespace (default: vela-studio)
  PERSONAL_NAMESPACE      Personal Agent namespace (default: auto-discover)
  STUDIO_SECRET_NAME      Studio Secret (default: studio-secrets)
  PERSONAL_AGENT_URL      expected Personal Agent base URL (optional override)
  EXPECTED_USERS          comma-separated emails that must be admitted by
                          STUDIO_OIDC_ALLOWED_EMAILS (default:
                          alice@example.com,bob@example.com)

Exit code 0 only when no [BLOCKED] check remains. Warnings describe manual
steps that cannot be verified from the manifests alone.
"""

import base64
import json
import os
import subprocess
import sys
import urllib.parse

CONTEXT = os.environ.get("KUBE_CONTEXT", "kind-substrate")
NS = os.environ.get("STUDIO_NAMESPACE", "vela-studio")
PERSONAL_NS = os.environ.get("PERSONAL_NAMESPACE", "").strip()
SECRET_NAME = os.environ.get("STUDIO_SECRET_NAME", "studio-secrets")
EXPECTED_URL = os.environ.get("PERSONAL_AGENT_URL", "").strip()
EXPECTED_USERS = [
    item.strip()
    for item in os.environ.get(
        "EXPECTED_USERS", "alice@example.com,bob@example.com"
    ).split(",")
    if item.strip()
]

blocked = []
warned = []


def emit(tag, message):
    print(f"[{tag}] {message}")
    if tag == "BLOCKED":
        blocked.append(message)
    elif tag == "WARN":
        warned.append(message)


def kubectl_json(*args, allow_failure=False):
    cmd = ["kubectl", "--context", CONTEXT, *args, "-o", "json"]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        if allow_failure:
            return None
        raise RuntimeError(
            f"kubectl {' '.join(args)} failed: {result.stderr.strip()}"
        )
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError:
        return None


def kubectl_text(*args, allow_failure=False):
    cmd = ["kubectl", "--context", CONTEXT, *args]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        if allow_failure:
            return None
        raise RuntimeError(
            f"kubectl {' '.join(args)} failed: {result.stderr.strip()}"
        )
    return result.stdout


def env_map(container):
    """Return {name: (kind, value_or_ref)} for a container env list."""
    out = {}
    for item in container.get("env") or []:
        name = item.get("name")
        if not name:
            continue
        if "value" in item:
            out[name] = ("value", item.get("value") or "")
        elif "valueFrom" in item:
            ref = item["valueFrom"].get("secretKeyRef")
            if ref:
                out[name] = ("secret", (ref.get("name"), ref.get("key")))
            else:
                out[name] = ("other", None)
    return out


def effective_studio_config(deployment):
    """Merge Studio config using the BFF precedence: deployment env and
    envFrom ConfigMaps are explicit process env; the bundle only fills unset
    keys. Returns {key: value} for non-secret values, plus a set of env names
    backed by Secrets."""
    container = deployment["spec"]["template"]["spec"]["containers"][0]
    values = {}
    secret_envs = set()
    for name, (kind, payload) in env_map(container).items():
        if kind == "value":
            values[name] = payload
        elif kind == "secret":
            secret_envs.add(name)
    for source in container.get("envFrom") or []:
        cm_ref = source.get("configMapRef")
        if not cm_ref:
            continue
        cm = kubectl_json("-n", NS, "get", "configmap", cm_ref["name"],
                          allow_failure=True)
        if cm:
            # Explicit process env wins over envFrom ConfigMaps (BFF loader).
            for key, value in (cm.get("data") or {}).items():
                values.setdefault(key, value)
    bundle_raw = kubectl_text(
        "-n", NS, "get", "configmap", "studio-bundle",
        "-o", "jsonpath={.data.studio\\.config\\.json}",
        allow_failure=True,
    )
    if bundle_raw and bundle_raw.strip():
        try:
            bundle = json.loads(bundle_raw)
        except json.JSONDecodeError:
            emit("BLOCKED", "ConfigMap studio-bundle is not valid JSON")
            bundle = {}
        for key, value in bundle.items():
            if key not in values:
                values[key] = value if isinstance(value, str) else str(value)
    return values, secret_envs


def secret_data(name, namespace):
    secret = kubectl_json("-n", namespace, "get", "secret", name,
                          allow_failure=True)
    if secret is None:
        return None
    return {
        key: (len(value.encode()) if value is not None else None)
        for key, value in (secret.get("data") or {}).items()
    }


def main():
    print(f"Studio -> Personal Agent prerequisite check "
          f"(context={CONTEXT}, namespace={NS})")

    context = kubectl_text("config", "current-context", allow_failure=True)
    if context is None or context.strip() != CONTEXT:
        emit("BLOCKED", f"kubectl current-context is "
                        f"{context.strip() if context else 'unavailable'}, "
                        f"expected {CONTEXT}")
        finish()
        return
    emit("PASS", f"kubectl context {CONTEXT}")

    deploy = kubectl_json("-n", NS, "get", "deployment", "studio",
                          allow_failure=True)
    if deploy is None:
        emit("BLOCKED", f"Studio Deployment not found in namespace {NS}")
        finish()
        return
    ready = (deploy.get("status") or {}).get("readyReplicas") or 0
    if ready < 1:
        emit("BLOCKED", f"Studio Deployment has no ready replicas in {NS}")
    else:
        emit("PASS", f"Studio Deployment ready ({ready} replica(s))")

    values, secret_envs = effective_studio_config(deploy)

    issuer = values.get("STUDIO_OIDC_ISSUER", "").strip()
    public_url = values.get("STUDIO_PUBLIC_URL", "").strip()
    if not issuer or not public_url:
        emit("BLOCKED", "Studio OIDC is not configured "
                        "(STUDIO_OIDC_ISSUER / STUDIO_PUBLIC_URL missing); "
                        "the Personal Agent bridge requires OIDC mode")
    else:
        emit("PASS", f"Studio OIDC configured (issuer={issuer})")

    allowed = [
        item.strip().lower()
        for item in values.get("STUDIO_OIDC_ALLOWED_EMAILS", "").split(",")
        if item.strip()
    ]
    missing_users = [user for user in EXPECTED_USERS
                     if user.lower() not in allowed]
    if missing_users:
        emit("BLOCKED", "Studio STUDIO_OIDC_ALLOWED_EMAILS is missing test "
                        f"user(s): {', '.join(missing_users)}")
    elif EXPECTED_USERS:
        emit("PASS", "Studio admits all expected test users by email")

    personal_url = (EXPECTED_URL or values.get("PERSONAL_AGENT_URL", "")).strip()
    if not personal_url:
        emit("BLOCKED", "PERSONAL_AGENT_URL is not configured for Studio "
                        "(set it in ConfigMap studio-bundle, not in the Secret)")
    else:
        parsed = urllib.parse.urlparse(personal_url)
        if parsed.scheme != "https":
            emit("BLOCKED", f"PERSONAL_AGENT_URL must use HTTPS: {personal_url}")
        else:
            emit("PASS", f"Studio PERSONAL_AGENT_URL configured ({personal_url})")

    studio_secret = secret_data(SECRET_NAME, NS)
    if studio_secret is None:
        emit("BLOCKED", f"Secret {SECRET_NAME} not found in {NS}")
    else:
        token_len = studio_secret.get("PERSONAL_AGENT_STUDIO_TOKEN")
        if token_len is None:
            emit("BLOCKED", f"Secret {SECRET_NAME} is missing "
                            "PERSONAL_AGENT_STUDIO_TOKEN")
        elif not 32 <= token_len <= 512:
            emit("BLOCKED", "PERSONAL_AGENT_STUDIO_TOKEN length is outside "
                            f"32..512 bytes ({token_len})")
        else:
            emit("PASS", "Studio Secret has a PERSONAL_AGENT_STUDIO_TOKEN of "
                         f"valid length ({token_len} bytes)")
        if "PERSONAL_AGENT_STUDIO_TOKEN" not in secret_envs:
            emit("BLOCKED", "Studio Deployment does not pass "
                            "PERSONAL_AGENT_STUDIO_TOKEN from the Secret "
                            "(expected env secretKeyRef in studio.yaml)")
        else:
            emit("PASS", "Studio Deployment injects "
                         "PERSONAL_AGENT_STUDIO_TOKEN as an env var")
        if "PERSONAL_AGENT_STUDIO_TOKEN" in values:
            emit("BLOCKED", "PERSONAL_AGENT_STUDIO_TOKEN is present as a "
                            "non-secret config value (ConfigMap/bundle); move "
                            "it to the Secret")

    # Discover Personal Agent workload.
    personal_deploy = None
    personal_ns = PERSONAL_NS
    if personal_ns:
        personal_deploy = kubectl_json("-n", personal_ns, "get", "deployment",
                                       "personal-agent", allow_failure=True)
    if personal_deploy is None:
        all_deploys = kubectl_json("get", "deployments", "--all-namespaces",
                                   allow_failure=True) or {}
        for item in all_deploys.get("items") or []:
            meta = item.get("metadata") or {}
            labels = meta.get("labels") or {}
            if meta.get("name") == "personal-agent" or \
                    labels.get("app") == "personal-agent":
                personal_deploy = item
                personal_ns = meta.get("namespace")
                break
    if personal_deploy is None:
        emit("BLOCKED", "No Personal Agent Deployment (app=personal-agent) "
                        "found in the cluster; deploy apps/personal-agent "
                        "first (see apps/personal-agent/README.md)")
    else:
        p_ready = (personal_deploy.get("status") or {}).get("readyReplicas") or 0
        if p_ready < 1:
            emit("BLOCKED", "Personal Agent Deployment in "
                            f"{personal_ns} has no ready replicas")
        else:
            emit("PASS", f"Personal Agent Deployment ready in {personal_ns} "
                         f"({p_ready} replica(s))")
        p_container = personal_deploy["spec"]["template"]["spec"]["containers"][0]
        p_env = env_map(p_container)
        p_issuer = p_env.get("PERSONAL_OIDC_ISSUER", ("", ""))[1]
        if p_issuer and issuer and p_issuer != issuer:
            emit("BLOCKED", "PERSONAL_OIDC_ISSUER does not match Studio "
                            f"STUDIO_OIDC_ISSUER (personal={p_issuer}, "
                            f"studio={issuer}); Studio's subject pass-through "
                            "requires byte-for-byte equality")
        elif p_issuer:
            emit("PASS", "Personal Agent OIDC issuer matches Studio")
        for required in ("PERSONAL_OIDC_CLIENT_ID", "PERSONAL_OIDC_CLIENT_SECRET",
                         "PERSONAL_STUDIO_TOKEN", "VELA_PERSONAL_AGENT_ID",
                         "VELA_URL", "VELA_TENANT_ID", "VELA_TENANT_KEY",
                         "VELA_ACTOR_LOOKUP_ADMIN_TOKEN", "PERSONAL_DATABASE_URL"):
            if required not in p_env:
                emit("BLOCKED", f"Personal Agent env is missing {required}")
        agent_id = p_env.get("VELA_PERSONAL_AGENT_ID", ("", ""))[1]
        if agent_id:
            emit("PASS", "Personal Agent has VELA_PERSONAL_AGENT_ID configured")
            emit("WARN", "Verify the Vela Agent is enabled with "
                         "isolationPolicy=dedicated and that /mcp egress + "
                         "runtime ActorTemplate are registered (not checked "
                         "from manifests here)")
        # Compare shared tokens in memory without printing either value.
        p_token_kind, p_token_payload = p_env.get(
            "PERSONAL_STUDIO_TOKEN", ("", None))
        if p_token_kind == "value" and studio_secret is not None and \
                "PERSONAL_AGENT_STUDIO_TOKEN" in studio_secret:
            studio_secret_raw = kubectl_text(
                "-n", NS, "get", "secret", SECRET_NAME,
                "-o", "jsonpath={.data.PERSONAL_AGENT_STUDIO_TOKEN}",
                allow_failure=True,
            )
            try:
                studio_token = base64.b64decode(
                    (studio_secret_raw or "").strip()).decode()
            except Exception:
                studio_token = None
            if studio_token is not None:
                if studio_token != p_token_payload:
                    emit("BLOCKED", "PERSONAL_AGENT_STUDIO_TOKEN differs from "
                                    "Personal Agent PERSONAL_STUDIO_TOKEN")
                else:
                    emit("PASS", "Studio and Personal Agent share the same "
                                 "bridge token")

    # Reachability of Personal Agent and its OIDC discovery from Studio's pod.
    if personal_url:
        js = (
            "const base=process.argv[1];"
            "Promise.all([fetch(base+'/healthz',{signal:AbortSignal.timeout(8000)})"
            ".then(async r=>({ok:r.ok,status:r.status,body:(await r.text()).slice(0,120)}))"
            ".catch(e=>({error:e.name+': '+e.message})),"
            "fetch(base+'/.well-known/openid-configuration',"
            "{signal:AbortSignal.timeout(8000)})"
            ".then(r=>({ok:r.ok,status:r.status})).catch(e=>({error:e.message}))"
            "]).then(x=>console.log(JSON.stringify(x)))"
        )
        out = kubectl_text("-n", NS, "exec", "deploy/studio", "--",
                           "node", "-e", js, personal_url, allow_failure=True)
        if out is None:
            emit("BLOCKED", "Could not exec into Studio pod to test "
                            "PERSONAL_AGENT_URL reachability")
        else:
            try:
                health, discovery = json.loads(out.strip().splitlines()[-1])
                health_ok = bool(health.get("ok")) and \
                    json.loads(health.get("body") or "{}").get("status") == "ok"
            except Exception:
                health, discovery = {"error": "invalid probe output"}, {}
                health_ok = False
            if health_ok:
                emit("PASS", "Studio pod reaches Personal Agent /healthz")
            else:
                emit("BLOCKED", "Studio pod cannot reach Personal Agent "
                                f"/healthz: {health}")
            if discovery.get("ok"):
                emit("PASS", "Studio pod reaches Personal Agent OIDC discovery")
            else:
                emit("BLOCKED", "Studio pod cannot reach Personal Agent OIDC "
                                f"discovery (check allow-studio-egress "
                                f"NetworkPolicy and issuer TLS trust): {discovery}")

    finish()


def finish():
    print()
    if blocked:
        print(f"RESULT: BLOCKED ({len(blocked)} blocker(s), "
              f"{len(warned)} warning(s))")
        sys.exit(1)
    print(f"RESULT: READY ({len(warned)} warning(s))")
    sys.exit(0)


if __name__ == "__main__":
    main()
