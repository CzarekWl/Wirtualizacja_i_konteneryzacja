#!/usr/bin/env bash

set -euo pipefail

SERVICE=""
PASSWORD_STDIN=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --)
      shift
      ;;
    postgres|rabbitmq)
      if [[ -n "$SERVICE" ]]; then
        echo "Specify only one service: postgres or rabbitmq." >&2
        exit 1
      fi
      SERVICE="$1"
      shift
      ;;
    --password-stdin)
      PASSWORD_STDIN=true
      shift
      ;;
    -h|--help)
      echo "Usage: $0 <postgres|rabbitmq> [--password-stdin]"
      echo ""
      echo "Rotates the PostgreSQL or RabbitMQ password without printing secrets:"
      echo "  1. Generates a random 32-character URL-safe & Cuttlefish-safe password"
      echo "     (or reads one from stdin with --password-stdin)."
      echo "  2. Updates the password in the live backing service first"
      echo "     (ALTER ROLE in PostgreSQL or rabbitmqctl change_password in RabbitMQ)."
      echo "  3. Writes the new KV v2 version to OpenBao (secret/jobs/<service>)."
      echo "  4. Restarts deploy/api and deploy/worker so pods pick up the new password."
      echo "     (postgres-0 and rabbitmq-0 do not need a restart.)"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      echo "Usage: $0 <postgres|rabbitmq> [--password-stdin]" >&2
      exit 1
      ;;
  esac
done

if [[ -z "$SERVICE" ]]; then
  echo "Missing target service. Usage: $0 <postgres|rabbitmq> [--password-stdin]" >&2
  exit 1
fi

for tool in kubectl python3; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done

K8S_CONTEXT="${K8S_CONTEXT:-jobs}"
OPENBAO_NAMESPACE="${OPENBAO_NAMESPACE:-openbao}"
OPENBAO_POD="${OPENBAO_POD:-openbao-0}"
JOBS_NAMESPACE="${JOBS_NAMESPACE:-jobs}"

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

umask 077
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
chmod 700 "$TMP_DIR"

NEW_PW_FILE="${TMP_DIR}/new_password"
touch "$NEW_PW_FILE"
chmod 600 "$NEW_PW_FILE"

# 1. Generate or read+validate the new password without printing it.
if [[ "$PASSWORD_STDIN" == "true" ]]; then
  python3 - "$NEW_PW_FILE" <<'PY'
import sys
pw = sys.stdin.read().rstrip("\r\n")
if len(pw) < 12:
    sys.stderr.write("Password must be at least 12 characters long.\n")
    sys.exit(1)
if "#" in pw or pw != pw.strip() or any(ch in pw for ch in ("\r", "\n", "\t", " ")):
    sys.stderr.write("Password cannot contain '#', whitespace, or control characters.\n")
    sys.exit(1)
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    fh.write(pw)
PY
else
  python3 - "$NEW_PW_FILE" <<'PY'
import secrets, string, sys
alphabet = string.ascii_letters + string.digits + "_-"
pw = "".join(secrets.choice(alphabet) for _ in range(32))
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    fh.write(pw)
PY
fi

# 2. Read current username (and database for postgres) + current KV version.
SECRET_SUBPATH="jobs/${SERVICE}"
CURRENT_JSON_FILE="${TMP_DIR}/current.json"
touch "$CURRENT_JSON_FILE"
chmod 600 "$CURRENT_JSON_FILE"

bao_authed kv get -format=json -mount=secret "$SECRET_SUBPATH" > "$CURRENT_JSON_FILE"

read -r TARGET_USER TARGET_DB PREV_VERSION < <(
  python3 - "$CURRENT_JSON_FILE" "$SERVICE" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    doc = json.load(fh)
outer = doc.get("data") or {}
data = outer.get("data") or {}
meta = outer.get("metadata") or {}
service = sys.argv[2]
username = data.get("username") or ""
database = data.get("database") or "-"
version = meta.get("version")
if not username or version is None:
    sys.stderr.write(f"Current secret/{service} is missing required fields.\n")
    sys.exit(1)
if service == "postgres" and database == "-":
    sys.stderr.write("Current secret/jobs/postgres is missing 'database'.\n")
    sys.exit(1)
print(username, database, version)
PY
)

