#!/usr/bin/env bash

set -euo pipefail

OUTPUT_FILE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o|--output)
      [[ $# -ge 2 ]] || { echo "Missing value for $1" >&2; exit 1; }
      OUTPUT_FILE="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--output PATH]"
      echo "Saves an OpenBao Raft snapshot to ~/.openbao/jobs/snapshots/ (mode 0600)."
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      echo "Usage: $0 [--output PATH]" >&2
      exit 1
      ;;
  esac
done

for tool in kubectl python3 sha256sum; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done

K8S_CONTEXT="${K8S_CONTEXT:-jobs}"
OPENBAO_NAMESPACE="${OPENBAO_NAMESPACE:-openbao}"
OPENBAO_POD="${OPENBAO_POD:-openbao-0}"

OPENBAO_DIR="${OPENBAO_DIR:-${HOME}/.openbao/jobs}"
INIT_FILE="${INIT_FILE:-${OPENBAO_DIR}/init.json}"
SNAPSHOT_DIR="${SNAPSHOT_DIR:-${OPENBAO_DIR}/snapshots}"

# Verify OpenBao is initialized and unsealed.
set +e
kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
  exec "$OPENBAO_POD" -- bao status -format=json >/dev/null 2>&1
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

umask 077
mkdir -p "$OPENBAO_DIR" "$SNAPSHOT_DIR"
chmod 700 "$OPENBAO_DIR" "$SNAPSHOT_DIR"

if [[ -z "$OUTPUT_FILE" ]]; then
  timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
  OUTPUT_FILE="${SNAPSHOT_DIR}/openbao-raft-${timestamp}.snap"
else
  mkdir -p "$(dirname "$OUTPUT_FILE")"
fi

TMP_FILE="$(mktemp "${SNAPSHOT_DIR}/.snapshot-XXXXXX.tmp")"
trap 'rm -f "$TMP_FILE"' EXIT
chmod 600 "$TMP_FILE"

emit_bao_token | kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
  exec -i "$OPENBAO_POD" -- \
  sh -c 'set -eu; umask 077; IFS= read -r BAO_TOKEN; export BAO_TOKEN; tmp="$(mktemp /tmp/openbao-raft.XXXXXX)"; trap '\''rm -f "$tmp"'\'' EXIT; bao operator raft snapshot save "$tmp" >/dev/null; cat "$tmp"' \
  > "$TMP_FILE"

if [[ ! -s "$TMP_FILE" ]]; then
  echo "Snapshot failed: output file is empty." >&2
  exit 1
fi

# Verify gzip magic bytes (Raft snapshots are gzipped tar archives).
python3 - "$TMP_FILE" <<'PY'
import gzip, sys
with gzip.open(sys.argv[1], "rb") as fh:
    head = fh.read(512)
if not head:
    sys.stderr.write("Snapshot verification failed: gzip archive is empty.\n")
    sys.exit(1)
PY

install -m 600 "$TMP_FILE" "$OUTPUT_FILE"
rm -f "$TMP_FILE"

size_bytes="$(wc -c < "$OUTPUT_FILE" | tr -d ' ')"
checksum="$(sha256sum "$OUTPUT_FILE" | awk '{print $1}')"

echo "Raft snapshot saved:"
echo "  Path:   ${OUTPUT_FILE}"
echo "  Mode:   0600"
echo "  Size:   ${size_bytes} bytes"
echo "  SHA256: ${checksum}"
echo ""
echo "Note: Restoring this snapshot requires the original Shamir unseal keys from when it was created."
echo "See docs/openbao/README.md for the snapshot restore procedure."
