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

## Kubernetes (minikube)

Requires `minikube`, `kubectl`, and Docker.

```sh
pnpm k8s:up      # start minikube; apply config + secrets
pnpm k8s:secrets # refresh config + secrets after .env changes
pnpm k8s:down    # delete the environment
```

The API uses a ClusterIP Service. Use `kubectl --context jobs port-forward
service/api 8080:3000` to access it from the host. Override Minikube resources
with `MINIKUBE_CPUS` and `MINIKUBE_MEMORY`.

### PostgreSQL with persistent storage

Start the Minikube profile:

```sh
pnpm k8s:up
```

`pnpm k8s:up` starts the `jobs` profile, waits for its node, and creates
`jobs-config` and `jobs-secrets`. The PostgreSQL manifest reads its credentials
from `jobs-secrets`; do not create a separate `postgres-credentials` Secret.

Create a ConfigMap from the repository migrations, then apply the PostgreSQL
Service and StatefulSet:

```sh
kubectl create configmap postgres-init \
  --from-file=db/migrations \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl apply -f k8s/postgres.yaml
kubectl rollout status statefulset/postgres
kubectl get statefulset,pod,service,pvc
```

The StatefulSet owns a `ReadWriteOnce` 1 GiB volume claim, retained when its pod
is deleted and reattached to the replacement pod. The image runs the SQL files
from `db/migrations` on first initialization of an empty volume. The headless
Service gives the database the stable in-cluster address
`postgres-0.postgres-headless` (in the same namespace); the regular `postgres`
Service provides the `postgres:5432` address for clients in the cluster.

### RabbitMQ with persistent storage

From the repository root, initialize the `jobs` Minikube profile and deploy RabbitMQ:

```sh
pnpm k8s:up
kubectl --context jobs apply -f k8s/rabbitmq.yaml
kubectl --context jobs rollout status statefulset/rabbitmq --timeout=6m
kubectl --context jobs get pvc rabbitmq-data-rabbitmq-0
```

The `rabbitmq` ClusterIP Service provides `rabbitmq:5672` to API and worker pods
in the same namespace, matching `jobs-config`. The StatefulSet uses the
`rabbitmq-headless` Service for pod DNS and keeps the broker name
`rabbit@rabbitmq-0` across pod replacements. It reattaches the 1 GiB
`ReadWriteOnce` claim at `/var/lib/rabbitmq`. The claim uses the default
StorageClass. This deployment runs a single broker.

The broker initializes its user from `RABBITMQ_USER` and `RABBITMQ_PASSWORD` in
`jobs-secrets`. Once the volume is initialized, changing the Secret alone does
not rotate the stored broker credentials.

Forward the management port to localhost:

```sh
kubectl --context jobs port-forward svc/rabbitmq 15672:15672
```

Open `http://127.0.0.1:15672` and sign in using the RabbitMQ credentials from
`.env`. After a pod replacement, start the port-forward again.

### Config and secrets

Hosts and ports are in `k8s/configmap.yaml`. \
Credentials: come from `.env` in the
`jobs-secrets` Secret. \
`pnpm k8s:up` applies both.

`k8s/worker.yaml` and `k8s/api.yaml` inject endpoints with `configMapKeyRef`
and credentials with `secretKeyRef`. Both services build `DATABASE_URL` and
`RABBITMQ_URL` from these values and percent-encode the credentials.

### Deploy the API

Build the existing distroless API image and load it into the `jobs` Minikube
profile. Ensure the `postgres` and `rabbitmq` Services, `jobs-config`
ConfigMap, and `jobs-secrets` Secret are available before applying the API:

```sh
docker build -f apps/api/Dockerfile -t jobs-api:local .
minikube -p jobs image load jobs-api:local
kubectl --context jobs apply -f k8s/api.yaml
kubectl --context jobs rollout status deployment/api
kubectl --context jobs port-forward service/api 8080:3000
```

### Deploy the worker

Build the distroless worker image and load it into the `jobs` Minikube profile.
Ensure the `postgres` and `rabbitmq` Services, `jobs-config` ConfigMap, and
`jobs-secrets` Secret are available before applying the worker Deployment (3
replicas):

```sh
docker build -f apps/worker/Dockerfile -t jobs-worker:local .
minikube -p jobs image load jobs-worker:local
kubectl --context jobs apply -f k8s/worker.yaml
kubectl --context jobs rollout status deployment/worker
kubectl --context jobs get pods -l app=worker
```

> [!NOTE]
> A Kubernetes Secret is only base64-encoded, not encrypted. This setup is for local minikube.

### Helm chart

The chart in `helm/jobs` packages the application and its Kubernetes
dependencies. See the [Helm chart README](./helm/jobs/README.md) for local
Minikube image preparation, Secret generation, installation, validation, and
cleanup instructions.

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
