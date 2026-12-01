import { declareQueues, failPendingPublishes, JobMessage, publishJob, QUEUES } from "@jobs/shared";
import { connect, type ChannelModel, type ConfirmChannel, type ConsumeMessage } from "amqplib";
import { Pool } from "pg";

const MAX_JOB_ATTEMPTS = 3;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;

type JobHandlers = {
  [Type in JobMessage["type"]]?: (
    job: Extract<JobMessage, { type: Type }>,
    pool: Pool,
  ) => Promise<void | { sum: number }>;
};

interface WorkerOptions {
  databaseUrl?: string;
  rabbitMqUrl?: string;
  signal: AbortSignal;
  handlers?: JobHandlers;
  shutdownTimeoutMs?: number;
}

export class MissingJobHandlerError extends Error {
  constructor(type: JobMessage["type"]) {
    super(`No handler registered for job type "${type}". Job requeued.`);
  }
}

export class WorkerShutdownError extends Error {
  constructor(
    message: string,
    readonly forceExit = false,
  ) {
    super(message);
  }
}

function parseJob(message: ConsumeMessage) {
  try {
    return JobMessage.safeParse(JSON.parse(message.content.toString("utf8")));
  } catch {
    return undefined;
  }
}

export function processSumJob(job: Extract<JobMessage, { type: "sum" }>): { sum: number } {
  const sum = job.payload.numbers.reduce((total, number) => total + number, 0);
  if (!Number.isFinite(sum)) {
    throw new Error("Sum job result is not finite");
  }
  return { sum };
}

