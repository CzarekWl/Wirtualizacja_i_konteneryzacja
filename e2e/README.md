# e2e

Container-backed integration and end-to-end tests. Docker is mandatory and this is
the part of the suite that is allowed to be slow. If a test does not need a
container, it belongs in `pnpm test` instead.

```sh
pnpm test:e2e
```

## What happens before a test

`pnpm test:e2e` builds the shared package, then Vitest runs one e2e file at a
time. Each file starts only the infrastructure it needs, prepares the database,
starts the API/worker, runs assertions, then tears everything down.

```mermaid
flowchart TB
  cmd["pnpm test:e2e"] --> build["build @jobs/shared"]
  build --> vitest["Vitest — one file at a time"]

  subgraph setup["Setup for the current file"]
    vitest --> containers["start Testcontainers:<br/>Postgres and/or RabbitMQ"]
    containers --> migrations["apply db/migrations<br/>(Postgres tests)"]
    containers --> api["start API<br/>in-process or real entrypoint"]
    containers --> worker["start worker<br/>in-process or real entrypoint"]
    migrations --> api
    migrations --> worker
  end

  subgraph run["Test"]
    api --> assertions["drive HTTP / SQL / AMQP<br/>and assert outcomes"]
    worker --> assertions
  end

  assertions --> teardown["teardown: worker/API → pools → containers"]
```

The test names are the contract: lease handling, queue persistence, publisher
recovery, retry/dead-letter behavior, and real entrypoint startup. Read the file
when you need the exact assertions.

## Gotchas

- Testcontainers assigns a new host port after `rabbitmq.restart()`; the queue
  persistence test rebuilds the AMQP URL.
- Retry delays are real. The full-stack test waits twice for the 10-second TTL,
  so a slow run is normal.
- RabbitMQ and Postgres credentials are random per run. Do not look for fixed
  logins in logs or on the management UI.
