#!/usr/bin/env bash

set -euo pipefail

for tool in kubectl python3; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done

K8S_CONTEXT="${K8S_CONTEXT:-jobs}"
OPENBAO_NAMESPACE="${OPENBAO_NAMESPACE:-openbao}"
OPENBAO_POD="${OPENBAO_POD:-openbao-0}"

OPENBAO_DIR="${OPENBAO_DIR:-${HOME}/.openbao/jobs}"
INIT_FILE="${INIT_FILE:-${OPENBAO_DIR}/init.json}"

kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
  wait --for=jsonpath='{.status.phase}'=Running "pod/${OPENBAO_POD}" --timeout=120s >/dev/null

# Wait briefly for OpenBao's listener to respond to status checks.
status_json=""
status_rc=1
for _ in $(seq 1 30); do
  set +e
  status_json="$(kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
    exec "$OPENBAO_POD" -- bao status -format=json 2>/dev/null)"
  status_rc=$?
  set -e
  if [[ "$status_rc" -eq 0 || "$status_rc" -eq 2 ]]; then
    break
  fi
  sleep 2
done

if [[ "$status_rc" -ne 0 && "$status_rc" -ne 2 ]]; then
  echo "Unable to query OpenBao status (exit code ${status_rc})." >&2
  exit 1
fi

read -r initialized sealed threshold < <(
  python3 -c 'import json, sys; d = json.loads(sys.stdin.read()); print(str(d.get("initialized", False)).lower(), str(d.get("sealed", True)).lower(), d.get("t", 0))' <<< "$status_json"
)

if [[ "$initialized" != "true" ]]; then
  echo "OpenBao is not initialized yet. Run 'pnpm openbao:init' first." >&2
  exit 1
fi

if [[ "$sealed" == "false" ]]; then
  echo "OpenBao is already unsealed."
  kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
    exec "$OPENBAO_POD" -- bao status
  exit 0
fi

submit_unseal_key() {
  # Reads a single unseal key from stdin, wraps it as JSON, and pipes it to
  # `bao write sys/unseal -` via stdin so the key never appears in process argv.
  python3 -c 'import json, sys; k = sys.stdin.read().rstrip("\r\n"); print(json.dumps({"key": k}))' | \
    kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
      exec -i "$OPENBAO_POD" -- bao write -format=json sys/unseal -
}

if [[ -f "$INIT_FILE" ]]; then
  echo "Unsealing OpenBao using shares from ${INIT_FILE}..."
  key_count="$(python3 - "$INIT_FILE" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
keys = data.get("unseal_keys_b64") or []
print(len(keys))
PY
)"
  if [[ "$key_count" -lt "$threshold" ]]; then
    echo "Error: ${INIT_FILE} contains ${key_count} key(s), fewer than threshold ${threshold}." >&2
    exit 1
  fi

  for idx in $(seq 0 $((key_count - 1))); do
    resp="$(
      python3 - "$INIT_FILE" "$idx" <<'PY' | submit_unseal_key
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
print(data["unseal_keys_b64"][int(sys.argv[2])])
PY
    )"
    sealed="$(python3 -c 'import json, sys; r = json.loads(sys.stdin.read()); d = r.get("data") if isinstance(r.get("data"), dict) else r; print(str(d.get("sealed", True)).lower())' <<< "$resp")"
    if [[ "$sealed" == "false" ]]; then
      break
    fi
  done
else
  echo "${INIT_FILE} not found. Enter Shamir unseal shares interactively (threshold: ${threshold})."
  if [[ ! -t 0 ]]; then
    echo "Error: interactive TTY required when ${INIT_FILE} is absent." >&2
    exit 1
  fi

  attempt=1
  while [[ "$sealed" == "true" ]]; do
    IFS= read -r -s -p "Unseal key ${attempt}/${threshold}: " share
    echo ""
    if [[ -z "$share" ]]; then
      echo "Empty share ignored." >&2
      continue
    fi
    resp="$(printf '%s\n' "$share" | submit_unseal_key)"
    unset share
    read -r sealed progress < <(
      python3 -c 'import json, sys; r = json.loads(sys.stdin.read()); d = r.get("data") if isinstance(r.get("data"), dict) else r; print(str(d.get("sealed", True)).lower(), d.get("progress", 0))' <<< "$resp"
    )
    if [[ "$sealed" == "true" ]]; then
      echo "Unseal progress: ${progress}/${threshold}"
    fi
    attempt=$((attempt + 1))
  done
fi

if [[ "$sealed" != "false" ]]; then
  echo "Failed to unseal OpenBao." >&2
  exit 1
fi

kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
  wait --for=condition=Ready "pod/${OPENBAO_POD}" --timeout=60s >/dev/null

kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
  exec "$OPENBAO_POD" -- bao status