echo "Rotating secret/${SECRET_SUBPATH} for user '${TARGET_USER}' (current KV version: ${PREV_VERSION})..."

# 3. Update the backing service password FIRST (never echoing or passing password in argv).
if [[ "$SERVICE" == "postgres" ]]; then
  python3 - "$TARGET_USER" "$NEW_PW_FILE" <<'PY' | \
    kubectl --context "$K8S_CONTEXT" --namespace "$JOBS_NAMESPACE" \
      exec -i postgres-0 -- \
      sh -c 'psql -X -q -v ON_ERROR_STOP=1 -U "$(cat "$POSTGRES_USER_FILE")" -d "$(cat "$POSTGRES_DB_FILE")"'
import sys
role = sys.argv[1].replace('"', '""')
with open(sys.argv[2], "r", encoding="utf-8") as fh:
    pw = fh.read().replace("'", "''")
print(f'ALTER ROLE "{role}" WITH PASSWORD \'{pw}\';')
PY
  echo "Updated PostgreSQL password for role '${TARGET_USER}' on postgres-0."
else
  {
    cat "$NEW_PW_FILE"
    printf '\n'
  } | kubectl --context "$K8S_CONTEXT" --namespace "$JOBS_NAMESPACE" \
    exec -i rabbitmq-0 -- rabbitmqctl change_password "$TARGET_USER" >/dev/null
  echo "Updated RabbitMQ password for user '${TARGET_USER}' on rabbitmq-0."
fi

# 4. Write the new KV v2 version in OpenBao via stdin JSON.
NEW_VERSION="$(
  python3 - "$SERVICE" "$TARGET_USER" "$TARGET_DB" "$NEW_PW_FILE" <<'PY' | \
    bao_authed_stdin kv put -format=json -mount=secret "$SECRET_SUBPATH" - | \
    python3 -c '
import json, sys
doc = json.loads(sys.stdin.read())
ver = (doc.get("data") or {}).get("version")
if ver is None:
    sys.stderr.write("Unexpected bao kv put response: missing version\n")
    sys.exit(1)
print(ver)
'
import json, sys
service, username, database, pw_path = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
with open(pw_path, "r", encoding="utf-8") as fh:
    pw = fh.read()
if service == "postgres":
    payload = {"username": username, "password": pw, "database": database}
else:
    payload = {"username": username, "password": pw}
print(json.dumps(payload, separators=(",", ":")))
PY
)"

echo "Updated OpenBao secret/${SECRET_SUBPATH}: version ${PREV_VERSION} -> ${NEW_VERSION}."

# 5. Restart api and worker deployments (running connection pools do not hot-reload credentials).
# postgres-0 and rabbitmq-0 do NOT need a restart because their stored password was already
# updated live and injected files are only used on first initialization of an empty volume.
echo "Restarting deploy/api and deploy/worker in namespace '${JOBS_NAMESPACE}'..."
kubectl --context "$K8S_CONTEXT" --namespace "$JOBS_NAMESPACE" rollout restart deploy/api deploy/worker
kubectl --context "$K8S_CONTEXT" --namespace "$JOBS_NAMESPACE" rollout status deploy/api --timeout=180s
kubectl --context "$K8S_CONTEXT" --namespace "$JOBS_NAMESPACE" rollout status deploy/worker --timeout=180s

echo ""
echo "Rotation complete for secret/${SECRET_SUBPATH} (KV version ${NEW_VERSION})."
echo "Note: postgres-0 and rabbitmq-0 were not restarted (live credentials updated in place)."
echo "Note: Local .env (used only by Docker Compose) was not modified."
echo ""
echo "To roll back to version ${PREV_VERSION} if needed:"
echo "  1. Restore the previous password in ${SERVICE} using 'bao kv get -mount=secret -version=${PREV_VERSION} -field=password ${SECRET_SUBPATH}'."
echo "  2. Roll back KV v2: bao kv rollback -mount=secret -version=${PREV_VERSION} ${SECRET_SUBPATH}"
echo "  3. Restart workloads: kubectl --context ${K8S_CONTEXT} -n ${JOBS_NAMESPACE} rollout restart deploy/api deploy/worker"
