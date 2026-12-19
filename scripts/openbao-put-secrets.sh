#!/usr/bin/env bash

set -euo pipefail

FORCE=false
ENV_FILE="${ENV_FILE:-.env}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force)
      FORCE=true
      shift
      ;;
    --env-file)
      [[ $# -ge 2 ]] || { echo "Missing value for --env-file" >&2; exit 1; }
      ENV_FILE="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--force] [--env-file PATH]"
      echo "Uploads PostgreSQL and RabbitMQ credentials from .env into OpenBao KV v2"
      echo "(secret/jobs/postgres and secret/jobs/rabbitmq) via stdin JSON."
      echo "Skips writing if values are unchanged unless --force is specified."
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      echo "Usage: $0 [--force] [--env-file PATH]" >&2
      exit 1
      ;;
  esac
done

for tool in kubectl python3; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done

[[ -f "$ENV_FILE" ]] || { echo "Missing ${ENV_FILE} (copy .env.example and fill it in)" >&2; exit 1; }

K8S_CONTEXT="${K8S_CONTEXT:-jobs}"
OPENBAO_NAMESPACE="${OPENBAO_NAMESPACE:-openbao}"
OPENBAO_POD="${OPENBAO_POD:-openbao-0}"

OPENBAO_DIR="${OPENBAO_DIR:-${HOME}/.openbao/jobs}"
INIT_FILE="${INIT_FILE:-${OPENBAO_DIR}/init.json}"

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

bao_authed() {
  emit_bao_token | kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
    exec -i "$OPENBAO_POD" -- \
    sh -c 'IFS= read -r BAO_TOKEN && export BAO_TOKEN && exec bao "$@"' _ "$@"
}

bao_authed_stdin() {
  {
    emit_bao_token
    cat
  } | kubectl --context "$K8S_CONTEXT" --namespace "$OPENBAO_NAMESPACE" \
    exec -i "$OPENBAO_POD" -- \
    sh -c 'IFS= read -r BAO_TOKEN && export BAO_TOKEN && exec bao "$@"' _ "$@"
}

# Validate .env keys and RabbitMQ Cuttlefish constraints without ever printing secret values.
python3 - "$ENV_FILE" <<'PY'
import sys

def parse_env(path: str) -> dict[str, str]:
    values: dict[str, str] = {}
    with open(path, "r", encoding="utf-8") as fh:
        for raw_line in fh:
            line = raw_line.rstrip("\r\n")
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            if stripped.startswith("export "):
                line = line[line.index("export ") + len("export "):]
            if "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                val = val[1:-1]
            values[key] = val
    return values

env_vals = parse_env(sys.argv[1])
required = [
    "POSTGRES_USER",
    "POSTGRES_DB",
    "POSTGRES_PASSWORD",
    "RABBITMQ_USER",
    "RABBITMQ_PASSWORD",
]
for key in required:
    if not env_vals.get(key):
        sys.stderr.write(f"Missing or empty {key} in {sys.argv[1]}\n")
        sys.exit(1)

for key in ("RABBITMQ_USER", "RABBITMQ_PASSWORD"):
    val = env_vals[key]
    if "#" in val or val != val.strip():
        sys.stderr.write(
            f"Invalid {key}: cannot contain '#' or leading/trailing whitespace (rabbitmq.conf Cuttlefish syntax).\n"
        )
        sys.exit(1)
PY

emit_secret_json() {
  local kind="$1"
  python3 - "$ENV_FILE" "$kind" <<'PY'
import json, sys

def parse_env(path: str) -> dict[str, str]:
    values: dict[str, str] = {}
    with open(path, "r", encoding="utf-8") as fh:
        for raw_line in fh:
            line = raw_line.rstrip("\r\n")
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            if stripped.startswith("export "):
                line = line[line.index("export ") + len("export "):]
            if "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                val = val[1:-1]
            values[key] = val
    return values

env_vals = parse_env(sys.argv[1])
kind = sys.argv[2]
if kind == "postgres":
    payload = {
        "username": env_vals["POSTGRES_USER"],
        "password": env_vals["POSTGRES_PASSWORD"],
        "database": env_vals["POSTGRES_DB"],
    }
elif kind == "rabbitmq":
    payload = {
        "username": env_vals["RABBITMQ_USER"],
        "password": env_vals["RABBITMQ_PASSWORD"],
    }
else:
    sys.stderr.write(f"Unknown secret kind: {kind}\n")
    sys.exit(1)
print(json.dumps(payload, separators=(",", ":")))
PY
}

sync_secret() {
  local secret_subpath="$1"
  local kind="$2"

  if [[ "$FORCE" != "true" ]]; then
    set +e
    local compare_status
    compare_status="$(
      bao_authed kv get -format=json -mount=secret "$secret_subpath" 2>/dev/null | \
        python3 -c '
import json, sys

raw = sys.stdin.read().strip()
if not raw:
    print("missing")
    sys.exit(0)

try:
    doc = json.loads(raw)
except json.JSONDecodeError:
    print("missing")
    sys.exit(0)

outer = doc.get("data") or {}
current = outer.get("data")
metadata = outer.get("metadata") or {}
version = metadata.get("version")
if not isinstance(current, dict) or metadata.get("deletion_time") or metadata.get("destroyed"):
    print("changed")
    sys.exit(0)

def parse_env(path: str) -> dict[str, str]:
    values: dict[str, str] = {}
    with open(path, "r", encoding="utf-8") as fh:
        for raw_line in fh:
            line = raw_line.rstrip("\r\n")
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            if stripped.startswith("export "):
                line = line[line.index("export ") + len("export "):]
            if "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'\''", "\""):
                val = val[1:-1]
            values[key] = val
    return values

env_vals = parse_env(sys.argv[1])
kind = sys.argv[2]
if kind == "postgres":
    desired = {
        "username": env_vals["POSTGRES_USER"],
        "password": env_vals["POSTGRES_PASSWORD"],
        "database": env_vals["POSTGRES_DB"],
    }
else:
    desired = {
        "username": env_vals["RABBITMQ_USER"],
        "password": env_vals["RABBITMQ_PASSWORD"],
    }

if current == desired and version is not None:
    print(f"unchanged:{version}")
else:
    print("changed")
' "$ENV_FILE" "$kind"
    )"
    set -e

    if [[ "$compare_status" == unchanged:* ]]; then
      echo "secret/${secret_subpath}: unchanged (version ${compare_status#unchanged:}) — skipped"
      return 0
    fi
  fi

  local version
  version="$(
    emit_secret_json "$kind" | \
      bao_authed_stdin kv put -format=json -mount=secret "$secret_subpath" - | \
      python3 -c '
import json, sys
doc = json.loads(sys.stdin.read())
ver = (doc.get("data") or {}).get("version")
if ver is None:
    sys.stderr.write("Unexpected bao kv put response: missing version\n")
    sys.exit(1)
print(ver)
'
  )"

  echo "secret/${secret_subpath}: written (version ${version})"
}

sync_secret "jobs/postgres" "postgres"
sync_secret "jobs/rabbitmq" "rabbitmq"
