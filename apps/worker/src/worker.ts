import { declareQueues, failPendingPublishes, JobMessage, publishJob, QUEUES } from "@jobs/shared";
import { connect, type ChannelModel, type ConfirmChannel, type ConsumeMessage } from "amqplib";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { Pool } from "pg";
import type { CsvStatsResult } from "./csv-stats.js";
import { createWorkerMetrics, startMetricsServer, type WorkerMetrics } from "./metrics.js";

const MAX_JOB_ATTEMPTS = 3;
const JOB_LEASE_DURATION_MS = 5 * 60_000;
const JOB_LEASE_RENEWAL_INTERVAL_MS = JOB_LEASE_DURATION_MS / 3;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;

type JobResult = { sum: number } | CsvStatsResult;

type JobHandlers = {
  [Type in JobMessage["type"]]?: (
    job: Extract<JobMessage, { type: Type }>,
    pool: Pool,
  ) => JobResult | Promise<void | JobResult>;
};

interface WorkerOptions {
  databaseUrl?: string;
  rabbitMqUrl?: string;
  signal: AbortSignal;
  handlers?: JobHandlers;
  shutdownTimeoutMs?: number;
  metricsPort?: number;
  metrics?: WorkerMetrics;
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

interface JobLease {
  attempts: number;
  owner: string;
}

interface StoredJob {
  id: string;
  type: JobMessage["type"];
  payload: JobMessage["payload"];
  status: string;
  attempts: number;
  error: string | null;
  lease_active: boolean;
}

export async function claimJob(pool: Pool, jobId: string): Promise<JobLease | undefined> {
  const owner = randomUUID();
  const { rows } = await pool.query<{ attempts: number; lease_owner: string }>(
    `UPDATE jobs
     SET status = 'processing', lease_owner = $2,
         lease_expires_at = now() + ($3 * interval '1 millisecond'),
         attempts = attempts + 1, started_at = now(), error = NULL
     WHERE id = $1 AND attempts < $4
       AND (status = 'pending'
            OR (status = 'processing'
                AND (lease_expires_at IS NULL OR lease_expires_at <= now())))
     RETURNING attempts, lease_owner`,
    [jobId, owner, JOB_LEASE_DURATION_MS, MAX_JOB_ATTEMPTS],
  );
  const claimed = rows[0];
  return claimed ? { attempts: claimed.attempts, owner: claimed.lease_owner } : undefined;
}

async function renewJobLease(pool: Pool, jobId: string, owner: string): Promise<boolean> {
  const { rows } = await pool.query(
    `UPDATE jobs
     SET lease_expires_at = now() + ($3 * interval '1 millisecond')
     WHERE id = $1 AND status = 'processing' AND lease_owner = $2
       AND lease_expires_at > now()
     RETURNING id`,
    [jobId, owner, JOB_LEASE_DURATION_MS],
  );
  return rows.length > 0;
}

async function readStoredJob(pool: Pool, jobId: string): Promise<StoredJob | undefined> {
  const { rows } = await pool.query<StoredJob>(
    `SELECT id, type, payload, status, attempts, error,
            COALESCE(lease_expires_at > now(), false) AS lease_active
     FROM jobs WHERE id = $1`,
    [jobId],
  );
  return rows[0];
}

function messageFromStoredJob(job: StoredJob): JobMessage {
  return JobMessage.parse({
    version: 1,
    jobId: job.id,
    attempt: Math.max(1, job.attempts),
    type: job.type,
    payload: job.payload,
  });
}

async function deferMessage(
  channel: ConfirmChannel,
  message: ConsumeMessage,
  job: JobMessage,
  canSettle: () => boolean,
): Promise<void> {
  if (!canSettle()) {
    return;
  }
  await publishJob(channel, QUEUES.RETRY, job, { mandatory: true });
  if (canSettle()) {
    channel.ack(message);
  }
}

async function claimDeadLetterLease(
  pool: Pool,
  jobId: string,
): Promise<{ job: StoredJob; owner: string } | undefined> {
  const owner = randomUUID();
  const { rows } = await pool.query<StoredJob & { lease_owner: string }>(
    `UPDATE jobs
     SET lease_owner = $2,
         lease_expires_at = now() + ($3 * interval '1 millisecond')
     WHERE id = $1 AND status = 'dead_letter_pending'
       AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= now())
     RETURNING id, type, payload, status, attempts, error, true AS lease_active, lease_owner`,
    [jobId, owner, JOB_LEASE_DURATION_MS],
  );
  const claimed = rows[0];
  return claimed ? { job: claimed, owner: claimed.lease_owner } : undefined;
}

function startLeaseRenewal(
  pool: Pool,
  jobId: string,
  owner: string,
): () => Promise<{ lost: boolean; error: unknown }> {
  let lost = false;
  let error: unknown;
  let renewal = Promise.resolve();
  const timer = setInterval(() => {
    renewal = renewal
      .then(async () => {
        if (!lost && !(await renewJobLease(pool, jobId, owner))) {
          lost = true;
        }
      })
      .catch((renewalError: unknown) => {
        error ??= renewalError;
      });
  }, JOB_LEASE_RENEWAL_INTERVAL_MS);

  return async () => {
    clearInterval(timer);
    await renewal;
    return { lost, error };
  };
}

async function publishDeadLetter(
  channel: ConfirmChannel,
  message: ConsumeMessage,
  pool: Pool,
  jobId: string,
  canSettle: () => boolean,
  metrics?: WorkerMetrics,
): Promise<boolean> {
  if (!canSettle()) {
    return false;
  }
  const claim = await claimDeadLetterLease(pool, jobId);
  if (!claim) {
    const stored = await readStoredJob(pool, jobId);
    if (!stored || stored.status === "failed" || stored.status === "completed") {
      if (canSettle()) {
        channel.ack(message);
      }
      return false;
    }
    if (stored.status === "dead_letter_pending" || stored.status === "processing") {
      await deferMessage(channel, message, messageFromStoredJob(stored), canSettle);
    } else if (canSettle()) {
      channel.ack(message);
    }
    return false;
  }

  const deadLetter = messageFromStoredJob(claim.job);
  try {
    await publishJob(channel, QUEUES.DEAD, deadLetter, { mandatory: true });
  } catch {
    console.warn("Dead-letter publication failed", { jobId });
    await pool.query(
      `UPDATE jobs
       SET lease_owner = NULL, lease_expires_at = NULL
       WHERE id = $1 AND status = 'dead_letter_pending' AND lease_owner = $2`,
      [jobId, claim.owner],
    );
    await deferMessage(channel, message, deadLetter, canSettle);
    return false;
  }

  const { rows } = await pool.query(
    `UPDATE jobs
     SET status = 'failed', lease_owner = NULL, lease_expires_at = NULL, finished_at = now()
     WHERE id = $1 AND status = 'dead_letter_pending' AND lease_owner = $2
     RETURNING id`,
    [jobId, claim.owner],
  );
  if (rows.length === 0) {
    throw new Error(`Job ${jobId} could not be marked failed after dead-letter publication`);
  }
  metrics?.jobsProcessed.inc({ type: claim.job.type, outcome: "dead_lettered" });
  metrics?.jobDeadLetters.inc({ type: claim.job.type });
  if (canSettle()) {
    channel.ack(message);
  }
  return true;
}

async function moveExhaustedJobToDeadLetterPending(pool: Pool, jobId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `UPDATE jobs
     SET status = 'dead_letter_pending', lease_owner = NULL, lease_expires_at = NULL
     WHERE id = $1 AND attempts >= $2
       AND (status = 'pending'
            OR (status = 'processing'
                AND (lease_expires_at IS NULL OR lease_expires_at <= now())))
     RETURNING id`,
    [jobId, MAX_JOB_ATTEMPTS],
  );
  return rows.length > 0;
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
  metrics?: WorkerMetrics,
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
    const stored = await readStoredJob(pool, job.jobId);
    if (stored?.status === "dead_letter_pending") {
      await publishDeadLetter(channel, message, pool, job.jobId, canSettle, metrics);
      return;
    }
    // The unacknowledged delivery occupies the only prefetch slot until cancellation.
    await cancelConsumer(message.fields.consumerTag);
    if (canSettle()) {
      channel.nack(message, false, true);
      throw new MissingJobHandlerError(job.type);
    }
    return;
  }

  let lease = await claimJob(pool, job.jobId);
  if (!lease) {
    let stored = await readStoredJob(pool, job.jobId);
    if (
      stored &&
      stored.attempts >= MAX_JOB_ATTEMPTS &&
      (stored.status === "pending" || (stored.status === "processing" && !stored.lease_active))
    ) {
      await moveExhaustedJobToDeadLetterPending(pool, job.jobId);
      stored = await readStoredJob(pool, job.jobId);
    }
    if (
      stored?.status === "processing" &&
      !stored.lease_active &&
      stored.attempts < MAX_JOB_ATTEMPTS
    ) {
      lease = await claimJob(pool, job.jobId);
      if (!lease) {
        stored = await readStoredJob(pool, job.jobId);
      }
    }
    if (!lease) {
      if (
        stored &&
        stored.attempts >= MAX_JOB_ATTEMPTS &&
        (stored.status === "pending" || (stored.status === "processing" && !stored.lease_active))
      ) {
        await moveExhaustedJobToDeadLetterPending(pool, job.jobId);
        stored = await readStoredJob(pool, job.jobId);
      }
      if (stored?.status === "dead_letter_pending") {
        await publishDeadLetter(channel, message, pool, job.jobId, canSettle, metrics);
      } else if (
        stored?.status === "processing" &&
        (stored.lease_active || stored.attempts < MAX_JOB_ATTEMPTS)
      ) {
        await deferMessage(channel, message, messageFromStoredJob(stored), canSettle);
      } else if (stored?.status === "pending" && stored.attempts < MAX_JOB_ATTEMPTS) {
        await deferMessage(channel, message, messageFromStoredJob(stored), canSettle);
      } else if (canSettle()) {
        channel.ack(message);
      }
      return;
    }
  }

  const { attempts: attempt, owner } = lease;
  const stopRenewal = startLeaseRenewal(pool, job.jobId, owner);
  const startedAt = process.hrtime.bigint();
  let result: void | JobResult = undefined;
  let processingError: unknown;
  let processingFailed = false;
  try {
    // TEST-4: hold only the first claimed delivery, before result storage and ACK.
    if (
      process.env.WORKER_FAILURE_TEST === "true" &&
      attempt === 1 &&
      job.type === "csv_stats" &&
      /^value,run\n42,TEST-4-[a-f0-9]{32}$/.test(job.payload.csv)
    ) {
      console.info(`TEST-4 processing ${job.jobId}`);
      await new Promise<void>((resolve) => setTimeout(resolve, 90_000));
    }
    result = await processJob();
  } catch (error) {
    processingError = error;
    processingFailed = true;
  }
  const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
  const renewal = await stopRenewal();
  if (renewal.lost) {
    await deferMessage(channel, message, job, canSettle);
    return;
  }
  if (renewal.error !== undefined) {
    console.warn("Lease renewal query failed", { jobId: job.jobId, error: renewal.error });
  }

  if (!processingFailed) {
    try {
      const { rows: completedRows } = await pool.query(
        `UPDATE jobs
         SET status = 'completed', result = $2::jsonb, error = NULL,
             lease_owner = NULL, lease_expires_at = NULL, finished_at = now()
         WHERE id = $1 AND status = 'processing' AND lease_owner = $3
           AND lease_expires_at > now()
         RETURNING id`,
        [job.jobId, result === undefined ? null : JSON.stringify(result), owner],
      );
      if (completedRows.length === 0) {
        await deferMessage(channel, message, job, canSettle);
        return;
      }
      console.info(`Completed job ${job.jobId}`);
      metrics?.jobsProcessed.inc({ type: job.type, outcome: "completed" });
      metrics?.jobProcessingDuration.observe(
        { type: job.type, outcome: "completed" },
        durationSeconds,
      );
      if (canSettle()) {
        channel.ack(message);
      }
      return;
    } catch (error) {
      processingError = error;
    }
  }

  const retry = attempt < MAX_JOB_ATTEMPTS;
  const errorMessage =
    processingError instanceof Error ? processingError.message : String(processingError);
  console.warn("Job handler failed", {
    jobId: job.jobId,
    attempt,
    queue: retry ? QUEUES.RETRY : QUEUES.DEAD,
  });

  if (retry) {
    const { rows } = await pool.query(
      `UPDATE jobs
       SET status = 'pending', error = $2, lease_owner = NULL, lease_expires_at = NULL
       WHERE id = $1 AND status = 'processing' AND lease_owner = $3 AND attempts = $4
         AND lease_expires_at > now()
       RETURNING id`,
      [job.jobId, errorMessage, owner, attempt],
    );
    if (rows.length === 0) {
      await deferMessage(channel, message, job, canSettle);
      return;
    }
    if (!canSettle()) {
      return;
    }
    await publishJob(channel, QUEUES.RETRY, { ...job, attempt: attempt + 1 }, { mandatory: true });
    metrics?.jobRetries.inc({ type: job.type });
    metrics?.jobProcessingDuration.observe({ type: job.type, outcome: "retried" }, durationSeconds);
  } else {
    const { rows } = await pool.query(
      `UPDATE jobs
       SET status = 'dead_letter_pending', error = $2,
           lease_owner = NULL, lease_expires_at = NULL
       WHERE id = $1 AND status = 'processing' AND lease_owner = $3 AND attempts = $4
         AND lease_expires_at > now()
       RETURNING id`,
      [job.jobId, errorMessage, owner, attempt],
    );
    if (rows.length === 0) {
      await deferMessage(channel, message, job, canSettle);
      return;
    }
    if (!canSettle()) {
      return;
    }
    if (await publishDeadLetter(channel, message, pool, job.jobId, canSettle, metrics)) {
      metrics?.jobProcessingDuration.observe(
        { type: job.type, outcome: "dead_lettered" },
        durationSeconds,
      );
    }
    return;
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
  metricsPort,
  metrics = createWorkerMetrics(),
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
  let metricsServer: Server | undefined;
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
    if (metricsPort !== undefined) {
      metricsServer = await startMetricsServer(metricsPort, metrics.register, () =>
        fail(new Error("Metrics server error")),
      );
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
            metrics,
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
      const closeMetrics = () =>
        metricsServer
          ? new Promise<void>((resolve, reject) => {
              metricsServer?.close((error) => (error ? reject(error) : resolve()));
            })
          : Promise.resolve();
      const results = await Promise.allSettled([closeBroker(), pool.end(), closeMetrics()]);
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
