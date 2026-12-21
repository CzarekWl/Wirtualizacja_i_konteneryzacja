# OpenBao Secret Management (Kubernetes)

This document is the main reference for running, operating, rotating, backing up, and
troubleshooting OpenBao for the Jobs Kubernetes stack on Minikube.

> [!IMPORTANT]
> **Single-node development only — not High Availability.** OpenBao runs in Minikube as a
> single-node Integrated Storage (Raft) StatefulSet (`replicas = 1`) with a Shamir seal. This
> provides persistent Raft storage and native Raft snapshots (`bao operator raft snapshot`), **not**
> HA failover. Every OpenBao pod restart or `minikube stop`/`start` requires manual unsealing.

## Environments

| Aspect            | Local Development (`docker compose`)                 | Local Kubernetes (Minikube)                                                        | Production Considerations                                                    |
| ----------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Credential source | `.env` file (git-ignored)                            | OpenBao KV v2 (`secret/jobs/postgres`, `secret/jobs/rabbitmq`)                     | Dedicated multi-node OpenBao cluster (3 or 5 Raft nodes)                     |
| Delivery to pods  | Environment variables (`DATABASE_URL`, `POSTGRES_*`) | Init-only OpenBao Agent Injector (`vault-agent-init` -> `/vault/secrets/*` in RAM) | Init-only or Agent sidecar + dynamic credentials (`database` secrets engine) |
| K8s Secrets       | N/A                                                  | Zero app-credential Secrets; only infra TLS (`openbao-server-tls` + webhook TLS)   | Same; TLS managed by cert-manager / enterprise PKI                           |
| Seal / unseal     | N/A                                                  | Shamir (5 shares / threshold 3), manual unseal (`~/.openbao/jobs/init.json`)       | External KMS/HSM auto-unseal (AWS KMS, GCP KMS, Azure Key Vault, PKCS#11)    |
| Lifecycle         | `docker compose up -d`                               | Independent Terraform stack `terraform/openbao/` (never managed by `terraform/`)   | Dedicated platform team / GitOps / off-cluster encrypted Raft backups        |

## Pinned Versions

| Component              | Pinned Version                        |
| ---------------------- | ------------------------------------- |
| OpenBao Helm chart     | `openbao/openbao` `0.30.9`            |
| OpenBao server & agent | `quay.io/openbao/openbao:2.7.4`       |
| Agent Injector         | `docker.io/hashicorp/vault-k8s:1.7.6` |
| PostgreSQL             | `postgres:16-alpine`                  |
| RabbitMQ               | `rabbitmq:3.13-management-alpine`     |

## Full End-to-End Workflow

All commands run from the repository root. No local `bao` binary is required; scripts invoke `bao`
inside `openbao/openbao-0` over TLS with `BAO_CACERT=/openbao/tls/ca.crt`.

### 1. Start Minikube

```sh
minikube start -p jobs --driver=docker --cpus=2 --memory=6144
```

### 2. Create the `openbao` namespace and TLS material

```sh
terraform -chdir=terraform/openbao init
terraform -chdir=terraform/openbao apply \
  -target=kubernetes_namespace_v1.openbao \
  -var="kube_context=jobs"
pnpm openbao:tls
```

Expected non-sensitive output:

```text
Generating OpenBao CA and server TLS certificates in /home/<user>/.openbao/jobs/tls...
TLS certificates generated and verified.
secret/openbao-server-tls configured
Synced Secret 'openbao-server-tls' in namespace 'openbao'.
```

### 3. Install OpenBao via Terraform

```sh
terraform -chdir=terraform/openbao apply -var="kube_context=jobs"
```

`helm_release.openbao` sets `wait = false` because `openbao-0` remains `NotReady` until initialized
and unsealed.

### 4. Initialize OpenBao (one-time)

```sh
pnpm openbao:init
```

Writes Shamir unseal shares (5 shares, threshold 3) and the initial root token to
`~/.openbao/jobs/init.json` (mode `0600`) without printing secret values. Expected output:

```text
OpenBao initialized (shares=5, threshold=3).
Unseal keys and initial root token stored in /home/<user>/.openbao/jobs/init.json (mode 0600).
```

### 5. Unseal OpenBao

```sh
pnpm openbao:unseal
```

Expected output:

```text
Unsealing OpenBao using shares from /home/<user>/.openbao/jobs/init.json...
Key                     Value
---                     -----
Seal Type               shamir
Initialized             true
Sealed                  false
Total Shares            5
Threshold               3
Version                 2.7.4
Storage Type            raft
HA Enabled              true
HA Mode                 active
```

### 6. Configure KV v2, Audit Verification, Kubernetes Auth, Policies, and Roles

```sh
pnpm openbao:configure
```

Expected output:

```text
Enabling KV v2 secrets engine at secret/...
Stdout file audit device is active at 'to-stdout/' (HMAC hashing enabled).
Enabling Kubernetes auth method at auth/kubernetes/...
Configured auth/kubernetes/config using in-cluster Kubernetes API host and local projected SA token.
Applied read-only ACL policies: jobs-api jobs-worker jobs-postgres jobs-rabbitmq.
Configured Kubernetes auth roles (jobs-api jobs-worker jobs-postgres jobs-rabbitmq) in namespace 'jobs' (audience='openbao', ttl=5m, max_ttl=15m).
```

### 7. Upload Application Credentials from `.env`

Ensure `.env` exists (`cp .env.example .env` and set URL-safe and Cuttlefish-safe passwords without
`#` or leading/trailing whitespace), then upload them into KV v2 via stdin JSON:

```sh
pnpm openbao:secrets
```

Expected output (values are never printed):

```text
secret/jobs/postgres: written (version 1)
secret/jobs/rabbitmq: written (version 1)
```

Re-running `pnpm openbao:secrets` skips secrets that already have an active KV v2 version (checked
via metadata only, without reading values) unless `--force` is passed. This prevents stale `.env`
values from overwriting passwords that were rotated via `pnpm openbao:rotate` (which does not
modify `.env`). Metadata inspection fails closed: permission, transport, server, or JSON parse
errors abort without writing instead of treating the secret as missing. Writes without `--force`
are guarded by a per-service `flock` lock (`~/.openbao/jobs/locks/`) and KV v2 `-cas` (`-cas=0`
for missing secrets, `-cas=<current_version>` for deleted/destroyed secrets).

### 8. Deploy the Jobs Stack

```sh
pnpm k8s:up
```

`scripts/minikube-up.sh` is non-interactive: it checks that the `openbao` Helm release exists, is
initialized and unsealed, and that `secret/jobs/postgres` and `secret/jobs/rabbitmq` exist (via
metadata only, without reading values). It syncs the public CA ConfigMap `openbao-ca` into `jobs`
if needed, builds `:local` images, applies `terraform/`, and restarts `deploy/api` and
`deploy/worker`. After both rollouts complete cleanly, it deletes any leftover legacy
`secret/jobs-secrets` Kubernetes Secret from namespace `jobs` and prints a migration notice.

If you are migrating an existing cluster to OpenBao without running `pnpm k8s:up`, remove the
obsolete Secret manually after verifying all pods are `1/1 Running` with `vault-agent-init`:

```sh
kubectl --context jobs -n jobs delete secret jobs-secrets
```

### 9. Verify Secret Injection

```sh
kubectl --context jobs -n jobs get pods,sa,secrets,configmaps
kubectl --context jobs -n jobs get pods \
  -o jsonpath='{range .items[*]}{.metadata.name}{" sa="}{.spec.serviceAccountName}{" init="}{.spec.initContainers[*].name}{" containers="}{.spec.containers[*].name}{"\n"}{end}'
```

Expected:

- All pods are `1/1 Running` with `init=vault-agent-init` and a single application container (no
  long-running `vault-agent` sidecar).
- Dedicated ServiceAccounts: `jobs-api`, `jobs-worker`, `jobs-postgres`, `jobs-rabbitmq`.
- No application-credential Kubernetes Secrets exist in namespace `jobs` (only Helm's release
  metadata Secret `sh.helm.release.v1.jobs.v*`, which contains no credentials).
- Rendered files in each pod's in-memory `/vault/secrets/` volume:
  - `api` / `worker`: `/vault/secrets/jobs.json` (`0400`, `65532:65532`, non-sensitive env
    `JOBS_SECRETS_FILE=/vault/secrets/jobs.json`)
  - `postgres-0`: `/vault/secrets/postgres-{user,password,db}` (`0400`, `70:70`, env
    `POSTGRES_{USER,PASSWORD,DB}_FILE`)
  - `rabbitmq-0`: `/vault/secrets/rabbitmq.conf` (`0400`, `100:101`, env
    `RABBITMQ_CONFIG_FILE=/vault/secrets/rabbitmq.conf`)

### 10. Rotate Credentials

Running connection pools in `api` and `worker` do **not** hot-reload credentials; a rolling restart
is required after updating a password. `postgres-0` and `rabbitmq-0` do **not** need a restart
because their stored passwords are updated live in their persistent storage (their injected files
are only read during first-time initialization of an empty PVC).

Rotate RabbitMQ or PostgreSQL end-to-end with one command:

```sh
pnpm openbao:rotate -- rabbitmq
# or:
pnpm openbao:rotate -- postgres
```

What `scripts/openbao-rotate.sh` performs (without printing passwords or passing them as CLI args):

1. Acquires a non-blocking per-service exclusive lock (`~/.openbao/jobs/locks/jobs-<service>.lock`
   via `flock`, dir `0700`, file `0600`). In multi-operator production environments, serialize
   rotations via CI/CD or a cluster job because `flock` coordinates only local invocations sharing
   the same lock directory.
2. Generates a new 32-character URL-safe and Cuttlefish-safe random password (or reads one from
   stdin when `--password-stdin` is passed).
3. Updates the backing service **first**:
   - PostgreSQL: pipes `ALTER ROLE ... WITH PASSWORD ...;` over stdin to `psql` on `postgres-0`.
   - RabbitMQ: pipes the new password over stdin to `rabbitmqctl change_password <user>` on
     `rabbitmq-0`.
   - If the backing-service command exits non-zero (uncertain outcome — the password may or may not
     have changed), the script does **not** touch OpenBao or restart workloads. It atomically saves
     the generated password to `~/.openbao/jobs/recovery/failed-rotate-<service>-<UTC>.pw` (dir
     `0700`, file `0600`) and prints recovery instructions to stderr.
4. Writes the new KV v2 version to `secret/jobs/<service>` via stdin JSON using
   `-cas=<PREV_VERSION>` (preserving all existing fields such as `username` and `database`
   verbatim, including whitespace).
   - If `bao kv put` fails or returns no confirmed version, the script **re-reads** the secret from
     OpenBao before deciding whether to roll back:
     - **Committed** (version advanced and matches the new password and identity): proceeds to
       Step 5 (`rollout restart`) without rolling back.
     - **Unchanged** (confirmed at `PREV_VERSION` with the previous password): rolls back the
       backing service password to match OpenBao and exits non-zero. If that rollback also fails,
       it saves the new password to `recovery/` (`0600`) with recovery steps.
     - **Conflict** (concurrent update changed the version to something else) or **unreachable**
       (re-read failed or returned invalid JSON): leaves the backing service untouched (does **not**
       blindly roll back), saves the new password to `recovery/` (`0600`), and prints explicit
       reconciliation steps before exiting non-zero.
5. Runs `kubectl rollout restart deploy/api deploy/worker` and waits for both deployments to become
   Ready.

Verify after rotation:

```sh
pnpm k8s:parallelism
```

#### Rolling Back a Credential Rotation

Because the live backing service password was changed, rolling back requires updating both the
backing service and OpenBao KV v2, then restarting `api` and `worker`:

1. Inspect version history without printing values:

   ```sh
   kubectl --context jobs -n openbao exec -i openbao-0 -- \
     sh -c 'IFS= read -r BAO_TOKEN && export BAO_TOKEN && exec bao kv metadata get -mount=secret jobs/rabbitmq' \
     <<< "$(python3 -c 'import json; print(json.load(open("'"$HOME/.openbao/jobs/init.json"'"))["root_token"])')"
   ```

2. Restore the previous password (`<PREV_VERSION>`) in the backing service first (example for
   RabbitMQ, piping the old password directly from OpenBao into `rabbitmqctl` without printing it):

   ```sh
   USER_NAME="jobs"
   PREV_VERSION=1
   TOKEN="$(python3 -c 'import json; print(json.load(open("'"$HOME/.openbao/jobs/init.json"'"))["root_token"])')"
   printf '%s\n' "$TOKEN" | \
     kubectl --context jobs -n openbao exec -i openbao-0 -- \
       sh -c 'IFS= read -r BAO_TOKEN && export BAO_TOKEN && exec bao kv get -mount=secret -version="'"$PREV_VERSION"'" -field=password jobs/rabbitmq' | \
     { cat; printf '\n'; } | \
     kubectl --context jobs -n jobs exec -i rabbitmq-0 -- rabbitmqctl change_password "$USER_NAME"
   ```

   For PostgreSQL, use `bao kv get -mount=secret -version=<PREV_VERSION> -field=password jobs/postgres`
   piped into an `ALTER ROLE` statement via `psql` on `postgres-0` (matching
   `scripts/openbao-rotate.sh`).

3. Roll back KV v2 (this creates a new latest version containing the data from `<PREV_VERSION>`):

   ```sh
   printf '%s\n' "$TOKEN" | \
     kubectl --context jobs -n openbao exec -i openbao-0 -- \
       sh -c 'IFS= read -r BAO_TOKEN && export BAO_TOKEN && exec bao kv rollback -mount=secret -version="'"$PREV_VERSION"'" jobs/rabbitmq'
   ```

4. Restart `api` and `worker` so pods render and load the rolled-back secret:

   ```sh
   kubectl --context jobs -n jobs rollout restart deploy/api deploy/worker
   kubectl --context jobs -n jobs rollout status deploy/api deploy/worker --timeout=180s
   ```

> [!NOTE]
> Rotating credentials in OpenBao does not modify your local `.env` file, which is used only by
> Docker Compose.

### 11. Raft Snapshot Backup and Restore

#### Save a Snapshot

```sh
pnpm openbao:snapshot
```

Saves a verified gzipped Raft snapshot to `~/.openbao/jobs/snapshots/openbao-raft-<UTC>.snap` (dir
`0700`, file `0600`) and prints the path, size, and SHA-256 checksum.

#### Restore a Snapshot

> [!WARNING]
> Restoring a Raft snapshot **replaces the entire OpenBao state** (KV secrets, auth methods,
> policies, tokens, and encryption keyring). You **must** have the **original Shamir unseal keys**
> from the cluster that produced the snapshot — even if you restore onto a newly initialized OpenBao
> instance.

1. Ensure `openbao-0` is running, initialized, and unsealed (if restoring into a fresh cluster after
   recreating the PVC or cluster, first run `terraform/openbao` apply, `pnpm openbao:tls`,
   `pnpm openbao:init`, and `pnpm openbao:unseal`).
2. Copy the snapshot into `openbao-0` over stdin and run `bao operator raft snapshot restore`
   (pass `-force` when restoring onto a cluster initialized with different Shamir keys):

   ```sh
   SNAP_FILE="$HOME/.openbao/jobs/snapshots/openbao-raft-<timestamp>.snap"
   TOKEN="$(python3 -c 'import json; print(json.load(open("'"$HOME/.openbao/jobs/init.json"'"))["root_token"])')"

   # Same cluster (same Shamir keys): omit -force.
   # Fresh cluster (different Shamir keys): add -force, then unseal with the ORIGINAL keys.
   kubectl --context jobs -n openbao exec -i openbao-0 -- \
     sh -c 'umask 077; cat > /tmp/restore.snap' < "$SNAP_FILE"

   printf '%s\n' "$TOKEN" | kubectl --context jobs -n openbao exec -i openbao-0 -- \
     sh -c 'IFS= read -r BAO_TOKEN && export BAO_TOKEN && trap "rm -f /tmp/restore.snap" EXIT && bao operator raft snapshot restore -force /tmp/restore.snap'
   ```

3. If you restored onto a fresh cluster with `-force`, OpenBao will seal or require re-unsealing
   with the **original** Shamir unseal keys and the root token from the snapshot becomes active
   again. Replace `~/.openbao/jobs/init.json` with the backup copy matching the snapshot and run:

   ```sh
   pnpm openbao:unseal
   ```

4. Re-sync `openbao-ca` in `jobs` (`pnpm openbao:tls`) if the CA was regenerated, and restart
   workloads if needed.

## Operations

### Unsealing After a Restart or Cluster Stop/Start

After `minikube stop -p jobs && minikube start -p jobs` or a pod restart of `openbao-0`:

```sh
pnpm openbao:unseal
```

### Behavior When OpenBao Is Sealed or Unavailable

- **Already-running pods (`api`, `worker`, `postgres-0`, `rabbitmq-0`) keep working normally**
  because secrets were rendered once at startup by `vault-agent-init` and there is no sidecar
  calling OpenBao during steady-state execution.
- **New or restarted pods block in `Init:0/1`** inside `vault-agent-init` with HTTP `503`
  (`Vault is sealed` / `OpenBao is sealed`) and retry until OpenBao is unsealed or the init
  container exits and Kubernetes backs off (`Init:Error` / `Init:CrashLoopBackOff`).
- Running `pnpm k8s:up` while OpenBao is sealed fails immediately during preflight and tells you to
  run `pnpm openbao:unseal`.
- Once you run `pnpm openbao:unseal`, blocked pods complete `vault-agent-init` on the next retry
  and transition to `1/1 Running` automatically.

### Destructive Cluster Teardown (`pnpm k8s:down`)

`pnpm k8s:down` runs `scripts/minikube-down.sh`, which warns and asks for confirmation before
calling `minikube delete -p jobs`. Deleting the Minikube cluster **permanently destroys** the
`openbao` namespace, the Raft PVC (`data-openbao-0`), and all stored secrets. Always run
`pnpm openbao:snapshot` first if you want to preserve OpenBao state, or use `minikube stop -p jobs`
to pause without data loss.

### Recovering Lost Access & Lost `init.json`

- **Lost or revoked root token (Shamir shares still available)**:
  Generate a new temporary root token using a quorum (3 of 5) of Shamir unseal shares:

  ```sh
  kubectl --context jobs -n openbao exec -it openbao-0 -- bao operator generate-root -init
  # Follow the printed OTP/nonce instructions with 3 unseal shares, then decode with -decode.
  ```

  For day-to-day administration, create a scoped admin policy and short-lived token and revoke the
  initial root token (`bao token revoke -self`).

- **Lost `~/.openbao/jobs/init.json`**:
  - If you backed up at least 3 of the 5 Shamir unseal shares elsewhere (e.g. a password manager),
    `pnpm openbao:unseal` detects the missing file and prompts interactively (hidden input) for 3
    shares. You can then regenerate a root token with `bao operator generate-root`.
  - If **fewer than 3 Shamir shares survive anywhere**, the encrypted Raft storage in
    `data-openbao-0` is **cryptographically unrecoverable** by design. You must delete the PVC (see
    [terraform/openbao/README.md](../../terraform/openbao/README.md)), re-initialize OpenBao,
    re-run `pnpm openbao:configure`, and re-upload credentials (`pnpm openbao:secrets`) — or restore
    an older Raft snapshot for which you still possess the matching Shamir unseal keys.

## Security Notes

- **Key & bootstrap storage**: TLS private keys (`ca.key`, `server.key`), Shamir unseal shares +
  initial root token (`init.json`), Raft snapshots (`snapshots/`), and any double-failure rotation
  recovery passwords (`recovery/failed-rotate-<service>-<UTC>.pw`) live outside the repository under
  `~/.openbao/jobs/` (`0700` directories, `0600` files). Delete recovery files once credentials are
  reconciled. `.gitignore` also blocks `*.key`, `*.pem`, `*.snap`, and `openbao-init*.json`.
- **Root token handling**: Used only by operator bootstrap/maintenance scripts, streamed over stdin
  into `kubectl exec -i openbao-0`, never passed as CLI arguments, never stored in Terraform state,
  and never given to workloads.
- **Audit logging**: Configured declaratively in `terraform/openbao/values.yaml` as
  `audit "file" "to-stdout"` with `unsafe_allow_api_audit_creation = false` (OpenBao v2 default).
  All sensitive request/response fields and tokens are HMAC-SHA256 hashed (`log_raw` is disabled).
- **Why init-only injection**: `api`, `worker`, `postgres`, and `rabbitmq` read credentials once at
  startup and do not hot-reload connection pools. Init-only mode (`agent-pre-populate-only: "true"`)
  renders `0400` files into an in-memory `emptyDir` (`medium: Memory`) and exits immediately,
  leaving zero background agent processes or long-lived OpenBao tokens in application pods.
- **Why no Kubernetes Secrets for app credentials**: Kubernetes Secrets are stored base64-encoded
  in etcd (unencrypted by default) and are easily exposed via broad `get/list secrets` RBAC. Only
  infrastructure TLS material (`openbao-server-tls` in `openbao` and the injector's own webhook
  TLS) remains in Kubernetes Secrets; the public CA certificate is distributed as ConfigMap
  `openbao-ca` in `jobs`.
- **ServiceAccount & token isolation**:
  - Every workload gets its own ServiceAccount (`jobs-api`, `jobs-worker`, `jobs-postgres`,
    `jobs-rabbitmq`) with `automountServiceAccountToken: false` on both the ServiceAccount and pod
    spec, and **zero Kubernetes RBAC** permissions.
  - A projected `serviceAccountToken` volume (`openbao-token`, `audience: openbao`,
    `expirationSeconds: 600`) is attached to the pod spec and mounted **exclusively** into
    `vault-agent-init` via `vault.hashicorp.com/agent-service-account-token-volume-name`.
  - Application containers never receive any Kubernetes ServiceAccount token, and the projected
    token is audience-bound (`openbao`) so the Kubernetes API server rejects it.

### Workload Policy Matrix

| Workload   | ServiceAccount  | OpenBao Role    | Policy          | Allowed KV v2 Paths (`capabilities = ["read"]`)          | Audience  | Token TTL / Max |
| ---------- | --------------- | --------------- | --------------- | -------------------------------------------------------- | --------- | --------------- |
| `api`      | `jobs-api`      | `jobs-api`      | `jobs-api`      | `secret/data/jobs/postgres`, `secret/data/jobs/rabbitmq` | `openbao` | `5m` / `15m`    |
| `worker`   | `jobs-worker`   | `jobs-worker`   | `jobs-worker`   | `secret/data/jobs/postgres`, `secret/data/jobs/rabbitmq` | `openbao` | `5m` / `15m`    |
| `postgres` | `jobs-postgres` | `jobs-postgres` | `jobs-postgres` | `secret/data/jobs/postgres`                              | `openbao` | `5m` / `15m`    |
| `rabbitmq` | `jobs-rabbitmq` | `jobs-rabbitmq` | `jobs-rabbitmq` | `secret/data/jobs/rabbitmq`                              | `openbao` | `5m` / `15m`    |

No workload policy grants `create`, `update`, `delete`, `list`, or wildcard access.

## Production Considerations

Before moving beyond single-node Minikube development:

1. **Multi-node Raft HA**: Run 3 or 5 OpenBao replicas spread across failure domains with
   `podAntiAffinity`, an enabled `PodDisruptionBudget`, and TLS on both API (`:8200`) and cluster
   (`:8201`) listeners.
2. **External KMS / HSM Auto-Unseal**: Replace Shamir manual unseal with AWS KMS, GCP Cloud KMS,
   Azure Key Vault, Transit, or PKCS#11 HSM auto-unseal so pods recover automatically after node
   drains or restarts.
3. **Redundant Audit Devices**: Enable at least two independent audit devices (for example, local
   file/stdout plus syslog/socket forwarding) so a single sink failure cannot block OpenBao
   requests.
4. **Scheduled Off-Cluster Snapshots**: Automate `bao operator raft snapshot save` to encrypted
   off-cluster object storage (with versioning and retention) and run periodic restore drills.
5. **Managed PKI / Certificate Rotation**: Replace `scripts/openbao-tls.sh` with cert-manager or an
   enterprise PKI so server certificates rotate automatically before expiry.
6. **Dynamic Database Credentials**: Adopt OpenBao's `database` secrets engine with short-lived
   per-pod PostgreSQL roles and application connection-pool reload as the next security step.
7. **Revoke the Root Token**: After initial bootstrap, move operational tasks to OIDC/JWT or
   scoped admin policies and revoke the initial root token (`bao token revoke -self`).

## Troubleshooting

### Injector Not Injecting (`vault-agent-init` missing on pod)

- Check that `openbao-agent-injector` is `1/1 Running` in namespace `openbao`.
- Inspect the `MutatingWebhookConfiguration` (`kubectl --context jobs get mutatingwebhookconfiguration openbao-agent-injector-cfg -o yaml`):
  - The webhook's `namespaceSelector` matches `kubernetes.io/metadata.name: jobs`. Pods in other
    namespaces are intentionally ignored unless the selector is updated.
  - `failurePolicy: Fail` ensures pods in `jobs` fail admission rather than starting without
    secrets if the webhook is down.
- Verify the pod template includes `vault.hashicorp.com/agent-inject: "true"`.

### `permission denied` in `vault-agent-init` Logs

Inspect init container logs:

```sh
kubectl --context jobs -n jobs logs <pod-name> -c vault-agent-init
```

Common causes:

- **Role / SA / namespace mismatch**: Check `bao read auth/kubernetes/role/<role>` matches the
  pod's `serviceAccountName`, namespace (`jobs`), and `audience=openbao`.
- **Audience mismatch**: Ensure the pod's projected `openbao-token` volume specifies
  `audience: openbao`.
- **KV v2 API path**: Policies and templates must reference `secret/data/jobs/...` (not
  `secret/jobs/...`).
- **Missing secret**: Confirm `secret/jobs/postgres` and `secret/jobs/rabbitmq` exist (`pnpm openbao:secrets`).

### TLS Errors (`x509: certificate signed by unknown authority` / SAN Mismatch)

- Confirm ConfigMap `openbao-ca` exists in namespace `jobs` and matches `~/.openbao/jobs/tls/ca.crt`
  (`pnpm openbao:tls`).
- Verify the server certificate chain and SANs:
  ```sh
  openssl verify -CAfile ~/.openbao/jobs/tls/ca.crt ~/.openbao/jobs/tls/server.crt
  openssl x509 -in ~/.openbao/jobs/tls/server.crt -noout -text | grep -A 2 "Subject Alternative Name"
  ```
- If the certificate expired (1-year validity), regenerate with `bash scripts/openbao-tls.sh --force`
  and restart `openbao-0` (then run `pnpm openbao:unseal`).

### Sealed OpenBao (`Init:0/1` or `bao status` Exit Code 2)

- Check status: `kubectl --context jobs -n openbao exec openbao-0 -- bao status`.
- Run `pnpm openbao:unseal`. Blocked `jobs` pods recover automatically on their next init retry.

### PVC Pending (`data-openbao-0`)

- Check `kubectl --context jobs -n openbao describe pvc data-openbao-0`.
- Verify Minikube's default `standard` StorageClass and host disk space are available
  (`kubectl --context jobs get storageclass`).
