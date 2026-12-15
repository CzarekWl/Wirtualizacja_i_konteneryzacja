import process from "node:process";
import { pathToFileURL } from "node:url";
import { buildDatabaseUrl, buildRabbitMqUrl } from "@jobs/shared";
import { processCsvStatsJob } from "./csv-stats.js";
import { parseMetricsPort } from "./metrics.js";
import { MissingJobHandlerError, runWorker, WorkerShutdownError } from "./worker.js";

export { SHARED_PACKAGE_NAME } from "@jobs/shared";

export const SERVICE_NAME = "@jobs/worker";

export async function main(): Promise<void> {
  const databaseUrl =
    process.env.DATABASE_URL ||
    buildDatabaseUrl({
      host: process.env.POSTGRES_HOST,
      port: process.env.POSTGRES_PORT,
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
      database: process.env.POSTGRES_DB,
    });
  const rabbitMqUrl =
    process.env.RABBITMQ_URL ||
    buildRabbitMqUrl({
      host: process.env.RABBITMQ_HOST,
      port: process.env.RABBITMQ_PORT,
      user: process.env.RABBITMQ_USER,
      password: process.env.RABBITMQ_PASSWORD,
    });

  if (!databaseUrl || !rabbitMqUrl) {
    console.error(
      "Set DATABASE_URL or POSTGRES_USER, POSTGRES_PASSWORD, and POSTGRES_DB; set RABBITMQ_URL or RABBITMQ_USER and RABBITMQ_PASSWORD",
    );
    process.exitCode = 1;
    return;
  }

  let metricsPort: number | undefined;
  try {
    metricsPort = parseMetricsPort(process.env.METRICS_PORT);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid METRICS_PORT");
    process.exitCode = 1;
    return;
  }

  const shutdown = new AbortController();
  const onSignal = () => shutdown.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const timeout = process.env.WORKER_SHUTDOWN_TIMEOUT_MS;
    await runWorker({
      databaseUrl,
      rabbitMqUrl,
      signal: shutdown.signal,
      handlers: { csv_stats: processCsvStatsJob },
      shutdownTimeoutMs: timeout === undefined ? undefined : Number(timeout),
      metricsPort,
    });
  } catch (error) {
    console.error(
      error instanceof MissingJobHandlerError || error instanceof WorkerShutdownError
        ? error.message
        : "Worker stopped after a connection, initialization, or message handling failure",
    );
    process.exitCode = 1;
    if (error instanceof WorkerShutdownError && error.forceExit) {
      process.exit(1);
    }
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
