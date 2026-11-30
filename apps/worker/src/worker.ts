import { declareQueues, JobMessage, QUEUES } from "@jobs/shared";
import { connect, type Channel, type ChannelModel, type ConsumeMessage } from "amqplib";
import { Pool } from "pg";

type JobHandlers = {
  [Type in JobMessage["type"]]?: (
    job: Extract<JobMessage, { type: Type }>,
    pool: Pool,
  ) => Promise<void>;
};

interface WorkerOptions {
  databaseUrl?: string;
  rabbitMqUrl?: string;
  signal: AbortSignal;
  handlers?: JobHandlers;
}

export class MissingJobHandlerError extends Error {
  constructor(type: JobMessage["type"]) {
    super(`No handler registered for job type "${type}". Job requeued.`);
  }
}

function parseJob(message: ConsumeMessage) {
  try {
    return JobMessage.safeParse(JSON.parse(message.content.toString("utf8")));
  } catch {
    return undefined;
  }
}

async function consumeJob(
  channel: Channel,
  message: ConsumeMessage,
  pool: Pool,
  handlers: JobHandlers,
): Promise<void> {
  const parsed = parseJob(message);
  if (!parsed?.success) {
    console.warn("Rejecting invalid job message");
    channel.nack(message, false, false);
    return;
  }

  const job = parsed.data;
  console.info("Received job", { jobId: job.jobId, type: job.type, attempt: job.attempt });

  const processing =
    job.type === "sum" ? handlers.sum?.(job, pool) : handlers.csv_stats?.(job, pool);
  if (processing) {
    await processing;
    channel.ack(message);
    return;
  }

  // With prefetch(1), the unacknowledged delivery occupies the only slot until cancellation.
  await channel.cancel(message.fields.consumerTag);
  channel.nack(message, false, true);
  throw new MissingJobHandlerError(job.type);
}

export async function runWorker({
  databaseUrl,
  rabbitMqUrl,
  signal,
  handlers = {},
}: WorkerOptions): Promise<void> {
  if (!databaseUrl || !rabbitMqUrl) {
    throw new Error("DATABASE_URL and RabbitMQ credentials are required");
  }

  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 });
  const stop = Promise.withResolvers<Error | undefined>();
  const onAbort = () => stop.resolve(undefined);
  const fail = (reason: string) => stop.resolve(new Error(reason));
  const onDatabaseError = () => fail("PostgreSQL connection error");
  let connection: ChannelModel | undefined;
  let connectionClosed = false;
  let closing = false;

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
    connection.on("error", () => fail("RabbitMQ connection error"));
    connection.on("close", () => {
      connectionClosed = true;
      if (!closing) {
        fail("RabbitMQ connection closed");
      }
    });
    if (signal.aborted) {
      return;
    }

    const channel = await connection.createChannel();
    channel.on("error", () => fail("RabbitMQ channel error"));
    channel.on("close", () => {
      if (!closing) {
        fail("RabbitMQ channel closed");
      }
    });
    await declareQueues(channel);
    await channel.prefetch(1);
    if (signal.aborted) {
      return;
    }
    await channel.consume(
      QUEUES.JOBS,
      (message) => {
        if (message === null) {
          fail("RabbitMQ cancelled the job consumer");
          return;
        }

        if (!closing && !signal.aborted) {
          void consumeJob(channel, message, pool, handlers).catch((error: unknown) => {
            if (error instanceof MissingJobHandlerError) {
              stop.resolve(error);
            } else {
              fail("Job message handling failed");
            }
          });
        }
      },
      { noAck: false },
    );

    const failure = await stop.promise;
    if (failure) {
      throw failure;
    }
  } finally {
    closing = true;
    signal.removeEventListener("abort", onAbort);
    try {
      if (connection && !connectionClosed) {
        await connection.close();
      }
    } finally {
      await pool.end();
    }
  }
}