async function withShutdownTimeout(
  operation: Promise<void>,
  timeoutMs: number,
  stage: "draining the consumer" | "closing connections",
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new WorkerShutdownError(
              `Worker shutdown timed out after ${timeoutMs} ms while ${stage}`,
              true,
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function consumeJob(
  channel: ConfirmChannel,
  message: ConsumeMessage,
  pool: Pool,
  handlers: JobHandlers,
  cancelConsumer: (tag: string) => Promise<unknown>,
  canSettle: () => boolean,
): Promise<void> {
  const parsed = parseJob(message);
  if (!parsed?.success) {
    console.warn("Rejecting invalid job message");
    channel.nack(message, false, false);
    return;
  }

  const job = parsed.data;
  console.info("Received job", { jobId: job.jobId, type: job.type, attempt: job.attempt });

  const { csv_stats: csvStats } = handlers;
  const processJob =
    job.type === "sum"
      ? () => (handlers.sum ? handlers.sum(job, pool) : processSumJob(job))
      : csvStats && (() => csvStats(job, pool));
  if (!processJob) {
    // The unacknowledged delivery occupies the only prefetch slot until cancellation.
    await cancelConsumer(message.fields.consumerTag);
    if (canSettle()) {
      channel.nack(message, false, true);
      throw new MissingJobHandlerError(job.type);
    }
    return;
  }

  try {
    await processJob();
  } catch {
    if (!canSettle()) {
      return;
    }
    const retry = job.attempt < MAX_JOB_ATTEMPTS;
    const queue = retry ? QUEUES.RETRY : QUEUES.DEAD;
    console.warn("Job handler failed", { jobId: job.jobId, attempt: job.attempt, queue });
    await publishJob(channel, queue, retry ? { ...job, attempt: job.attempt + 1 } : job, {
      mandatory: true,
    });
  }

  if (canSettle()) {
    channel.ack(message);
  }
}

export async function runWorker({
  databaseUrl,
  rabbitMqUrl,
  signal,
  handlers = {},
  shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
}: WorkerOptions): Promise<void> {
  if (!databaseUrl || !rabbitMqUrl) {
    throw new Error("DATABASE_URL and RabbitMQ credentials are required");
  }
  if (
    !Number.isInteger(shutdownTimeoutMs) ||
    shutdownTimeoutMs < 1 ||
    shutdownTimeoutMs > 2 ** 31 - 1
  ) {
    throw new WorkerShutdownError(
      "WORKER_SHUTDOWN_TIMEOUT_MS must be an integer between 1 and 2147483647",
    );
  }

  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 });
  const stop = Promise.withResolvers<void>();
  const onAbort = () => stop.resolve();
  let failure: Error | undefined;
  const fail = (error: Error) => {
    failure ??= error;
    stop.resolve();
  };
  const onDatabaseError = () => fail(new Error("PostgreSQL connection error"));
  let connection: ChannelModel | undefined;
  let connectionClosed = false;
  let channelClosed = false;
  let activeJob: Promise<void> | undefined;
  let closing = false;
  let settling = true;
  let drainTimeout: WorkerShutdownError | undefined;

  pool.on("error", onDatabaseError);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal.aborted) {
      return;
    }
    await pool.query("SELECT 1");
    if (signal.aborted) {
      return;
    }
    connection = await connect(rabbitMqUrl, { timeout: 5_000 });
    connection.on("error", () => fail(new Error("RabbitMQ connection error")));
    connection.on("close", () => {
      connectionClosed = true;
      if (!closing) {
        fail(new Error("RabbitMQ connection closed"));
      }
    });
    if (signal.aborted) {
      return;
    }

    const channel = await connection.createConfirmChannel();
    channel.on("return", () => {
      // Prefetch(1) allows only one pending publication on this channel.
      failPendingPublishes(channel, new Error("RabbitMQ could not route the failed job"));
    });
    channel.on("error", () => fail(new Error("RabbitMQ channel error")));
    channel.on("close", () => {
      channelClosed = true;
      if (!closing) {
        fail(new Error("RabbitMQ channel closed"));
      }
    });
    await declareQueues(channel);
    await channel.prefetch(1);
    if (signal.aborted) {
      return;
    }
    let cancellation: ReturnType<typeof channel.cancel> | undefined;
    let brokerCancelled = false;
    const cancelConsumer = (tag: string) => (cancellation ??= channel.cancel(tag));
    const { consumerTag } = await channel.consume(
      QUEUES.JOBS,
      (message) => {
        if (message === null) {
          brokerCancelled = true;
          if (!closing) {
            fail(new Error("RabbitMQ cancelled the job consumer"));
          }
          return;
        }

        if (!closing && !signal.aborted && !failure) {
          activeJob = consumeJob(
            channel,
            message,
            pool,
            handlers,
            cancelConsumer,
            () => settling && !channelClosed && !connectionClosed,
          ).catch((error: unknown) => {
            fail(
              error instanceof MissingJobHandlerError
                ? error
                : new Error("Job message handling failed", { cause: error }),
            );
          });
        }
      },
      { noAck: false },
    );
    await stop.promise;
    closing = true;
    const drain = async () => {
      try {
        if (!brokerCancelled && !channelClosed && !connectionClosed) {
          await cancelConsumer(consumerTag);
        }
      } finally {
        await activeJob;
        if (settling && !channelClosed && !connectionClosed) {
          // Close on the delivery channel so its acknowledgments reach RabbitMQ first.
          await channel.close();
        }
      }
    };
    try {
      await withShutdownTimeout(drain(), shutdownTimeoutMs, "draining the consumer");
    } catch (error) {
      if (error instanceof WorkerShutdownError) {
        drainTimeout = error;
        throw error;
      }
      throw failure ?? error;
    }
    if (failure) {
      throw failure;
    }
  } finally {
    closing = true;
    settling = false;
    signal.removeEventListener("abort", onAbort);
    const closeBroker = async () => {
      if (connection && !connectionClosed) {
        await connection.close();
      }
    };
    const closeResources = async () => {
      const results = await Promise.allSettled([closeBroker(), pool.end()]);
      for (const result of results) {
        if (result.status === "rejected") {
          throw result.reason;
        }
      }
    };
    await withShutdownTimeout(closeResources(), shutdownTimeoutMs, "closing connections").catch(
      (error: unknown) => {
        if (!drainTimeout) {
          throw error;
        }
      },
    );
  }
}
