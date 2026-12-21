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
      echo "Skips writing secrets that already have an active KV v2 version unless"
      echo "--force is specified (note: openbao:rotate does not update .env)."
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      echo "Usage: $0 [--force] [--env-file PATH]" >&2
      exit 1
      ;;
  esac
done

for tool in kubectl python3 flock; do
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

umask 077
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
chmod 700 "$TMP_DIR"

LOCK_DIR="${OPENBAO_DIR}/locks"
mkdir -p "$LOCK_DIR"
chmod 700 "$LOCK_DIR"

sync_secret() {
  local secret_subpath="$1"
  local kind="$2"
  local lock_file="${LOCK_DIR}/jobs-${kind}.lock"

  (
    local lock_fd
    exec {lock_fd}>>"$lock_file"
    chmod 600 "$lock_file"
    if ! flock -n "$lock_fd"; then
      echo "Another OpenBao secret operation for '${kind}' is already in progress (lock: ${lock_file})." >&2
      exit 1
    fi

    local cas_version=""
    if [[ "$FORCE" != "true" ]]; then
      local meta_out="${TMP_DIR}/meta-${kind}.out"
      local meta_err="${TMP_DIR}/meta-${kind}.err"
      : > "$meta_out"
      : > "$meta_err"
      chmod 600 "$meta_out" "$meta_err"

      local meta_rc=0
      set +e
      bao_authed kv metadata get -format=json -mount=secret "$secret_subpath" >"$meta_out" 2>"$meta_err"
      meta_rc=$?
      set -e

      if [[ "$meta_rc" -eq 0 ]]; then
        local meta_status
        meta_status="$(
          python3 - "$meta_out" "$secret_subpath" <<'PY'
import json, sys

path, subpath = sys.argv[1], sys.argv[2]
with open(path, "r", encoding="utf-8") as fh:
    raw = fh.read().strip()

if not raw:
    sys.stderr.write(f"ERROR: Empty metadata response for secret/{subpath}.\n")
    sys.exit(1)

try:
    doc = json.loads(raw)
except json.JSONDecodeError as exc:
    sys.stderr.write(f"ERROR: Invalid JSON in metadata response for secret/{subpath}: {exc.msg}.\n")
    sys.exit(1)

if not isinstance(doc, dict):
    sys.stderr.write(f"ERROR: Unexpected metadata response type for secret/{subpath}.\n")
    sys.exit(1)

data = doc.get("data")
if not isinstance(data, dict):
    sys.stderr.write(f"ERROR: Missing 'data' object in metadata response for secret/{subpath}.\n")
    sys.exit(1)

cur = data.get("current_version")
if not isinstance(cur, int) or isinstance(cur, bool) or cur < 0:
    sys.stderr.write(f"ERROR: Missing or invalid 'current_version' in metadata for secret/{subpath}.\n")
    sys.exit(1)

if cur == 0:
    print("write 0")
    sys.exit(0)

versions = data.get("versions")
if versions is not None and not isinstance(versions, dict):
    sys.stderr.write(f"ERROR: Invalid 'versions' object in metadata for secret/{subpath}.\n")
    sys.exit(1)

cur_meta = (versions or {}).get(str(cur)) or {}
if not isinstance(cur_meta, dict):
    sys.stderr.write(f"ERROR: Invalid metadata entry for secret/{subpath} version {cur}.\n")
    sys.exit(1)

if not cur_meta.get("deletion_time") and not cur_meta.get("destroyed"):
    print(f"skip {cur}")
else:
    print(f"write {cur}")
PY
        )" || exit 1

        local action ver
        read -r action ver <<< "$meta_status"
        if [[ "$action" == "skip" ]]; then
          echo "secret/${secret_subpath}: already exists (version ${ver}) — skipped (use --force to overwrite; note: openbao:rotate does not update .env)"
          exit 0
        fi
        cas_version="$ver"
      else
        local is_missing
        is_missing="$(
          python3 - "$meta_err" <<'PY'
import sys

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    err = fh.read()

err_lower = err.lower()
blocking_markers = (
    "permission denied",
    "code: 403",
    "code: 503",
    "sealed",
    "error making api request",
    "unable to connect",
)
if "no value found" in err_lower and not any(m in err_lower for m in blocking_markers):
    print("missing")
else:
    print("error")
PY
        )"

        if [[ "$is_missing" == "missing" ]]; then
          cas_version="0"
        else
          echo "ERROR: Failed to read metadata for secret/${secret_subpath} (exit ${meta_rc}); aborting without writing." >&2
          if [[ -s "$meta_err" ]]; then
            cat "$meta_err" >&2
          fi
          exit 1
        fi
      fi
    fi

    local -a put_args=(kv put -format=json -mount=secret)
    if [[ "$FORCE" != "true" ]]; then
      put_args+=(-cas="${cas_version}")
    fi
    put_args+=("$secret_subpath" -)

    local version
    version="$(
      emit_secret_json "$kind" | \
        bao_authed_stdin "${put_args[@]}" | \
        python3 -c '
import json, sys
doc = json.loads(sys.stdin.read())
ver = (doc.get("data") or {}).get("version")
if not isinstance(ver, int) or isinstance(ver, bool):
    sys.stderr.write("Unexpected bao kv put response: missing version\n")
    sys.exit(1)
print(ver)
'
    )"

    echo "secret/${secret_subpath}: written (version ${version})"
  )
}

sync_secret "jobs/postgres" "postgres"
sync_secret "jobs/rabbitmq" "rabbitmq"
