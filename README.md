# Wirtualizacja_i_konteneryzacja

![CI](https://github.com/CzarekWl/Wirtualizacja_i_konteneryzacja/actions/workflows/ci.yml/badge.svg)

Distributed job processing system (API + queue workers).

## Requirements

- Node.js >= 24.8.0
- pnpm >= 12.21.0
- Kubernetes v1.37.0 (via Minikube)

## Setup

From a fresh clone, copy the environment template and fill in its values:

```sh
cp .env.example .env
```

Set `POSTGRES_USER`, `POSTGRES_DB`, `POSTGRES_PASSWORD`, `RABBITMQ_USER`, and
`RABBITMQ_PASSWORD` in `.env`. `DATABASE_URL` is constructed from the
PostgreSQL user, password, and database values in that file. Use URL-safe
PostgreSQL and RabbitMQ passwords.

Install dependencies and build the project:

```sh
pnpm install
pnpm build
```

## Run

Start PostgreSQL and RabbitMQ:

```sh
docker compose up -d
```

The pnpm start scripts do not load `.env`. Load it into the shell before
running the API or worker so they use the same credentials as PostgreSQL:

```sh
set -a
. ./.env
set +a
```

Run the API, the worker, and the shared watcher together:

```sh
pnpm dev
```

Or run one service at a time:

```sh
pnpm dev:api
```

```sh
pnpm dev:worker
```

Each command starts its own shared watcher.

### Run the API image

Build and start the API together with PostgreSQL and RabbitMQ:

```sh
docker compose --profile app up -d --build
```

The API is available at `http://localhost:3000`. Stop the stack with
`docker compose --profile app down`. The runtime image is distroless and runs
as a non-root user, so it has no shell; use `docker compose logs api` for
output. Port 3000 must be free, so stop `pnpm dev` or `pnpm dev:api` before
using this profile.

## Worker delivery behavior

The worker requires `DATABASE_URL` or `POSTGRES_USER`, `POSTGRES_PASSWORD`, and
`POSTGRES_DB`; it also requires `RABBITMQ_URL` or `RABBITMQ_USER` and
`RABBITMQ_PASSWORD`. `POSTGRES_HOST`, `POSTGRES_PORT`, `RABBITMQ_HOST`, and
`RABBITMQ_PORT` override the localhost defaults, and credentials are
percent-encoded when the URLs are built. It verifies PostgreSQL
connectivity, declares the shared queues, and consumes `jobs` one message at a time.

- Malformed JSON or messages that fail the `JobMessage` schema are rejected with
  `nack` and `requeue: false`. With the current `jobs` queue declaration,
  RabbitMQ discards these messages because the queue has no dead-letter
  exchange. They do not appear in `jobs.dead` and are not redelivered.
- A valid job without a registered handler causes the worker to cancel its
  subscription, requeue the job after RabbitMQ confirms cancellation, and
  close its connections. It exits with status 1 and reports the missing handler.
  The job's database status is unchanged. Before restarting the worker,
  register the appropriate handler to avoid repeatedly requeuing the job.
- Before running a handler, the worker atomically claims a `pending` job or a
  `processing` job whose lease expired. Each claim assigns a unique lease owner,
  sets a database-timed five-minute lease, and increments `attempts`. The worker
  renews the lease while a handler is running. Completion and failure updates
  require the current lease owner, so an expired worker cannot overwrite a
  newer attempt.
- A duplicate delivery while a processing lease is active is deferred through
  `jobs.retry`; the duplicate does not increment `attempts` or run the handler.
  Once the lease expires, a redelivery can claim and recover the job without
  restarting PostgreSQL.
- On success, the worker stores the handler result and changes the job to
  `completed`. Retryable failures return the job to `pending` and are sent to
  `jobs.retry`. Once three actual handler attempts have been made, the worker
  stores `dead_letter_pending` before attempting dead-letter publication.
- A successful handler is acknowledged. On failure, the worker publishes the
  next attempt to `jobs.retry`, which returns it to `jobs` after 10 seconds.
  Retry message attempts are derived from the database count. For
  `dead_letter_pending` jobs, deliveries retry only publication to `jobs.dead`;
  the handler is never run again and attempts remain capped at three. The
  original is acknowledged only after the replacement or delayed retry has
  been confirmed. If publication fails, connection closure allows RabbitMQ to
  requeue the original.
- Dead-letter publications retain the job's stable `jobId`, including when a
  confirmed publication is retried after the worker cannot persist the final
  `failed` status. No `jobs.dead` consumer is provided here. Any consumer must
  persistently deduplicate by `jobId` and commit that deduplication record
  atomically with its business operation, acknowledging duplicates without
  repeating that operation. This provides idempotent consumer effects, not
  exactly-once RabbitMQ delivery.
- On SIGINT or SIGTERM, the worker cancels consumption and waits for the active
  delivery to settle before closing its connections. Set
  `WORKER_SHUTDOWN_TIMEOUT_MS` to change the default 30-second limit for
  draining the consumer and for closing connections (applied to each phase).
  If either phase times out, the worker process exits with status 1 after
  attempting to close its connections.
  RabbitMQ can redeliver any delivery still unsettled when the connection closes.

The database initialization scripts apply all files in `db/migrations` to a
new database. For an existing database, apply
`db/migrations/002_job_leases_and_dead_letter_pending.sql` once before starting
the updated worker.

## API examples

Set `API_URL` when the API is not available at the default local address:

```sh
API_URL=http://localhost:3000
```

**Create a job** — sends a `POST /jobs` request with a JSON body matching the sum job schema. The API requires `Content-Type: application/json` and returns a pending job ID and status.

```sh
curl --request POST "$API_URL/jobs" \
  --header "Content-Type: application/json" \
  --data '{"type":"sum","payload":{"numbers":[1,2,3]}}'
```

**Get a job** — retrieves a job by the UUID returned in the create response. Replace `<JOB_UUID>` with that ID.

```sh
curl --request GET "$API_URL/jobs/<JOB_UUID>"
```

**Health check** — checks whether the API process is responding with `GET /health`.

```sh
curl --request GET "$API_URL/health"
```

## Demo

See the [Polish getting-started guide for Docker Compose and Kubernetes, including the TEST-5 demo](./docs/demo/TEST-5.md).

Submit 100 valid sum jobs to the local API:

```sh
./scripts/demo.sh
```

## RabbitMQ Management UI verification

Copy `.env.example` to `.env` and set `POSTGRES_PASSWORD` and `RABBITMQ_PASSWORD`.
Start the infrastructure and API:

```sh
docker compose up -d postgres rabbitmq
set -a
. ./.env
set +a
pnpm dev:api
```

Open `http://127.0.0.1:15672` and sign in with the `RABBITMQ_USER` and
`RABBITMQ_PASSWORD` values from `.env`.
Create a job with `POST /jobs`, for example:

```sh
curl --request POST http://localhost:3000/jobs \
  --header "Content-Type: application/json" \
  --data '{"type":"sum","payload":{"numbers":[1,2,3]}}'
```

## Scripts

```sh
pnpm lint          # type-aware ESLint
pnpm format        # write formatting changes
pnpm format:check  # check formatting without writing
pnpm typecheck     # build and typecheck tests
pnpm test          # Vitest
pnpm test:coverage # Vitest with coverage
pnpm test:e2e      # integration and end-to-end tests
pnpm build         # build every package
pnpm audit         # dependency audit (high severity)
```

## Kubernetes (Minikube + Terraform + Helm)

Requires `minikube`, `kubectl`, `docker`, and `terraform`.

### Architecture & metrics flow

```mermaid
flowchart LR
  Client["Client / Demo"] -->|HTTP :3000| API["API Deployment"]
  API -->|SQL :5432| PG[("PostgreSQL<br/>StatefulSet")]
  API -->|AMQP :5672| RMQ[("RabbitMQ<br/>StatefulSet")]
  RMQ -->|jobs / retry / dead| Worker["Worker Deployment (x3)"]
  Worker -->|SQL :5432| PG

  subgraph Monitoring["monitoring namespace (kube-prometheus-stack)"]
    Grafana["Grafana"] --> Prom["Prometheus"]
  end

  Prom -. "PodMonitor :9100/metrics" .-> API
  Prom -. "PodMonitor :9100/metrics" .-> Worker
  Prom -. "ServiceMonitor :15692/metrics/per-object" .-> RMQ
```

### Quick start

Kubernetes workloads load credentials from **OpenBao** (single-node Raft in namespace `openbao`) via
the init-only Agent Injector rather than from Kubernetes Secrets. Docker Compose continues to use
`.env` directly.

First-time OpenBao bootstrap (once per cluster — see [docs/openbao/README.md](./docs/openbao/README.md)
for full details, rotation, snapshots, and troubleshooting):

```sh
minikube start -p jobs --driver=docker --cpus=2 --memory=6144
terraform -chdir=terraform/openbao init
terraform -chdir=terraform/openbao apply -target=kubernetes_namespace_v1.openbao -var="kube_context=jobs"
pnpm openbao:tls
terraform -chdir=terraform/openbao apply -var="kube_context=jobs"
pnpm openbao:init
pnpm openbao:unseal
pnpm openbao:configure
pnpm openbao:secrets   # uploads credentials from .env into OpenBao KV v2
```

Once OpenBao is initialized, unsealed, and populated, deploy or update the Jobs stack (Minikube,
local Docker images, Prometheus and Grafana via `kube-prometheus-stack`, and the `helm/jobs`
release managed by Terraform):

```sh
pnpm k8s:up
```

Optional overrides:

```sh
MONITORING_ENABLED=false pnpm k8s:up              # skip Prometheus stack
MINIKUBE_CPUS=4 MINIKUBE_MEMORY=8192 pnpm k8s:up  # increase cluster resources
pnpm openbao:snapshot                             # back up OpenBao Raft state before destructive actions
pnpm k8s:down                                     # delete the Minikube cluster (warns & confirms; deletes OpenBao PVC too)
```

Access services locally via port-forward:

```sh
kubectl --context jobs -n jobs port-forward svc/api 8080:3000
kubectl --context jobs -n jobs port-forward svc/rabbitmq 15672:15672
kubectl --context jobs -n monitoring port-forward svc/kube-prometheus-stack-prometheus 9090:9090
```

> [!NOTE]
> `/metrics` on both the API and worker is served on a dedicated internal port (`METRICS_PORT=9100`), never on the public API port (`3000`). No application credentials are stored in Kubernetes Secrets or Terraform state; workloads receive short-lived in-memory files from OpenBao at startup. After restarting Minikube (`minikube stop`/`start`), run `pnpm openbao:unseal` before `pnpm k8s:up`. To rotate passwords without recreating the cluster, run `pnpm openbao:rotate -- postgres` or `pnpm openbao:rotate -- rabbitmq` (see [docs/openbao/README.md](./docs/openbao/README.md)).

### Worker failure and recovery (TEST-4, #39)

Use an isolated Minikube profile. **This test deletes one busy worker pod
with a one-second grace period.** Do not run it during a rollout, scaling
operation or other workload. Use the prerequisites above, a configured
`.env`, Node.js 24.8+ and pnpm 12.21+. The Kubernetes user needs permission
to read deployments, ReplicaSets, pods and logs, exec into the API pod and
delete a worker pod. The default installation provides three workers.

From the repository root, enable the test mode for this installation:

```bash
pnpm install --frozen-lockfile
TF_VAR_worker_failure_test=true pnpm k8s:up
pnpm k8s:worker-failure
```

The default context and namespace are both `jobs`. Set `K8S_CONTEXT` and
`K8S_NAMESPACE` consistently for a different test installation. No port
forward is needed. Repeat only the last command for another run. After
testing, run `TF_VAR_worker_failure_test=false pnpm k8s:up` to restore the
default worker configuration.

The script requires a stable deployment with at least two Ready workers.
It posts one uniquely marked CSV job to `POST /jobs`. Only in test mode,
the worker logs the ID after claiming the first attempt and holds that
delivery for up to 90 seconds before computing the result. The script checks
the active PostgreSQL lease and container identity before deleting that pod.
It requires the original UID to disappear and a new Ready pod controlled by
the same ReplicaSet within 30 seconds of requesting deletion.

Expect about five minutes for job recovery. RabbitMQ requeues the unacknowledged
delivery when the consumer disconnects. While the five-minute PostgreSQL lease
is active, workers defer delivery through the ten-second retry queue. The test
allows 390 seconds after pod replacement for a new claim and completion.
It never changes the lease, scales the deployment or purges queues.

A successful run prints the job ID, original and replacement pod names and
UIDs, timings and a `PASS` summary. It requires `completed`, at least two
database attempts and the expected CSV statistics before removing only the
matching test row. Failures exit nonzero. Use the printed job ID and run
marker to inspect any remaining row.

If no claim appears, check test mode and worker connectivity. If the
replacement misses its deadline, inspect scheduling and image events.
For a stuck job, check RabbitMQ and PostgreSQL connectivity and the lease
before rerunning. With the default context and namespace, use:

```bash
kubectl --context jobs -n jobs get pods -l app=worker -o wide
kubectl --context jobs -n jobs get events --sort-by=.metadata.creationTimestamp
kubectl --context jobs -n jobs logs -l app=worker --prefix --tail=100
```

### Worker parallelism (TEST-3)

Use a dedicated Minikube environment with the prerequisites above, Node.js
24.8+, pnpm 12.21+, and permission to list pods, exec into the API and read
worker logs. Prepare `.env` as described above. Run from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm k8s:up
pnpm k8s:parallelism
```

Run `k8s:up` after switching branches so workers use the image that logs
successful completions. The default installation has three workers. To repeat
the test, run just `pnpm k8s:parallelism`. It uses the `jobs` context and
namespace by default (override with `K8S_CONTEXT` and `K8S_NAMESPACE`).
No port-forward or monitoring service is required.

The verifier waits up to 60 seconds for at least two Ready workers. Inside
the API pod it sends 100 real `POST /jobs` requests in batches of ten.
Each sum payload contains a random run prefix and an index from 0 to 99.
It polls PostgreSQL for the 100 distinct returned IDs for up to two minutes.
Missing or failed jobs fail the run. Once all jobs complete, it deletes only
completed rows matching both the IDs and exact test payloads. An interrupted
or failed submission or processing check can leave rows for inspection.
Use the printed payload prefix to identify them. Requests are never retried.

Expect per-pod completion counts totaling 100, a pair of overlapping jobs
on different pods, and `PASS: 100 completed, 0 pending, 0 processing, 0 failed.`
The verifier allows 30 seconds for completion logs to appear and matches
each ID to a worker before comparing PostgreSQL `started_at` and `finished_at`.
Uneven counts are fine. Missing logs (including after a restart), a single
processing pod or sequential processing produce `FAIL` and a nonzero exit.
Save the run output as evidence for issue #38.

### Live Grafana dashboard (OBS-3)

1. Run `pnpm k8s:up` with monitoring enabled (the default). Terraform provisions
   [Jobs live](./monitoring/dashboards/jobs.json) through the `jobs-dashboard`
   ConfigMap in `monitoring`. Grafana's sidecar watches for `grafana_dashboard=1`.
2. Run `pnpm k8s:monitoring` to open [Prometheus](http://127.0.0.1:9090).
   Check **Status → Target health** for API, worker and RabbitMQ scrapes.
   This forward is optional for Grafana, which queries Prometheus in-cluster.
3. In a separate terminal, run `pnpm k8s:grafana`. Open the printed
   [dashboard URL](http://127.0.0.1:3001/d/jobs-live/jobs-live) and sign in
   with the credentials read from the Grafana Secret. Keep terminal output
   private. Both commands honor `K8S_CONTEXT` and `MONITORING_NAMESPACE`.
   Set `GRAFANA_PORT` to override port 3001.
4. Keep `kubectl --context jobs -n jobs port-forward svc/api 8080:3000`
   running in another terminal. Run `BASE_URL=http://127.0.0.1:8080 RATE=25 pnpm k8s:load`
   in a dedicated test environment. This writes real jobs to PostgreSQL.
5. Watch the top row over the last 15 minutes with 5-second refresh.
   Rates use a 20-second window and need at least two samples. The queue
   includes ready and unacknowledged messages. Fast workers can drain it
   between scrapes. Increase RATE up to 50 if needed to generate more
   noticeable queue activity. Monitor queue depth and
   completed jobs/s to observe how the system responds
   to increased load. Stop the forwards with Ctrl+C.

API panels exclude health checks. Errors count failed processing attempts
recorded as retried or dead-lettered. The dead-letter panels distinguish
the rate of new dead letters from the current `jobs.dead` backlog.

### Load testing with k6 (OBS-2)

Use a dedicated local test environment. Follow the quick start above to prepare
`.env`. From the repository root, start the stack and leave the forward running:

```sh
pnpm k8s:up
kubectl --context jobs -n jobs port-forward svc/api 3000:3000
```

In another terminal, run one of these commands:

```sh
pnpm k8s:load
RATE=2 DURATION=10s BASE_URL=http://127.0.0.1:3000 pnpm k8s:load
```

Docker reads [jobs.js](./loadtest/jobs.js) through stdin into the official
`grafana/k6:1.0.0` image and removes the test container on exit. No local k6
installation is needed. Host networking shares loopback with a native Linux
Docker host. On WSL, run kubectl and Docker in the same Linux environment
with a local daemon. For Docker Desktop, enable host networking and run the
forward on the Docker Desktop host if WSL loopback is separate. Keep the
forward local. A remote Docker daemon has its own localhost.

- `BASE_URL` defaults to `http://localhost:3000`. Use `http://localhost:8080`
  for the quick start's 8080 forward. The script appends `/jobs`.
- `RATE` is the steady rate in requests per second (integer 1–50, default 5).
- `DURATION` is the entire schedule (whole seconds or minutes, 10s–600s,
  default 1m). Warm up linearly from zero to RATE for 20%, hold RATE for
  50%, rise to twice RATE for 10% and hold that peak for 10%, then ramp
  down to zero for the final 10%. Allow up to 6s more for in-flight requests.

Expect approximately `1.05 × RATE × seconds` submissions (315 by default).
Each iteration sends one POST with a 5s timeout and no redirects. Four in
five jobs use the demo's sum pair and every fifth uses CSV with a value column.
Save the printed `Load run ID` (timestamp in milliseconds). Avoid simultaneous
starts because the ID identifies the test data.

A passing run requires less than 1% HTTP failures (only 202 is expected),
over 99% successful status checks, p95 HTTP latency below one second and
zero dropped iterations. Drops mean the fixed pool of twice RATE virtual
users could not sustain the schedule. Port forwarding contributes to latency.
Compare `checks_succeeded` with completed rows after draining. HTTP 202
confirms acceptance only. A timeout can also leave a job in the system.

#### Verify delivery and clean up

Before starting k6, forward the management UI in a separate terminal:

```sh
kubectl --context jobs -n jobs port-forward svc/rabbitmq 15672:15672
```

Sign in at <http://localhost:15672> with your local RabbitMQ credentials.
Open **Queues → jobs** and watch publish, delivery and acknowledgement rates
during the run. Ready and unacknowledged counts can rise briefly or stay near
zero when consumers keep up. Check `jobs.retry` and `jobs.dead` for failures.

Open psql and enter the printed numeric run ID when prompted:

```sh
kubectl --context jobs -n jobs exec -it postgres-0 -- sh -c 'psql -X -U "$(cat "$POSTGRES_USER_FILE")" -d "$(cat "$POSTGRES_DB_FILE")"'
```

```sql
\prompt 'Load run ID: ' run
CREATE TEMP VIEW load_jobs AS
SELECT * FROM jobs
WHERE (type = 'sum' AND payload = jsonb_build_object(
  'numbers', jsonb_build_array(:'run'::bigint, :'run'::bigint + 1000)))
OR (type = 'csv_stats' AND payload = jsonb_build_object(
  'csv', format(E'label,value\nk6-%s,10\nb,20\nc,30\n', :'run'::bigint)));
SELECT type, status, count(*) FROM load_jobs GROUP BY type, status;
\watch 2
```

Watch completed counts grow. Stop the watch with Ctrl+C. Inspect results in
the same session. Expect sum = twice the ID plus 1000 and CSV count 3, sum 60.

```sql
SELECT type, status, result, error, count(*) FROM load_jobs
GROUP BY type, status, result, error;
```

After k6 exits and queues drain, investigate missing, failed or unfinished
jobs before cleanup. Verify the ID and counts first. Optionally remove only
completed rows through the filtered view in the same session:

```sql
BEGIN;
DELETE FROM load_jobs WHERE status = 'completed';
```

Check the deleted count, then run `COMMIT;` if correct or `ROLLBACK;` otherwise.
Exit with `\q`. Never purge shared queues. Stop both forwards with Ctrl+C and
run `minikube stop -p jobs` to preserve data. `pnpm k8s:down` deletes the
cluster and can destroy persistent data.

### Helm chart

The chart in `helm/jobs` packages the application and its Kubernetes
dependencies. See the [Helm chart README](./helm/jobs/README.md) for local
Minikube image preparation, OpenBao prerequisites, installation, validation,
and cleanup instructions, and [docs/openbao/README.md](./docs/openbao/README.md)
for OpenBao setup and operations.

## Integration and end-to-end tests

`pnpm test:e2e` starts real PostgreSQL and RabbitMQ containers with
Testcontainers. It covers job lease recovery, API publisher recovery, queue
persistence, and retry/dead-letter delivery.

## Tooling

ESLint, Prettier, TypeScript, and Vitest are configured at the repository root.

## Coverage

Minimum 70% coverage (lines, statements, functions, branches) is enforced for source files in `packages` and `apps`.

## CI

`ci.yml` runs on pull requests and pushes to `main`. It runs lint, format, typecheck, tests, integration and end-to-end tests, build, audit, and Docker checks (hadolint, build, Trivy; skipped if no Dockerfiles exist). Set `CI` as a required check in branch protection.

- **CodeQL:** `.github/workflows/codeql.yml`
- **Releases:** `.github/workflows/release.yml`

## Releases

Run **Actions -> Release -> Run workflow** and select `patch`, `minor`, or `major`. After verifying `CI` passed on `main`, it tags `vX.Y.Z` and creates a GitHub Release. `package.json` versions stay at `0.1.0`.
