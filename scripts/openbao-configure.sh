#!/usr/bin/env bash

set -euo pipefail

for tool in kubectl python3; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done

K8S_CONTEXT="${K8S_CONTEXT:-jobs}"
OPENBAO_NAMESPACE="${OPENBAO_NAMESPACE:-openbao}"
OPENBAO_POD="${OPENBAO_POD:-openbao-0}"
JOBS_NAMESPACE="${JOBS_NAMESPACE:-jobs}"
OPENBAO_AUTH_AUDIENCE="${OPENBAO_AUTH_AUDIENCE:-openbao}"
OPENBAO_TOKEN_TTL="${OPENBAO_TOKEN_TTL:-5m}"
OPENBAO_TOKEN_MAX_TTL="${OPENBAO_TOKEN_MAX_TTL:-15m}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
POLICY_DIR="${POLICY_DIR:-${REPO_ROOT}/openbao/policies}"

OPENBAO_DIR="${OPENBAO_DIR:-${HOME}/.openbao/jobs}"
INIT_FILE="${INIT_FILE:-${OPENBAO_DIR}/init.json}"

# Verify OpenBao is initialized and unsealed before configuring.
set +e
status_json="$(kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
  exec "$OPENBAO_POD" -- bao status -format=json 2>/dev/null)"
status_rc=$?
set -e
if [[ "$status_rc" -ne 0 ]]; then
  echo "OpenBao is not ready/unsealed (bao status exit ${status_rc}). Run 'pnpm openbao:unseal' first." >&2
  exit 1
fi

if [[ -z "${BAO_TOKEN:-}" && ! -f "$INIT_FILE" ]]; then
  echo "Missing BAO_TOKEN env var and ${INIT_FILE}. Cannot authenticate to OpenBao." >&2
  exit 1
fi

emit_bao_token() {
  if [[ -n "${BAO_TOKEN:-}" ]]; then
    printf '%s\n' "$BAO_TOKEN"
  else
    python3 - "$INIT_FILE" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    token = json.load(fh).get("root_token") or ""
if not token:
    sys.stderr.write("Missing root_token in init file.\n")
    sys.exit(1)
print(token)
PY
  fi
}

# Streams the token over stdin into the pod so it never appears in host or pod argv.
bao_authed() {
  emit_bao_token | kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
    exec -i "$OPENBAO_POD" -- \
    sh -c 'IFS= read -r BAO_TOKEN && export BAO_TOKEN && exec bao "$@"' _ "$@"
}

# Streams the token on line 1 followed by stdin payload (e.g. policy HCL) to bao.
bao_authed_stdin() {
  {
    emit_bao_token
    cat
  } | kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
    exec -i "$OPENBAO_POD" -- \
    sh -c 'IFS= read -r BAO_TOKEN && export BAO_TOKEN && exec bao "$@"' _ "$@"
}

# 1. Ensure KV v2 secrets engine is enabled at secret/.
secrets_json="$(bao_authed secrets list -format=json)"
kv_state="$(
  python3 -c '
import json, sys
mounts = json.loads(sys.stdin.read())
m = mounts.get("secret/")
if not m:
    print("missing")
elif m.get("type") == "kv" and str((m.get("options") or {}).get("version", "1")) == "2":
    print("kv2")
elif m.get("type") == "kv":
    print("kv1")
else:
    print("other:" + str(m.get("type")))
' <<< "$secrets_json"
)"

case "$kv_state" in
  kv2)
    echo "KV v2 secrets engine already enabled at secret/."
    ;;
  missing)
    echo "Enabling KV v2 secrets engine at secret/..."
    bao_authed secrets enable -path=secret -version=2 kv
    ;;
  kv1)
    echo "Upgrading existing KV v1 engine at secret/ to KV v2..."
    bao_authed kv enable-versioning secret/
    ;;
  *)
    echo "Unexpected secrets engine mounted at secret/ (${kv_state})." >&2
    exit 1
    ;;
esac

# 2. Verify (or enable) stdout file audit device with default HMAC of sensitive values.
audit_json="$(bao_authed audit list -format=json)"
audit_state="$(
  python3 -c '
import json, sys
devices = json.loads(sys.stdin.read())
for path, cfg in devices.items():
    opts = cfg.get("options") or {}
    if cfg.get("type") == "file" and opts.get("file_path") == "stdout":
        if str(opts.get("log_raw", "false")).lower() == "true":
            print("raw:" + path)
        else:
            print("ok:" + path)
        sys.exit(0)
