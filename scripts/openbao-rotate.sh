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

for tool in kubectl python3 flock; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done

K8S_CONTEXT="${K8S_CONTEXT:-jobs}"
OPENBAO_NAMESPACE="${OPENBAO_NAMESPACE:-openbao}"
OPENBAO_POD="${OPENBAO_POD:-openbao-0}"
JOBS_NAMESPACE="${JOBS_NAMESPACE:-jobs}"

OPENBAO_DIR="${OPENBAO_DIR:-${HOME}/.openbao/jobs}"
INIT_FILE="${INIT_FILE:-${OPENBAO_DIR}/init.json}"

umask 077
LOCK_DIR="${OPENBAO_DIR}/locks"
mkdir -p "$LOCK_DIR"
chmod 700 "$LOCK_DIR"
LOCK_FILE="${LOCK_DIR}/jobs-${SERVICE}.lock"
exec {LOCK_FD}>>"$LOCK_FILE"
chmod 600 "$LOCK_FILE"
if ! flock -n "$LOCK_FD"; then
  exec {LOCK_FD}>&-
  echo "Another OpenBao secret operation for '${SERVICE}' is already in progress (lock: ${LOCK_FILE})." >&2
  exit 1
fi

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

save_recovery_password() {
  local recovery_dir="${OPENBAO_DIR}/recovery"
  mkdir -p "$recovery_dir"
  chmod 700 "$recovery_dir"
  local timestamp recovery_tmp recovery_file
  timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
  recovery_tmp="$(mktemp "${recovery_dir}/.failed-rotate-${SERVICE}-${timestamp}.XXXXXX")"
  recovery_file="${recovery_dir}/failed-rotate-${SERVICE}-${timestamp}.pw"
  if [[ -e "$recovery_file" ]]; then
    recovery_file="${recovery_dir}/failed-rotate-${SERVICE}-${timestamp}-$$.pw"
  fi
  chmod 600 "$recovery_tmp"
  cat "$NEW_PW_FILE" > "$recovery_tmp"
  chmod 600 "$recovery_tmp"
  mv -n "$recovery_tmp" "$recovery_file"
  if [[ -e "$recovery_tmp" ]]; then
    recovery_file="${recovery_dir}/failed-rotate-${SERVICE}-${timestamp}-$$-${RANDOM}.pw"
    mv "$recovery_tmp" "$recovery_file"
  fi
  chmod 600 "$recovery_file"
  printf '%s\n' "$recovery_file"
}

# 1. Generate or read+validate the new password without printing it.
if [[ "$PASSWORD_STDIN" == "true" ]]; then
  python3 -c '
import sys
pw = sys.stdin.read().rstrip("\r\n")
if len(pw) < 12:
    sys.stderr.write("Password must be at least 12 characters long.\n")
    sys.exit(1)
if "#" in pw or pw != pw.strip() or any(ch in pw for ch in ("\r", "\n", "\t", " ")):
    sys.stderr.write("Password cannot contain \x27#\x27, whitespace, or control characters.\n")
    sys.exit(1)
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    fh.write(pw)
' "$NEW_PW_FILE"
else
  python3 - "$NEW_PW_FILE" <<'PY'
import secrets, string, sys
alphabet = string.ascii_letters + string.digits + "_-"
pw = "".join(secrets.choice(alphabet) for _ in range(32))
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    fh.write(pw)
PY
fi

# 2. Read current username (and database for postgres), previous password, + current KV version.
SECRET_SUBPATH="jobs/${SERVICE}"
CURRENT_JSON_FILE="${TMP_DIR}/current.json"
PREV_PW_FILE="${TMP_DIR}/prev_password"
touch "$CURRENT_JSON_FILE" "$PREV_PW_FILE"
chmod 600 "$CURRENT_JSON_FILE" "$PREV_PW_FILE"

bao_authed kv get -format=json -mount=secret "$SECRET_SUBPATH" > "$CURRENT_JSON_FILE"

PREV_VERSION="$(
  python3 - "$CURRENT_JSON_FILE" "$SERVICE" "$PREV_PW_FILE" <<'PY'
import json, sys

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    doc = json.load(fh)
if not isinstance(doc, dict):
    sys.stderr.write("Unexpected secret response structure.\n")
    sys.exit(1)
outer = doc.get("data")
if not isinstance(outer, dict):
    sys.stderr.write("Unexpected secret response: missing 'data' object.\n")
    sys.exit(1)
