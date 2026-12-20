#!/usr/bin/env bash

set -euo pipefail

K8S_CONTEXT="${K8S_CONTEXT:-jobs}"
K8S_NAMESPACE="${K8S_NAMESPACE:-jobs}"
MONITORING_ENABLED="${MONITORING_ENABLED:-true}"
MINIKUBE_DRIVER="${MINIKUBE_DRIVER:-$(minikube config get driver 2>/dev/null || echo docker)}"

OPENBAO_NAMESPACE="${OPENBAO_NAMESPACE:-openbao}"
OPENBAO_RELEASE="${OPENBAO_RELEASE:-openbao}"
OPENBAO_POD="${OPENBAO_POD:-openbao-0}"
CA_CONFIGMAP_NAME="${CA_CONFIGMAP_NAME:-openbao-ca}"

OPENBAO_DIR="${OPENBAO_DIR:-${HOME}/.openbao/jobs}"
INIT_FILE="${INIT_FILE:-${OPENBAO_DIR}/init.json}"
TLS_DIR="${TLS_DIR:-${OPENBAO_DIR}/tls}"

for tool in minikube kubectl terraform helm python3; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done
case "$MINIKUBE_DRIVER" in
  docker|podman)
    command -v "$MINIKUBE_DRIVER" >/dev/null || { echo "Missing required tool: $MINIKUBE_DRIVER" >&2; exit 1; }
    "$MINIKUBE_DRIVER" info >/dev/null 2>&1 || { echo "${MINIKUBE_DRIVER} daemon is not running" >&2; exit 1; }
    ;;
esac

print_openbao_bootstrap_steps() {
  cat >&2 <<EOF

Run the OpenBao setup workflow first:
  terraform -chdir=terraform/openbao init
  terraform -chdir=terraform/openbao apply -target=kubernetes_namespace_v1.openbao -var="kube_context=${K8S_CONTEXT}"
  pnpm openbao:tls
  terraform -chdir=terraform/openbao apply -var="kube_context=${K8S_CONTEXT}"
  pnpm openbao:init
  pnpm openbao:unseal
  pnpm openbao:configure
  pnpm openbao:secrets
EOF
}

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

bao_authed() {
  emit_bao_token | kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
    exec -i "$OPENBAO_POD" -- \
    sh -c 'IFS= read -r BAO_TOKEN && export BAO_TOKEN && exec bao "$@"' _ "$@"
}

minikube start -p "$K8S_CONTEXT" --driver="$MINIKUBE_DRIVER" \
  --cpus="${MINIKUBE_CPUS:-2}" --memory="${MINIKUBE_MEMORY:-6144}"

kubectl --context "$K8S_CONTEXT" wait --for=condition=Ready node --all --timeout=200s

# 1. Verify the OpenBao release exists in the cluster.
if ! helm --kube-context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" status "$OPENBAO_RELEASE" >/dev/null 2>&1; then
  echo "OpenBao Helm release '${OPENBAO_RELEASE}' was not found in namespace '${OPENBAO_NAMESPACE}'." >&2
  print_openbao_bootstrap_steps
  exit 1
fi

# 2. Verify OpenBao is initialized and unsealed.
set +e
status_json="$(kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
  exec "$OPENBAO_POD" -- bao status -format=json 2>/dev/null)"
status_rc=$?
set -e

if [[ "$status_rc" -ne 0 && "$status_rc" -ne 2 ]]; then
  echo "Unable to query OpenBao status from pod '${OPENBAO_NAMESPACE}/${OPENBAO_POD}' (exit ${status_rc})." >&2
  echo "Check pod status with: kubectl --context ${K8S_CONTEXT} -n ${OPENBAO_NAMESPACE} get pods" >&2
  exit 1
fi

read -r initialized sealed < <(
  python3 -c 'import json, sys; d = json.loads(sys.stdin.read()); print(str(d.get("initialized", False)).lower(), str(d.get("sealed", True)).lower())' <<< "$status_json"
)

if [[ "$initialized" != "true" ]]; then
  echo "OpenBao is installed but not initialized." >&2
  echo "Run:" >&2
  echo "  pnpm openbao:init" >&2
  echo "  pnpm openbao:unseal" >&2
  echo "  pnpm openbao:configure" >&2
  echo "  pnpm openbao:secrets" >&2
  exit 1
fi

if [[ "$sealed" != "false" ]]; then
  echo "OpenBao is sealed. Workload pods cannot start until OpenBao is unsealed." >&2
  echo "Run:" >&2
  echo "  pnpm openbao:unseal" >&2
  echo "Then re-run 'pnpm k8s:up'." >&2
  exit 1
fi

# 3. Verify secret/jobs/postgres and secret/jobs/rabbitmq exist without reading values.
if [[ -z "${BAO_TOKEN:-}" && ! -f "$INIT_FILE" ]]; then
  echo "Cannot verify OpenBao secrets: neither BAO_TOKEN nor ${INIT_FILE} is available." >&2
  echo "Export a BAO_TOKEN with read access to secret/metadata/jobs/* (or ensure ${INIT_FILE} exists) and re-run." >&2
  exit 1