print("missing")
' <<< "$audit_json"
)"

case "$audit_state" in
  ok:*)
    echo "Stdout file audit device is active at '${audit_state#ok:}' (HMAC hashing enabled)."
    ;;
  raw:*)
    echo "Error: audit device '${audit_state#raw:}' has log_raw=true; sensitive values must remain HMAC-hashed." >&2
    exit 1
    ;;
  missing)
    echo "Stdout audit device not active yet; attempting API enable..."
    if ! bao_authed audit enable -path=to-stdout file file_path=stdout; then
      echo "Could not enable audit device via API (OpenBao v2 disables API audit creation by default)." >&2
      echo "Ensure the declarative 'audit \"file\" \"to-stdout\"' block is present in terraform/openbao/values.yaml." >&2
      exit 1
    fi
    ;;
esac

# 3. Ensure Kubernetes auth method is enabled and configured for in-cluster TokenReview.
auth_json="$(bao_authed auth list -format=json)"
k8s_auth_state="$(
  python3 -c '
import json, sys
auths = json.loads(sys.stdin.read())
m = auths.get("kubernetes/")
if not m:
    print("missing")
elif m.get("type") == "kubernetes":
    print("ok")
else:
    print("other:" + str(m.get("type")))
' <<< "$auth_json"
)"

case "$k8s_auth_state" in
  ok)
    echo "Kubernetes auth method already enabled at auth/kubernetes/."
    ;;
  missing)
    echo "Enabling Kubernetes auth method at auth/kubernetes/..."
    bao_authed auth enable kubernetes
    ;;
  *)
    echo "Unexpected auth method mounted at auth/kubernetes/ (${k8s_auth_state})." >&2
    exit 1
    ;;
esac

# Omit token_reviewer_jwt and kubernetes_ca_cert (disable_local_ca_jwt=false) so OpenBao
# automatically uses and rotates its own in-cluster projected SA token and CA.
emit_bao_token | kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
  exec -i "$OPENBAO_POD" -- \
  sh -c 'IFS= read -r BAO_TOKEN && export BAO_TOKEN && exec bao write auth/kubernetes/config kubernetes_host="https://${KUBERNETES_SERVICE_HOST}:${KUBERNETES_SERVICE_PORT}" disable_local_ca_jwt=false'
echo "Configured auth/kubernetes/config using in-cluster Kubernetes API host and local projected SA token."

# 4. Write read-only ACL policies from openbao/policies/*.hcl.
WORKLOAD_ROLES=(jobs-api jobs-worker jobs-postgres jobs-rabbitmq)
for role in "${WORKLOAD_ROLES[@]}"; do
  policy_file="${POLICY_DIR}/${role}.hcl"
  if [[ ! -f "$policy_file" ]]; then
    echo "Missing policy file: ${policy_file}" >&2
    exit 1
  fi
  bao_authed_stdin policy write "$role" - < "$policy_file"
done
echo "Applied read-only ACL policies: ${WORKLOAD_ROLES[*]}."

# 5. Configure Kubernetes auth roles bound to exact ServiceAccount names, namespace, and audience.
# Short token TTLs (5m / 15m max) fit init-only injection: vault-agent-init authenticates once,
# renders secrets in seconds, and exits immediately without long-lived sessions.
for role in "${WORKLOAD_ROLES[@]}"; do
  bao_authed write "auth/kubernetes/role/${role}" \
    bound_service_account_names="$role" \
    bound_service_account_namespaces="$JOBS_NAMESPACE" \
    audience="$OPENBAO_AUTH_AUDIENCE" \
    token_policies="$role" \
    token_ttl="$OPENBAO_TOKEN_TTL" \
    token_max_ttl="$OPENBAO_TOKEN_MAX_TTL" \
    alias_name_source="serviceaccount_uid"
done
echo "Configured Kubernetes auth roles (${WORKLOAD_ROLES[*]}) in namespace '${JOBS_NAMESPACE}' (audience='${OPENBAO_AUTH_AUDIENCE}', ttl=${OPENBAO_TOKEN_TTL}, max_ttl=${OPENBAO_TOKEN_MAX_TTL})."

echo ""
echo "OpenBao configuration complete (KV v2 at secret/, stdout audit, auth/kubernetes, policies, roles)."
echo "Note: For ongoing operations after initial bootstrap, replace root-token usage with a"
echo "dedicated admin policy/token and revoke the initial root token (see terraform/openbao/README.md)."