data = outer.get("data")
meta = outer.get("metadata")
if not isinstance(data, dict) or not isinstance(meta, dict):
    sys.stderr.write("Unexpected secret response: missing 'data.data' or 'data.metadata'.\n")
    sys.exit(1)

service = sys.argv[2]
prev_pw_path = sys.argv[3]
username = data.get("username")
password = data.get("password")
database = data.get("database")
version = meta.get("version")

if not isinstance(username, str) or not username or "\x00" in username:
    sys.stderr.write(f"Current secret/jobs/{service} is missing a valid 'username'.\n")
    sys.exit(1)
if not isinstance(password, str) or not password:
    sys.stderr.write(f"Current secret/jobs/{service} is missing a valid 'password'.\n")
    sys.exit(1)
if service == "postgres" and (not isinstance(database, str) or not database):
    sys.stderr.write("Current secret/jobs/postgres is missing a valid 'database'.\n")
    sys.exit(1)
if not isinstance(version, int) or isinstance(version, bool) or version < 1:
    sys.stderr.write(f"Current secret/jobs/{service} is missing a valid integer 'version'.\n")
    sys.exit(1)

with open(prev_pw_path, "w", encoding="utf-8") as out:
    out.write(password)
print(version)
PY
)"

if [[ ! "$PREV_VERSION" =~ ^[0-9]+$ ]]; then
  echo "Unexpected non-integer KV version for secret/${SECRET_SUBPATH}." >&2
  exit 1
fi

IFS= read -r -d '' TARGET_USER < <(
  python3 - "$CURRENT_JSON_FILE" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    doc = json.load(fh)
sys.stdout.buffer.write(doc["data"]["data"]["username"].encode("utf-8") + b"\x00")
PY
)

apply_service_password() {
  local service="$1"
  local pw_file="$2"

  if [[ "$service" == "postgres" ]]; then
    python3 - "$CURRENT_JSON_FILE" "$pw_file" <<'PY' | \
      kubectl --context "$K8S_CONTEXT" --namespace "$JOBS_NAMESPACE" \
        exec -i postgres-0 -- \
        sh -c 'psql -X -q -v ON_ERROR_STOP=1 -U "$(cat "$POSTGRES_USER_FILE")" -d "$(cat "$POSTGRES_DB_FILE")"'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    doc = json.load(fh)
role = doc["data"]["data"]["username"].replace('"', '""')
with open(sys.argv[2], "r", encoding="utf-8") as fh:
    pw = fh.read().replace("'", "''")
print('ALTER ROLE "' + role + '" WITH PASSWORD \'' + pw + "';")
PY
  else
    local target_user
    IFS= read -r -d '' target_user < <(
      python3 - "$CURRENT_JSON_FILE" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    doc = json.load(fh)
sys.stdout.buffer.write(doc["data"]["data"]["username"].encode("utf-8") + b"\x00")
PY
    )
    {
      cat "$pw_file"
      printf '\n'
    } | kubectl --context "$K8S_CONTEXT" --namespace "$JOBS_NAMESPACE" \
      exec -i rabbitmq-0 -- rabbitmqctl change_password "$target_user" >/dev/null
  fi
}

echo "Rotating secret/${SECRET_SUBPATH} for user '${TARGET_USER}' (current KV version: ${PREV_VERSION})..."

# 3. Update the backing service password FIRST (never echoing or passing password in argv).
svc_rc=0
set +e
apply_service_password "$SERVICE" "$NEW_PW_FILE"
svc_rc=$?
set -e

if [[ "$svc_rc" -ne 0 ]]; then
  recovery_file="$(save_recovery_password)"
  echo "ERROR: Updating ${SERVICE} password exited with status ${svc_rc}; outcome is uncertain." >&2
  echo "The password in ${SERVICE} may or may not have been changed." >&2
  echo "OpenBao secret/${SECRET_SUBPATH} was NOT modified and remains at KV version ${PREV_VERSION}." >&2
  echo "Workloads (deploy/api, deploy/worker) were NOT restarted." >&2
  echo "The generated password has been preserved (mode 0600, never printed) at:" >&2
  echo "  ${recovery_file}" >&2
  echo "Recovery steps:" >&2
  echo "  1. Test which password ${SERVICE} currently accepts (the recovery file or KV version ${PREV_VERSION})." >&2
  echo "  2. Reconcile ${SERVICE} and OpenBao:" >&2
  echo "     - If ${SERVICE} accepts the recovery password, re-run:" >&2
  echo "         bash scripts/openbao-rotate.sh ${SERVICE} --password-stdin < '${recovery_file}'" >&2
  echo "     - If ${SERVICE} still accepts the previous password, keep KV version ${PREV_VERSION}." >&2
  echo "  3. After verifying credentials match and workloads are healthy, delete:" >&2
  echo "       rm -f '${recovery_file}'" >&2
  exit 1
