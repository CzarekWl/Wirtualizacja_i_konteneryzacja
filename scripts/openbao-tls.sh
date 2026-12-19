#!/usr/bin/env bash

set -euo pipefail

FORCE=false
for arg in "$@"; do
  case "$arg" in
    --force)
      FORCE=true
      ;;
    -h|--help)
      echo "Usage: $0 [--force]"
      echo "Generates local CA and OpenBao server TLS certificates into ~/.openbao/jobs/tls/"
      echo "and loads them into Kubernetes (Secret in openbao namespace, CA ConfigMap in jobs)."
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      echo "Usage: $0 [--force]" >&2
      exit 1
      ;;
  esac
done

for tool in openssl kubectl; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done

K8S_CONTEXT="${K8S_CONTEXT:-jobs}"
OPENBAO_NAMESPACE="${OPENBAO_NAMESPACE:-openbao}"
JOBS_NAMESPACE="${JOBS_NAMESPACE:-jobs}"
TLS_SECRET_NAME="${TLS_SECRET_NAME:-openbao-server-tls}"
CA_CONFIGMAP_NAME="${CA_CONFIGMAP_NAME:-openbao-ca}"

OPENBAO_DIR="${OPENBAO_DIR:-${HOME}/.openbao/jobs}"
TLS_DIR="${OPENBAO_DIR}/tls"

CA_KEY="${TLS_DIR}/ca.key"
CA_CRT="${TLS_DIR}/ca.crt"
SERVER_KEY="${TLS_DIR}/server.key"
SERVER_CRT="${TLS_DIR}/server.crt"

umask 077
mkdir -p "$OPENBAO_DIR" "$TLS_DIR"
chmod 700 "$OPENBAO_DIR" "$TLS_DIR"

if [[ "$FORCE" == "true" ]] || [[ ! -f "$CA_KEY" || ! -f "$CA_CRT" || ! -f "$SERVER_KEY" || ! -f "$SERVER_CRT" ]]; then
  echo "Generating OpenBao CA and server TLS certificates in ${TLS_DIR}..."

  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT
  chmod 700 "$TMP_DIR"

  cat > "${TMP_DIR}/ca.cnf" <<'EOF'
[req]
distinguished_name = req_distinguished_name
x509_extensions = v3_ca
prompt = no

[req_distinguished_name]
CN = OpenBao Local CA (jobs)

[v3_ca]
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always,issuer
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
EOF

  cat > "${TMP_DIR}/server.cnf" <<EOF
[req]
distinguished_name = req_distinguished_name
req_extensions = v3_req
prompt = no

[req_distinguished_name]
CN = openbao.${OPENBAO_NAMESPACE}.svc

[v3_req]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth, clientAuth
subjectAltName = @alt_names

