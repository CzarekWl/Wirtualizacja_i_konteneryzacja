import process from "node:process";
import { pathToFileURL } from "node:url";
import { processCsvStatsJob } from "./csv-stats.js";
import { MissingJobHandlerError, runWorker, WorkerShutdownError } from "./worker.js";

export { SHARED_PACKAGE_NAME } from "@jobs/shared";

export const SERVICE_NAME = "@jobs/worker";

export async function main(): Promise<void> {
  const { DATABASE_URL, RABBITMQ_URL, RABBITMQ_USER, RABBITMQ_PASSWORD } = process.env;
  const rabbitMqUrl =
    RABBITMQ_URL ??
    (RABBITMQ_USER && RABBITMQ_PASSWORD
      ? `amqp://${encodeURIComponent(RABBITMQ_USER)}:${encodeURIComponent(RABBITMQ_PASSWORD)}@localhost:5672`
      : undefined);

  if (!DATABASE_URL || !rabbitMqUrl) {
    console.error(
      "Set DATABASE_URL and either RABBITMQ_URL or RABBITMQ_USER and RABBITMQ_PASSWORD",
    );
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
      databaseUrl: DATABASE_URL,
      rabbitMqUrl,
      signal: shutdown.signal,
      handlers: { csv_stats: processCsvStatsJob },
      shutdownTimeoutMs: timeout === undefined ? undefined : Number(timeout),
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