fi

if [[ "$SERVICE" == "postgres" ]]; then
  echo "Updated PostgreSQL password for role '${TARGET_USER}' on postgres-0."
else
  echo "Updated RabbitMQ password for user '${TARGET_USER}' on rabbitmq-0."
fi

# 4. Write the new KV v2 version in OpenBao via stdin JSON with CAS protection.
put_rc=0
NEW_VERSION=""
set +e
NEW_VERSION="$(
  python3 - "$CURRENT_JSON_FILE" "$NEW_PW_FILE" <<'PY' | \
    bao_authed_stdin kv put -format=json -mount=secret -cas="${PREV_VERSION}" "$SECRET_SUBPATH" - | \
    python3 -c '
import json, sys
raw = sys.stdin.read().strip()
if not raw:
    sys.stderr.write("Unexpected empty bao kv put response\n")
    sys.exit(1)
doc = json.loads(raw)
ver = (doc.get("data") or {}).get("version")
if not isinstance(ver, int) or isinstance(ver, bool):
    sys.stderr.write("Unexpected bao kv put response: missing version\n")
    sys.exit(1)
print(ver)
'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    doc = json.load(fh)
payload = dict(doc["data"]["data"])
with open(sys.argv[2], "r", encoding="utf-8") as fh:
    payload["password"] = fh.read()
print(json.dumps(payload, separators=(",", ":")))
PY
)"
put_rc=$?
set -e

if [[ "$put_rc" -ne 0 || -z "$NEW_VERSION" ]]; then
  echo "WARNING: bao kv put for secret/${SECRET_SUBPATH} did not return a confirmed version (exit ${put_rc})." >&2
  echo "Re-reading secret/${SECRET_SUBPATH} to verify KV state before deciding on rollback..." >&2

  REREAD_JSON_FILE="${TMP_DIR}/reread.json"
  : > "$REREAD_JSON_FILE"
  chmod 600 "$REREAD_JSON_FILE"

  reread_rc=0
  set +e
  bao_authed kv get -format=json -mount=secret "$SECRET_SUBPATH" > "$REREAD_JSON_FILE"
  reread_rc=$?
  set -e

  kv_state="unreachable"
  reread_ver=""
  if [[ "$reread_rc" -eq 0 && -s "$REREAD_JSON_FILE" ]]; then
    classification="$(
      python3 - "$SERVICE" "$CURRENT_JSON_FILE" "$NEW_PW_FILE" "$REREAD_JSON_FILE" <<'PY'
import json, sys

service, current_path, new_pw_path, reread_path = sys.argv[1:5]
with open(current_path, "r", encoding="utf-8") as fh:
    cur_doc = json.load(fh)
with open(new_pw_path, "r", encoding="utf-8") as fh:
    new_pw = fh.read()

try:
    with open(reread_path, "r", encoding="utf-8") as fh:
        reread_doc = json.load(fh)
except Exception:
    print("unreachable")
    sys.exit(0)

if not isinstance(reread_doc, dict):
    print("unreachable")
    sys.exit(0)
outer = reread_doc.get("data")
if not isinstance(outer, dict):
    print("unreachable")
    sys.exit(0)
reread_data = outer.get("data")
reread_meta = outer.get("metadata")
if not isinstance(reread_data, dict) or not isinstance(reread_meta, dict):
    print("unreachable")
    sys.exit(0)
reread_ver = reread_meta.get("version")
if not isinstance(reread_ver, int) or isinstance(reread_ver, bool):
    print("unreachable")
    sys.exit(0)

cur_data = cur_doc["data"]["data"]
cur_ver = cur_doc["data"]["metadata"]["version"]
reread_pw = reread_data.get("password")

same_identity = reread_data.get("username") == cur_data.get("username")
if service == "postgres":
    same_identity = same_identity and reread_data.get("database") == cur_data.get("database")

if reread_ver > cur_ver and reread_pw == new_pw and same_identity:
    print(f"committed {reread_ver}")
