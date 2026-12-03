import { declareQueues, QUEUES } from "@jobs/shared";
import { connect, type Channel } from "amqplib";
import { vi } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { createPool } from "../../apps/api/src/database.js";
import { createRabbitPublisher } from "../../apps/api/src/rabbitmq.js";
import { processCsvStatsJob } from "../../apps/worker/src/csv-stats.js";
import { runWorker } from "../../apps/worker/src/worker.js";
import { DEFAULT_WAIT_TIMEOUT_MS, POLL_INTERVAL_MS, startApi } from "./api.js";
import { createRabbitMqCredentials, rabbitMqUrl, startPostgresAndRabbitMq } from "./containers.js";
import { applyMigrations } from "./database.js";

export interface E2EStack {
  baseUrl: string;
  channel: Channel;
  close(): Promise<void>;
}

export async function startStack(): Promise<E2EStack> {
  // Starts the real API app and an in-process worker against fresh containers.
  const credentials = createRabbitMqCredentials();
  const { postgres, rabbitmq } = await startPostgresAndRabbitMq(credentials);
  const databaseUrl = postgres.getConnectionUri();
  const amqpUrl = rabbitMqUrl(credentials, rabbitmq);
  // Unshift keeps teardown in reverse creation order.
  const cleanups: Array<() => Promise<unknown>> = [];
  let workerAbort: AbortController | undefined;
  let workerDone: Promise<void> | undefined;

  const close = async (): Promise<void> => {
    const failures: unknown[] = [];
    workerAbort?.abort();
    try {
      await workerDone;
    } catch (error) {
      failures.push(error);
    }
    for (const cleanup of cleanups.splice(0)) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    const stopped = await Promise.allSettled([postgres.stop(), rabbitmq.stop()]);
    for (const result of stopped) {
      if (result.status === "rejected") {
        failures.push(result.reason);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "Failed to close the e2e stack");
    }
  };

  try {
    const pool = createPool(databaseUrl);
    cleanups.unshift(() => pool.end());
    await applyMigrations(pool);

    const publisher = createRabbitPublisher(amqpUrl);
    cleanups.unshift(() => publisher.close());

    const api = await startApi(createApp(pool, publisher));
    cleanups.unshift(() => api.close());

    const connection = await connect(amqpUrl);
    cleanups.unshift(() => connection.close());

    const channel = await connection.createChannel();
    cleanups.unshift(() => channel.close());
    await declareQueues(channel);

    workerAbort = new AbortController();
    let workerError: unknown;
    let workerFailed = false;
    workerDone = runWorker({
      databaseUrl,
      rabbitMqUrl: amqpUrl,
      signal: workerAbort.signal,
      // Mirror production handler registration so CSV jobs behave the same.
      handlers: { csv_stats: processCsvStatsJob },
    }).catch((error: unknown) => {
      workerError = error;
      workerFailed = true;
    });

    // Wait until the worker is attached before posting jobs.
    await vi.waitFor(
      async () => {
        if (workerFailed) {
          throw new Error("Worker failed during startup", { cause: workerError });
        }
        const { consumerCount } = await channel
          .checkQueue(QUEUES.JOBS)
          .catch(() => ({ consumerCount: 0 }));
        if (consumerCount !== 1) {
          throw new Error("Worker is not consuming jobs yet");
        }
      },
      { timeout: DEFAULT_WAIT_TIMEOUT_MS, interval: POLL_INTERVAL_MS },
    );

    return { baseUrl: api.baseUrl, channel, close };
  } catch (error) {
    try {
      await close();
    } catch (closeError) {
      throw new AggregateError([error, closeError], "E2E stack startup and cleanup failed", {
        cause: closeError,
      });
    }
    throw error;
  }
}
