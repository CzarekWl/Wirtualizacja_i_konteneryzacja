# Wirtualizacja_i_konteneryzacja

![CI](https://github.com/CzarekWl/Wirtualizacja_i_konteneryzacja/actions/workflows/ci.yml/badge.svg)

Distributed job processing system (API + queue workers).

## Requirements

- Node.js >= 24.8.0
- pnpm >= 12.21.0

## Setup

From a fresh clone, copy the environment template and fill in its values:

```sh
cp .env.example .env
```

Set `POSTGRES_USER`, `POSTGRES_DB`, `POSTGRES_PASSWORD`, `RABBITMQ_USER`, and
`RABBITMQ_PASSWORD` in `.env`. `DATABASE_URL` is constructed from the
PostgreSQL user, password, and database values in that file. Use a URL-safe
PostgreSQL password.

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

## Worker delivery behavior

The worker requires `DATABASE_URL` and either `RABBITMQ_URL` or the local
`RABBITMQ_USER` and `RABBITMQ_PASSWORD` credentials. It verifies PostgreSQL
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
- Before running a handler, the worker atomically changes a `pending` job to
  `processing` and increments its database `attempts` count. Deliveries for jobs
  that are already processing, completed, or otherwise not pending are
  acknowledged without running the handler or changing the stored result.
- On success, the worker stores the handler result and changes the job to
  `completed`. On failure, retryable jobs return to `pending` before the retry
  publication, and jobs that exhaust their attempts are marked `failed` after
  their dead-letter publication is confirmed.
- A successful handler is acknowledged. On failure, the worker publishes the
  next attempt to `jobs.retry`, which returns it to `jobs` after 10 seconds.
  The retry message's attempt is derived from the database count. At attempt 3
  or later, failed jobs go to `jobs.dead`. The worker acknowledges the original
  delivery only after RabbitMQ confirms the replacement. If publication fails,
  connection closure allows RabbitMQ to requeue the original.
- On SIGINT or SIGTERM, the worker cancels consumption and waits for the active
  delivery to settle before closing its connections. Set
  `WORKER_SHUTDOWN_TIMEOUT_MS` to change the default 30-second limit for
  draining the consumer and for closing connections (applied to each phase).
  If either phase times out, the worker process exits with status 1 after
  attempting to close its connections.
  RabbitMQ can redeliver any delivery still unsettled when the connection closes.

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
pnpm build         # build every package
pnpm audit         # dependency audit (high severity)
```

## Tooling

ESLint, Prettier, TypeScript, and Vitest are configured at the repository root.

## Coverage

Minimum 70% coverage (lines, statements, functions, branches) is enforced for source files in `packages` and `apps`.

## CI

`ci.yml` runs on pull requests and pushes to `main`. It runs lint, format, typecheck, tests, build, audit, and Docker checks (hadolint, build, Trivy; skipped if no Dockerfiles exist). Set `CI` as a required check in branch protection.

- **CodeQL:** `.github/workflows/codeql.yml`
- **Releases:** `.github/workflows/release.yml`

## Releases

Run **Actions -> Release -> Run workflow** and select `patch`, `minor`, or `major`. After verifying `CI` passed on `main`, it tags `vX.Y.Z` and creates a GitHub Release. `package.json` versions stay at `0.1.0`.