fi

missing_secrets=()
for secret_subpath in jobs/postgres jobs/rabbitmq; do
  set +e
  meta_json="$(bao_authed kv metadata get -format=json -mount=secret "$secret_subpath" 2>/dev/null)"
  meta_rc=$?
  set -e

  if [[ "$meta_rc" -ne 0 ]]; then
    missing_secrets+=("secret/${secret_subpath}")
    continue
  fi

  active_version="$(
    python3 -c '
import json, sys
doc = json.loads(sys.stdin.read())
data = doc.get("data") or {}
cur = data.get("current_version") or 0
versions = data.get("versions") or {}
cur_meta = versions.get(str(cur)) or {}
if cur > 0 and not cur_meta.get("deletion_time") and not cur_meta.get("destroyed"):
    print(cur)
else:
    print(0)
' <<< "$meta_json"
  )"

  if [[ "$active_version" -le 0 ]]; then
    missing_secrets+=("secret/${secret_subpath}")
  fi
done

if [[ "${#missing_secrets[@]}" -gt 0 ]]; then
  echo "Required OpenBao secret(s) are missing or deleted: ${missing_secrets[*]}" >&2
  echo "Run:" >&2
  echo "  pnpm openbao:configure" >&2
  echo "  pnpm openbao:secrets" >&2
  echo "Then re-run 'pnpm k8s:up'." >&2
  exit 1
fi

echo "OpenBao preflight passed (initialized, unsealed, secret/jobs/postgres and secret/jobs/rabbitmq present)."

# Build directly inside Minikube so `:local` tags always update in place across drivers.
minikube -p "$K8S_CONTEXT" image build -f apps/api/Dockerfile -t jobs-api:local .
minikube -p "$K8S_CONTEXT" image build -f apps/worker/Dockerfile -t jobs-worker:local .

tf_vars=(
  -var="kube_context=${K8S_CONTEXT}"
  -var="namespace=${K8S_NAMESPACE}"
  -var="monitoring_enabled=${MONITORING_ENABLED}"
)

terraform -chdir=terraform init -input=false
# Ensure the namespace and OpenBao CA ConfigMap exist before installing the Helm release.
terraform -chdir=terraform apply -input=false -auto-approve -target=kubernetes_namespace_v1.jobs "${tf_vars[@]}"

if ! kubectl --context "$K8S_CONTEXT" --namespace "$K8S_NAMESPACE" get configmap "$CA_CONFIGMAP_NAME" >/dev/null 2>&1; then
  if [[ -f "${TLS_DIR}/ca.crt" ]]; then
    K8S_CONTEXT="$K8S_CONTEXT" JOBS_NAMESPACE="$K8S_NAMESPACE" bash scripts/openbao-tls.sh
  else
    echo "Missing public CA ConfigMap '${CA_CONFIGMAP_NAME}' in namespace '${K8S_NAMESPACE}' and '${TLS_DIR}/ca.crt' was not found." >&2
    echo "Run 'pnpm openbao:tls' first, then re-run 'pnpm k8s:up'." >&2
    exit 1
  fi
fi

terraform -chdir=terraform apply -input=false -auto-approve "${tf_vars[@]}"

# Roll API and worker so pods pick up freshly rebuilt `:local` images.
kubectl --context "$K8S_CONTEXT" -n "$K8S_NAMESPACE" rollout restart deploy/api deploy/worker
kubectl --context "$K8S_CONTEXT" -n "$K8S_NAMESPACE" rollout status deploy/api --timeout=120s
kubectl --context "$K8S_CONTEXT" -n "$K8S_NAMESPACE" rollout status deploy/worker --timeout=120s

# Remove legacy jobs-secrets Kubernetes Secret only after OpenBao-backed rollouts succeed.
if kubectl --context "$K8S_CONTEXT" -n "$K8S_NAMESPACE" get secret jobs-secrets >/dev/null 2>&1; then
  kubectl --context "$K8S_CONTEXT" -n "$K8S_NAMESPACE" delete secret jobs-secrets >/dev/null
  echo "Migration notice: removed obsolete Kubernetes Secret 'jobs-secrets' from namespace '${K8S_NAMESPACE}' after verifying OpenBao-backed workloads."
fi

echo ""
echo "Stack is ready in namespace '${K8S_NAMESPACE}' (context '${K8S_CONTEXT}')."
echo "  API:        kubectl --context ${K8S_CONTEXT} -n ${K8S_NAMESPACE} port-forward svc/api 8080:3000"
echo "  RabbitMQ:   kubectl --context ${K8S_CONTEXT} -n ${K8S_NAMESPACE} port-forward svc/rabbitmq 15672:15672"
if [[ "$MONITORING_ENABLED" == "true" ]]; then
  echo "  Prometheus: kubectl --context ${K8S_CONTEXT} -n monitoring port-forward svc/kube-prometheus-stack-prometheus 9090:9090"
fi