[alt_names]
DNS.1 = openbao
DNS.2 = openbao.${OPENBAO_NAMESPACE}
DNS.3 = openbao.${OPENBAO_NAMESPACE}.svc
DNS.4 = openbao.${OPENBAO_NAMESPACE}.svc.cluster.local
DNS.5 = openbao-active
DNS.6 = openbao-active.${OPENBAO_NAMESPACE}.svc
DNS.7 = openbao-active.${OPENBAO_NAMESPACE}.svc.cluster.local
DNS.8 = openbao-internal
DNS.9 = openbao-internal.${OPENBAO_NAMESPACE}.svc
DNS.10 = openbao-internal.${OPENBAO_NAMESPACE}.svc.cluster.local
DNS.11 = openbao-0.openbao-internal
DNS.12 = openbao-0.openbao-internal.${OPENBAO_NAMESPACE}.svc
DNS.13 = openbao-0.openbao-internal.${OPENBAO_NAMESPACE}.svc.cluster.local
DNS.14 = *.openbao-internal
DNS.15 = *.openbao-internal.${OPENBAO_NAMESPACE}.svc.cluster.local
DNS.16 = localhost
IP.1 = 127.0.0.1
EOF

  # Generate CA key and self-signed certificate (5 years).
  openssl genrsa -out "${TMP_DIR}/ca.key" 4096 2>/dev/null
  openssl req -x509 -new -nodes -key "${TMP_DIR}/ca.key" -sha256 -days 1825 \
    -config "${TMP_DIR}/ca.cnf" -out "${TMP_DIR}/ca.crt"

  # Generate server key, CSR, and CA-signed server certificate (1 year).
  openssl genrsa -out "${TMP_DIR}/server.key" 2048 2>/dev/null
  openssl req -new -key "${TMP_DIR}/server.key" \
    -config "${TMP_DIR}/server.cnf" -out "${TMP_DIR}/server.csr"
  openssl x509 -req -in "${TMP_DIR}/server.csr" \
    -CA "${TMP_DIR}/ca.crt" -CAkey "${TMP_DIR}/ca.key" -CAcreateserial \
    -out "${TMP_DIR}/server.crt" -days 365 -sha256 \
    -extfile "${TMP_DIR}/server.cnf" -extensions v3_req 2>/dev/null

  openssl verify -CAfile "${TMP_DIR}/ca.crt" "${TMP_DIR}/server.crt" >/dev/null

  install -m 600 "${TMP_DIR}/ca.key" "$CA_KEY"
  install -m 600 "${TMP_DIR}/ca.crt" "$CA_CRT"
  install -m 600 "${TMP_DIR}/server.key" "$SERVER_KEY"
  install -m 600 "${TMP_DIR}/server.crt" "$SERVER_CRT"

  echo "TLS certificates generated and verified."
else
  echo "Existing TLS certificates found in ${TLS_DIR}; reusing them (pass --force to regenerate)."
  chmod 600 "$CA_KEY" "$CA_CRT" "$SERVER_KEY" "$SERVER_CRT"
  openssl verify -CAfile "$CA_CRT" "$SERVER_CRT" >/dev/null
fi

if ! kubectl --context "$K8S_CONTEXT" get namespace "$OPENBAO_NAMESPACE" >/dev/null 2>&1; then
  echo "Namespace '${OPENBAO_NAMESPACE}' does not exist in context '${K8S_CONTEXT}'." >&2
  echo "Create it first with:" >&2
  echo "  terraform -chdir=terraform/openbao apply -target=kubernetes_namespace_v1.openbao -var=\"kube_context=${K8S_CONTEXT}\"" >&2
  exit 1
fi

kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
  create secret generic "$TLS_SECRET_NAME" \
  --from-file="tls.crt=${SERVER_CRT}" \
  --from-file="tls.key=${SERVER_KEY}" \
  --from-file="ca.crt=${CA_CRT}" \
  --dry-run=client -o yaml | \
  kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" apply -f -

echo "Synced Secret '${TLS_SECRET_NAME}' in namespace '${OPENBAO_NAMESPACE}'."

if kubectl --context "$K8S_CONTEXT" get namespace "$JOBS_NAMESPACE" >/dev/null 2>&1; then
  kubectl --context "$K8S_CONTEXT" --namespace "$JOBS_NAMESPACE" \
    create configmap "$CA_CONFIGMAP_NAME" \
    --from-file="ca.crt=${CA_CRT}" \
    --dry-run=client -o yaml | \
    kubectl --context "$K8S_CONTEXT" --namespace "$JOBS_NAMESPACE" apply -f -
  echo "Synced public CA ConfigMap '${CA_CONFIGMAP_NAME}' in namespace '${JOBS_NAMESPACE}'."
else
  echo "Namespace '${JOBS_NAMESPACE}' does not exist yet; skipping ConfigMap '${CA_CONFIGMAP_NAME}'."
  echo "Re-run this script after creating namespace '${JOBS_NAMESPACE}' to publish the CA certificate."
fi
