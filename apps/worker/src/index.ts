import process from "node:process";
import { pathToFileURL } from "node:url";
import { JobsSecretsFileError, resolveConnectionUrls } from "@jobs/shared";
import { processCsvStatsJob } from "./csv-stats.js";
import { parseMetricsPort } from "./metrics.js";
import { MissingJobHandlerError, runWorker, WorkerShutdownError } from "./worker.js";

export { SHARED_PACKAGE_NAME } from "@jobs/shared";

export const SERVICE_NAME = "@jobs/worker";

export async function main(): Promise<void> {
  let databaseUrl: string | undefined;
  let rabbitMqUrl: string | undefined;
  try {
    ({ databaseUrl, rabbitMqUrl } = resolveConnectionUrls(process.env));
  } catch (error) {
    console.error(
      error instanceof JobsSecretsFileError ? error.message : "Failed to load credentials",
    );
    process.exitCode = 1;
    return;
  }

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
