#!/usr/bin/env bash

set -euo pipefail

for tool in kubectl python3; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done

K8S_CONTEXT="${K8S_CONTEXT:-jobs}"
OPENBAO_NAMESPACE="${OPENBAO_NAMESPACE:-openbao}"
OPENBAO_POD="${OPENBAO_POD:-openbao-0}"

# Shamir 5 shares / threshold 3 (OpenBao default): balances local ergonomics
# (scripts/openbao-unseal.sh reads shares from ~/.openbao/jobs/init.json) with
# resilience against losing up to 2 shares.
KEY_SHARES="${OPENBAO_KEY_SHARES:-5}"
KEY_THRESHOLD="${OPENBAO_KEY_THRESHOLD:-3}"

OPENBAO_DIR="${OPENBAO_DIR:-${HOME}/.openbao/jobs}"
INIT_FILE="${INIT_FILE:-${OPENBAO_DIR}/init.json}"

umask 077
mkdir -p "$OPENBAO_DIR"
chmod 700 "$OPENBAO_DIR"

if [[ -f "$INIT_FILE" ]]; then
  echo "Refusing to run: ${INIT_FILE} already exists." >&2
  echo "Remove or back it up explicitly only if you are initializing a brand-new OpenBao instance." >&2
  exit 1
fi

kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
  wait --for=jsonpath='{.status.phase}'=Running "pod/${OPENBAO_POD}" --timeout=120s >/dev/null

# Wait briefly for OpenBao's HTTPS listener to answer init status.
# Exit codes for `bao operator init -status`: 0 = initialized, 2 = not initialized, 1 = error.
init_rc=1
for _ in $(seq 1 30); do
  set +e
  kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
    exec "$OPENBAO_POD" -- bao operator init -status >/dev/null 2>&1
  init_rc=$?
  set -e
  if [[ "$init_rc" -eq 0 || "$init_rc" -eq 2 ]]; then
    break
  fi
  sleep 2
done

if [[ "$init_rc" -eq 0 ]]; then
  echo "Refusing to run: OpenBao (${OPENBAO_NAMESPACE}/${OPENBAO_POD}) is already initialized." >&2
  exit 1
elif [[ "$init_rc" -ne 2 ]]; then
  echo "Unable to query OpenBao initialization status (exit code ${init_rc})." >&2
  exit 1
fi

TMP_FILE="$(mktemp "${OPENBAO_DIR}/.init.json.XXXXXX")"
INIT_INVOKED=false
INIT_SUCCEEDED=false

cleanup_tmp_file() {
  if [[ ! -e "$TMP_FILE" ]]; then
    return 0
  fi

  if [[ "$INIT_INVOKED" == "true" && -s "$TMP_FILE" ]]; then
    chmod 600 "$TMP_FILE"
    if [[ "$INIT_SUCCEEDED" == "true" ]]; then
      echo "WARNING: OpenBao init succeeded, but finalizing ${INIT_FILE} failed." >&2
    else
      echo "WARNING: OpenBao init command failed after emitting output; initialization may have succeeded." >&2
    fi
    echo "Preserved raw init output (mode 0600, never printed) at:" >&2
    echo "  ${TMP_FILE}" >&2
    echo "Inspect it safely and check 'bao operator init -status' before taking any action (do not re-run openbao:init blindly)." >&2
    return 0
  fi

  rm -f "$TMP_FILE"
}

trap cleanup_tmp_file EXIT
chmod 600 "$TMP_FILE"

INIT_INVOKED=true
kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
  exec "$OPENBAO_POD" -- \
  bao operator init \
    -key-shares="$KEY_SHARES" \
    -key-threshold="$KEY_THRESHOLD" \
    -format=json > "$TMP_FILE"
INIT_SUCCEEDED=true

# Sanity-check that the written file is valid JSON containing keys without printing them.
python3 - "$TMP_FILE" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
keys = data.get("unseal_keys_b64") or []
root_token = data.get("root_token") or ""
if not keys or not root_token:
    sys.stderr.write("Unexpected init output: missing unseal keys or root token.\n")
    sys.exit(1)
PY

mv -n "$TMP_FILE" "$INIT_FILE"
if [[ -e "$TMP_FILE" ]]; then
  echo "Refusing to overwrite existing ${INIT_FILE}." >&2
  exit 1
fi
chmod 600 "$INIT_FILE"

echo "OpenBao initialized (shares=${KEY_SHARES}, threshold=${KEY_THRESHOLD})."
echo "Unseal keys and initial root token stored in ${INIT_FILE} (mode 0600)."
echo ""

# Print only non-sensitive status (exit code 2 is expected while still sealed).
set +e
kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
  exec "$OPENBAO_POD" -- bao status
status_rc=$?
set -e
if [[ "$status_rc" -ne 0 && "$status_rc" -ne 2 ]]; then
  exit "$status_rc"
fi