elif reread_ver == cur_ver and reread_pw == cur_data.get("password"):
    print(f"unchanged {reread_ver}")
elif reread_ver != cur_ver and reread_pw != new_pw:
    print(f"conflict {reread_ver}")
else:
    print(f"conflict {reread_ver}")
PY
    )"
    read -r kv_state reread_ver <<< "$classification"
  fi

  case "$kv_state" in
    committed)
      echo "Re-read confirmed OpenBao secret/${SECRET_SUBPATH} already committed version ${reread_ver} with the new password. Proceeding to rollout restart." >&2
      NEW_VERSION="$reread_ver"
      ;;
    unchanged)
      echo "Re-read confirmed OpenBao secret/${SECRET_SUBPATH} is unchanged at version ${PREV_VERSION}." >&2
      echo "Rolling back ${SERVICE} password to match KV version ${PREV_VERSION}..." >&2

      set +e
      apply_service_password "$SERVICE" "$PREV_PW_FILE"
      rollback_rc=$?
      set -e

      if [[ "$rollback_rc" -eq 0 ]]; then
        echo "Rollback succeeded: OpenBao was confirmed unchanged at version ${PREV_VERSION} and ${SERVICE} password was rolled back. Credentials remain consistent." >&2
        exit 1
      fi

      recovery_file="$(save_recovery_password)"
      echo "CRITICAL: Automatic rollback of ${SERVICE} password ALSO failed (exit ${rollback_rc})." >&2
      echo "The generated password has been preserved (mode 0600, never printed) at:" >&2
      echo "  ${recovery_file}" >&2
      echo "Recovery steps:" >&2
      echo "  1. Restore connectivity to OpenBao and ${SERVICE} pods." >&2
      echo "  2. Either re-apply the saved password so OpenBao and ${SERVICE} match:" >&2
      echo "       bash scripts/openbao-rotate.sh ${SERVICE} --password-stdin < '${recovery_file}'" >&2
      echo "     or restore the previous KV version ${PREV_VERSION} password in ${SERVICE}." >&2
      echo "  3. After verifying credentials match and workloads restart cleanly, delete:" >&2
      echo "       rm -f '${recovery_file}'" >&2
      exit 1
      ;;
    conflict)
      recovery_file="$(save_recovery_password)"
      echo "CRITICAL: Concurrent modification conflict detected on secret/${SECRET_SUBPATH} (expected version ${PREV_VERSION}, observed version ${reread_ver})." >&2
      echo "The ${SERVICE} password was NOT rolled back to avoid overwriting or diverging from concurrent changes." >&2
      echo "Workloads (deploy/api, deploy/worker) were NOT restarted." >&2
      echo "The generated password has been preserved (mode 0600, never printed) at:" >&2
      echo "  ${recovery_file}" >&2
      echo "Recovery steps:" >&2
      echo "  1. Inspect secret/${SECRET_SUBPATH} version ${reread_ver} and verify which password ${SERVICE} currently accepts." >&2
      echo "  2. Reconcile ${SERVICE} and OpenBao explicitly (either applying version ${reread_ver} or syncing the saved recovery password)." >&2
      echo "  3. After verifying credentials match and workloads restart cleanly, delete:" >&2
      echo "       rm -f '${recovery_file}'" >&2
      exit 1
      ;;
    *)
      recovery_file="$(save_recovery_password)"
      echo "CRITICAL: Could not verify OpenBao secret/${SECRET_SUBPATH} state after kv put failure (re-read exit ${reread_rc})." >&2
      echo "The ${SERVICE} password was left UNTOUCHED (not rolled back) because OpenBao may have committed the new password." >&2
      echo "Workloads (deploy/api, deploy/worker) were NOT restarted." >&2
      echo "The generated password has been preserved (mode 0600, never printed) at:" >&2
      echo "  ${recovery_file}" >&2
      echo "Recovery steps:" >&2
      echo "  1. Restore connectivity to OpenBao and inspect secret/${SECRET_SUBPATH} version metadata." >&2
      echo "  2. Compare whether OpenBao already holds the recovery password or still holds version ${PREV_VERSION} (do not print secret values)." >&2
      echo "  3. Reconcile ${SERVICE}, OpenBao, and restart deploy/api and deploy/worker accordingly, then delete:" >&2
      echo "       rm -f '${recovery_file}'" >&2
      exit 1
      ;;
  esac
fi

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
