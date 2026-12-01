import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { QUEUES, type JobMessage } from "@jobs/shared";
import { connect, type ConfirmChannel, type ConsumeMessage } from "amqplib";
import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processSumJob, runWorker } from "./worker.js";

vi.mock("amqplib", () => ({ connect: vi.fn() }));
vi.mock("pg", () => ({ Pool: vi.fn() }));

const sumJob: JobMessage = {
  version: 1,
  jobId: "df31c8e3-ed68-42cd-9a10-de0fe6b6d121",
  attempt: 1,
  type: "sum",
  payload: { numbers: [1, 2] },
};

const csvStatsJob: JobMessage = {
  version: 1,
  jobId: "8f798bb8-e68c-4c80-b6a4-fba706ecb4c8",
  attempt: 1,
  type: "csv_stats",
  payload: { csv: "a,b\n1,2" },
};

const pendingConnections: Awaited<ReturnType<typeof connect>>[] = [];

function delivery(content = JSON.stringify(sumJob)): ConsumeMessage {
  return {
    content: Buffer.from(content),
    fields: {
      consumerTag: "worker",
      deliveryTag: 1,
      redelivered: false,
      exchange: "",
      routingKey: QUEUES.JOBS,
    },
    properties: {} as ConsumeMessage["properties"],
  };
}

interface JobDatabaseState {
  status: "pending" | "processing" | "completed" | "failed";
  attempts: number;
  result: string | null;
  error: string | null;
}

function fixture(initial: Partial<JobDatabaseState> & { state?: JobDatabaseState } = {}) {
  const shutdown = new AbortController();
  const state = initial.state ?? {
    status: initial.status ?? "pending",
    attempts: initial.attempts ?? 0,
    result: initial.result ?? null,
    error: initial.error ?? null,
  };
  const pool = Object.assign(new EventEmitter(), {
    query: vi.fn((statement: string, values?: unknown[]) => {
      if (statement === "SELECT 1") {
        return Promise.resolve({});
      }
      if (statement.includes("SET status = 'processing'")) {
        if (state.status !== "pending") {
          return Promise.resolve({ rows: [] });
        }
        state.status = "processing";
        state.attempts += 1;
        state.error = null;
        return Promise.resolve({ rows: [{ attempts: state.attempts }] });
      }
      if (statement.includes("SET status = 'completed'")) {
        if (state.status !== "processing") {
          return Promise.resolve({ rows: [] });
        }
        state.status = "completed";
        state.result = (values?.[1] as string | null) ?? null;
        state.error = null;
        return Promise.resolve({ rows: [{ id: values?.[0] }] });
      }
      if (statement.includes("SET status = 'pending'")) {
        if (state.status !== "processing" || state.attempts !== values?.[2]) {
          return Promise.resolve({ rows: [] });
        }
        state.status = "pending";
        state.error = String(values?.[1]);
        return Promise.resolve({ rows: [{ id: values?.[0] }] });
      }
      if (statement.includes("SET status = 'failed'")) {
        if (state.status !== "processing" || state.attempts !== values?.[2]) {
          return Promise.resolve({ rows: [] });
        }
        state.status = "failed";
        state.error = String(values?.[1]);
        return Promise.resolve({ rows: [{ id: values?.[0] }] });
      }
      throw new Error(`Unexpected SQL in worker test: ${statement}`);
    }),
    end: vi.fn().mockResolvedValue(undefined),
  });
  const ready = Promise.withResolvers<(message: ConsumeMessage | null) => void>();
  const channel = Object.assign(new EventEmitter(), {
    assertQueue: vi.fn<(queue: string) => Promise<object>>().mockResolvedValue({}),
    prefetch: vi.fn().mockResolvedValue({}),
    consume: vi.fn((_queue: string, callback: (message: ConsumeMessage | null) => void) => {
      ready.resolve(callback);
      return Promise.resolve({ consumerTag: "worker" });
    }),
    ack: vi.fn(),
    nack: vi.fn(),
    cancel: vi.fn().mockResolvedValue({}),
    close: vi.fn().mockResolvedValue(undefined),
    sendToQueue: vi.fn<ConfirmChannel["sendToQueue"]>().mockReturnValue(true),
  });
  const connection = Object.assign(new EventEmitter(), {
    createConfirmChannel: vi.fn().mockResolvedValue(channel),
    close: vi.fn().mockResolvedValue(undefined),
  });
  vi.mocked(Pool).mockImplementationOnce(function () {
    return pool as unknown as Pool;
  });
  pendingConnections.push(connection as unknown as Awaited<ReturnType<typeof connect>>);
  const start = (
    handlers?: Parameters<typeof runWorker>[0]["handlers"],
    shutdownTimeoutMs?: number,
  ) =>
    runWorker({
      databaseUrl: "postgresql://localhost/jobs",
      rabbitMqUrl: "amqp://localhost",
      signal: shutdown.signal,
      handlers,
      shutdownTimeoutMs,
    });

  return { shutdown, pool, channel, connection, state, receive: ready.promise, start };
}

function returnNoRowsFor(pool: ReturnType<typeof fixture>["pool"], sql: string): void {
  const originalQuery = pool.query.getMockImplementation();
  if (!originalQuery) {
    throw new Error("Worker test query mock has no implementation");
  }
  pool.query.mockImplementation((statement, values) =>
    statement.includes(sql) ? Promise.resolve({ rows: [] }) : originalQuery(statement, values),
  );
}

beforeEach(() => {
  pendingConnections.length = 0;
  vi.mocked(connect).mockImplementation(() => {
    const connection = pendingConnections.shift();
    if (!connection) {
      throw new Error("No RabbitMQ connection configured in worker test");
    }
    return Promise.resolve(connection);
  });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("worker", () => {
  it.each([
    { numbers: [10, 20, 30], sum: 60 },
    { numbers: [-4, 2.5, 1.5], sum: 0 },
  ])("processes sum jobs with $numbers", ({ numbers, sum }) => {
    expect(processSumJob({ ...sumJob, payload: { numbers } })).toEqual({ sum });
  });

  it("throws when a sum job overflows", () => {
    expect(() => processSumJob({ ...sumJob, payload: { numbers: [1e308, 1e308] } })).toThrow(
      "Sum job result is not finite",
    );
  });

  it("rejects missing database or RabbitMQ configuration", async () => {
    await expect(
      runWorker({
        databaseUrl: undefined,
        rabbitMqUrl: "amqp://localhost",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("DATABASE_URL and RabbitMQ credentials are required");

    await expect(
      runWorker({
        databaseUrl: "postgresql://localhost/jobs",
        rabbitMqUrl: undefined,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("DATABASE_URL and RabbitMQ credentials are required");
  });

  it.each([0, -1, 2 ** 31, 1.5, Number.NaN])(
    "rejects invalid shutdown timeout %s",
    async (shutdownTimeoutMs) => {
      await expect(
        runWorker({
          databaseUrl: "postgresql://localhost/jobs",
          rabbitMqUrl: "amqp://localhost",
          signal: new AbortController().signal,
          shutdownTimeoutMs,
        }),
      ).rejects.toMatchObject({
        message: "WORKER_SHUTDOWN_TIMEOUT_MS must be an integer between 1 and 2147483647",
        forceExit: false,
      });
    },
  );

  it("returns immediately when aborted before startup", async () => {
    const { pool } = fixture();
    const shutdown = new AbortController();
    shutdown.abort();

    await runWorker({
      databaseUrl: "postgresql://localhost/jobs",
      rabbitMqUrl: "amqp://localhost",
      signal: shutdown.signal,
    });

    expect(pool.query).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it("stops after the startup probe if abort occurs during it", async () => {
    const { start, pool, shutdown } = fixture();
    const probe = Promise.withResolvers<object>();
    pool.query.mockReturnValue(probe.promise);

    const running = start();
    await vi.waitFor(() => expect(pool.query).toHaveBeenCalledWith("SELECT 1"));
    shutdown.abort();
    probe.resolve({});
    await running;

    expect(connect).not.toHaveBeenCalled();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("propagates PostgreSQL pool cleanup failures", async () => {
    const { start, receive, shutdown, pool } = fixture();
    pool.end.mockRejectedValue(new Error("database close failed"));
    const running = start();
    await receive;
    shutdown.abort();

    await expect(running).rejects.toThrow("database close failed");
  });

  it("stops if aborted after connecting to RabbitMQ", async () => {
    const { shutdown, pool, connection } = fixture();
    vi.mocked(connect).mockImplementation(() => {
      shutdown.abort();
      return Promise.resolve(connection as unknown as Awaited<ReturnType<typeof connect>>);
    });

    await runWorker({
      databaseUrl: "postgresql://localhost/jobs",
      rabbitMqUrl: "amqp://localhost",
      signal: shutdown.signal,
    });

    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("stops if aborted after queue prefetch configuration", async () => {
    const { start, shutdown, channel, pool, connection } = fixture();
    channel.prefetch.mockImplementation(() => {
      shutdown.abort();
      return Promise.resolve({});
    });

    await start();

    expect(channel.consume).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("cleans up when PostgreSQL emits a connection error", async () => {
    const { start, receive, pool, connection } = fixture();
    const failed = expect(start()).rejects.toThrow("PostgreSQL connection error");
    await receive;
    pool.emit("error", new Error("postgres transport failed"));

    await failed;
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("cleans up when RabbitMQ closes unexpectedly", async () => {
    const { start, receive, connection, pool } = fixture();
    const failed = expect(start()).rejects.toThrow("RabbitMQ connection closed");
    await receive;
    connection.emit("close");

    await failed;
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("cleans up when the RabbitMQ channel closes unexpectedly", async () => {
    const { start, receive, channel, connection, pool } = fixture();
    const failed = expect(start()).rejects.toThrow("RabbitMQ channel closed");
    await receive;
    channel.emit("close");

    await failed;
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("initializes PostgreSQL and RabbitMQ before consuming with prefetch 1", async () => {
    const { start, receive, shutdown, connection, channel, pool } = fixture();
    const running = start();
    await receive;

    expect(Pool).toHaveBeenCalledWith({
      connectionString: "postgresql://localhost/jobs",
      connectionTimeoutMillis: 5_000,
    });
    expect(pool.query).toHaveBeenCalledWith("SELECT 1");
    expect(connect).toHaveBeenCalledWith("amqp://localhost", { timeout: 5_000 });
    expect(pool.query).toHaveBeenCalledBefore(vi.mocked(connect));
    expect(channel.assertQueue.mock.calls.map(([queue]) => queue)).toEqual(Object.values(QUEUES));
    expect(channel.prefetch).toHaveBeenCalledWith(1);
    expect(channel.prefetch).toHaveBeenCalledBefore(channel.consume);
    expect(channel.consume).toHaveBeenCalledWith(QUEUES.JOBS, await receive, { noAck: false });

    shutdown.abort();
    await running;
    expect(channel.cancel).toHaveBeenCalledExactlyOnceWith("worker");
    expect(channel.cancel).toHaveBeenCalledBefore(channel.close);
    expect(channel.close).toHaveBeenCalledBefore(connection.close);
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("rejects malformed messages without requeueing", async () => {
    const { start, receive, shutdown, channel } = fixture();
    const running = start();
    const message = delivery("{secret");
    (await receive)(message);

    expect(channel.nack).toHaveBeenCalledExactlyOnceWith(message, false, false);
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.cancel).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith("Rejecting invalid job message");
    shutdown.abort();
    await running;
  });

  it.each([{ numbers: [] }, { numbers: [10, "20"] }])(
    "rejects sum jobs with invalid numbers %j without requeueing",
    async ({ numbers }) => {
      const { start, receive, shutdown, channel } = fixture();
      const running = start();
      const message = delivery(JSON.stringify({ ...sumJob, payload: { numbers } }));
      (await receive)(message);

      expect(channel.nack).toHaveBeenCalledExactlyOnceWith(message, false, false);
      expect(channel.ack).not.toHaveBeenCalled();
      expect(channel.cancel).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledExactlyOnceWith("Rejecting invalid job message");
      shutdown.abort();
      await running;
    },
  );

  it("processes sum jobs with the built-in handler", async () => {
    const { start, receive, shutdown, channel, state } = fixture();
    const running = start();
    const message = delivery(JSON.stringify({ ...sumJob, payload: { numbers: [10, 20, 30] } }));
    (await receive)(message);

    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(state).toMatchObject({
      status: "completed",
      attempts: 1,
      result: JSON.stringify({ sum: 60 }),
    });
    shutdown.abort();
    await running;
  });

  it("claims a pending job before execution and persists its completed result", async () => {
    const { start, receive, shutdown, channel, pool, state } = fixture();
    const sum = vi.fn(() => {
      expect(state).toMatchObject({ status: "processing", attempts: 1 });
      return Promise.resolve({ sum: 3 });
    });
    const running = start({ sum });
    const message = delivery();
    (await receive)(message);

    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(pool.query.mock.calls[1]?.[0]).toContain("WHERE id = $1 AND status = 'pending'");
    expect(pool.query.mock.calls[1]?.[0]).toContain("attempts = attempts + 1");
    expect(state).toMatchObject({
      status: "completed",
      attempts: 1,
      result: JSON.stringify({ sum: 3 }),
    });
    expect(sum).toHaveBeenCalledOnce();
    shutdown.abort();
    await running;
  });

  it("increments attempts again when a retry starts processing", async () => {
    const { start, receive, shutdown, channel, state } = fixture();
    const sum = vi
      .fn()
      .mockRejectedValueOnce(new Error("first attempt failed"))
      .mockResolvedValueOnce({ sum: 3 });
    const running = start({ sum });
    const onDelivery = await receive;
    const first = delivery();
    onDelivery(first);

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    expect(state).toMatchObject({ status: "pending", attempts: 1 });
    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(first));

    const retry = delivery(JSON.stringify({ ...sumJob, attempt: 2 }));
    onDelivery(retry);
    await vi.waitFor(() => expect(channel.ack).toHaveBeenLastCalledWith(retry));
    expect(sum).toHaveBeenCalledTimes(2);
    expect(state).toMatchObject({ status: "completed", attempts: 2 });
    shutdown.abort();
    await running;
  });

  it.each(["processing", "completed"] as const)(
    "does not execute or increment attempts for a duplicate job in %s state",
    async (status) => {
      const { start, receive, shutdown, channel, state } = fixture({
        status,
        attempts: 1,
        result: status === "completed" ? JSON.stringify({ sum: 3 }) : null,
      });
      const sum = vi.fn().mockResolvedValue({ sum: 999 });
      const running = start({ sum });
      const message = delivery();
      (await receive)(message);

      await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
      expect(sum).not.toHaveBeenCalled();
      expect(state).toMatchObject({
        status,
        attempts: 1,
        result: status === "completed" ? JSON.stringify({ sum: 3 }) : null,
      });
      shutdown.abort();
      await running;
    },
  );

  it("allows only one concurrent worker to claim and execute a pending job", async () => {
    const state: JobDatabaseState = {
      status: "pending",
      attempts: 0,
      result: null,
      error: null,
    };
    const firstWorker = fixture({ state });
    const secondWorker = fixture({ state });
    const processing = Promise.withResolvers<{ sum: number }>();
    const sum = vi.fn(() => processing.promise);
    const firstRunning = firstWorker.start({ sum });
    const secondRunning = secondWorker.start({ sum });
    const firstMessage = delivery();
    const secondMessage = delivery();
    (await firstWorker.receive)(firstMessage);
    (await secondWorker.receive)(secondMessage);

    await vi.waitFor(() => expect(sum).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(secondWorker.channel.ack).toHaveBeenCalledExactlyOnceWith(secondMessage),
    );
    expect(firstWorker.channel.ack).not.toHaveBeenCalled();
    expect(state).toMatchObject({ status: "processing", attempts: 1 });

    processing.resolve({ sum: 3 });
    await vi.waitFor(() =>
      expect(firstWorker.channel.ack).toHaveBeenCalledExactlyOnceWith(firstMessage),
    );
    expect(state).toMatchObject({ status: "completed", attempts: 1 });

    firstWorker.shutdown.abort();
    secondWorker.shutdown.abort();
    await Promise.all([firstRunning, secondRunning]);
  });

  it("does not mark a failed handler as completed and releases it for retry", async () => {
    const { start, receive, shutdown, channel, state } = fixture();
    const running = start({ sum: vi.fn().mockRejectedValue(new Error("handler failed")) });
    const message = delivery();
    (await receive)(message);

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    expect(state).toMatchObject({ status: "pending", attempts: 1, error: "handler failed" });
    expect(channel.ack).not.toHaveBeenCalled();
    expect(state.status).not.toBe("completed");
    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    shutdown.abort();
    await running;
  });

  it("retries when a successful handler cannot persist its completion", async () => {
    const { start, receive, shutdown, channel, pool, state } = fixture();
    returnNoRowsFor(pool, "SET status = 'completed'");
    const running = start({ sum: vi.fn().mockResolvedValue({ sum: 3 }) });
    const message = delivery();
    (await receive)(message);

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    expect(state).toMatchObject({
      status: "pending",
      attempts: 1,
      error: `Job ${sumJob.jobId} could not be marked completed`,
    });
    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    shutdown.abort();
    await running;
  });

  it("surfaces a failed pending-state release instead of publishing a retry", async () => {
    const { start, receive, channel, connection, state, pool } = fixture();
    returnNoRowsFor(pool, "SET status = 'pending'");
    const failed = expect(
      start({ sum: vi.fn().mockRejectedValue(new Error("handler failed")) }),
    ).rejects.toMatchObject({
      message: "Job message handling failed",
      cause: {
        message: `Job ${sumJob.jobId} could not be released for retry`,
        cause: { message: "handler failed" },
      },
    });
    (await receive)(delivery());

    await failed;
    expect(channel.sendToQueue).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
    expect(state).toMatchObject({ status: "processing", attempts: 1 });
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "releases the final failed job after dead-letter publication failure (release missing: %s)",
    async (releaseMissing) => {
      const { start, receive, channel, connection, state, pool } = fixture({ attempts: 2 });
      if (releaseMissing) {
        returnNoRowsFor(pool, "SET status = 'pending'");
      }
      const failed = expect(
        start({ sum: vi.fn().mockRejectedValue(new Error("handler failed")) }),
      ).rejects.toMatchObject({
        message: "Job message handling failed",
        cause: releaseMissing
          ? {
              message: `Job ${sumJob.jobId} could not be released after publication failure`,
              cause: { message: "publish failed" },
            }
          : { message: "publish failed" },
      });
      (await receive)(delivery(JSON.stringify({ ...sumJob, attempt: 3 })));
      await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());

      channel.sendToQueue.mock.calls[0]?.[3]?.(new Error("publish failed"), {});
      await failed;
      expect(channel.sendToQueue).toHaveBeenCalledWith(
        QUEUES.DEAD,
        expect.any(Buffer),
        expect.any(Object),
        expect.any(Function),
      );
      expect(channel.ack).not.toHaveBeenCalled();
      expect(state).toMatchObject({
        status: releaseMissing ? "processing" : "pending",
        attempts: 3,
      });
      expect(connection.close).toHaveBeenCalledOnce();
    },
  );

  it("surfaces a failed database update after dead-letter publication", async () => {
    const { start, receive, channel, connection, state, pool } = fixture({ attempts: 2 });
    returnNoRowsFor(pool, "SET status = 'failed'");
    const failed = expect(
      start({ sum: vi.fn().mockRejectedValue(new Error("handler failed")) }),
    ).rejects.toMatchObject({
      message: "Job message handling failed",
      cause: {
        message: `Job ${sumJob.jobId} could not be marked failed`,
        cause: { message: "handler failed" },
      },
    });
    (await receive)(delivery(JSON.stringify({ ...sumJob, attempt: 3 })));
    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());

    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await failed;
    expect(state).toMatchObject({ status: "processing", attempts: 3 });
    expect(channel.ack).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("routes sum overflow through failure handling instead of acknowledging success", async () => {
    const { start, receive, shutdown, channel } = fixture();
    const running = start();
    const overflowJob = { ...sumJob, payload: { numbers: [1e308, 1e308] } };
    const message = delivery(JSON.stringify(overflowJob));
    (await receive)(message);

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    expect(channel.sendToQueue).toHaveBeenCalledExactlyOnceWith(
      QUEUES.RETRY,
      expect.any(Buffer),
      { contentType: "application/json", persistent: true, mandatory: true },
      expect.any(Function),
    );
    const [, content] = channel.sendToQueue.mock.calls[0];
    expect(JSON.parse(content.toString("utf8"))).toEqual({ ...overflowJob, attempt: 2 });
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();

    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    shutdown.abort();
    await running;
  });

  it("cancels consumption, requeues a job with no handler, and shuts down with an error", async () => {
    const { start, receive, channel, connection, pool } = fixture();
    const cancelled = Promise.withResolvers<void>();
    channel.cancel.mockReturnValue(cancelled.promise);
    const failed = expect(start()).rejects.toThrow(
      'No handler registered for job type "csv_stats". Job requeued.',
    );
    const message = delivery(JSON.stringify(csvStatsJob));
    (await receive)(message);

    expect(channel.cancel).toHaveBeenCalledExactlyOnceWith("worker");
    expect(channel.nack).not.toHaveBeenCalled();
    expect(connection.close).not.toHaveBeenCalled();
    cancelled.resolve();
    await failed;
    expect(channel.nack).toHaveBeenCalledExactlyOnceWith(message, false, true);
    expect(channel.nack).toHaveBeenCalledBefore(channel.close);
    expect(channel.close).toHaveBeenCalledBefore(connection.close);
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
    expect(channel.consume).toHaveBeenCalledOnce();
    expect(channel.ack).not.toHaveBeenCalled();
    expect(console.info).toHaveBeenCalledExactlyOnceWith("Received job", {
      jobId: csvStatsJob.jobId,
      type: "csv_stats",
      attempt: 1,
    });
  });

  it("acks a job only after its configured handler succeeds", async () => {
    const { start, receive, shutdown, channel, pool } = fixture();
    const processing = Promise.withResolvers<void>();
    const sum = vi.fn(() => processing.promise);
    const running = start({ sum });
    const message = delivery();
    (await receive)(message);

    await vi.waitFor(() => expect(sum).toHaveBeenCalledExactlyOnceWith(sumJob, pool));
    expect(sum).toHaveBeenCalledExactlyOnceWith(sumJob, pool);
    expect(channel.ack).not.toHaveBeenCalled();
    processing.resolve();
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(channel.nack).not.toHaveBeenCalled();
    shutdown.abort();
    await running;
  });

  it("dispatches CSV statistics jobs to the csv_stats handler", async () => {
    const { start, receive, shutdown, channel, pool } = fixture();
    const csvStats = vi.fn().mockResolvedValue(undefined);
    const running = start({ csv_stats: csvStats });
    const message = delivery(JSON.stringify(csvStatsJob));

    (await receive)(message);

    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(csvStats).toHaveBeenCalledExactlyOnceWith(csvStatsJob, pool);
    shutdown.abort();
    await running;
  });

  it("does not settle a missing-handler job if channel cancellation races with close", async () => {
    const { start, receive, channel, connection, pool } = fixture();
    channel.cancel.mockImplementation(() => {
      channel.emit("close");
      return Promise.resolve({});
    });

    const failed = expect(start()).rejects.toThrow("RabbitMQ channel closed");
    (await receive)(delivery(JSON.stringify(csvStatsJob)));

    await failed;
    expect(channel.nack).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("cleans up when the RabbitMQ channel emits an error", async () => {
    const { start, receive, channel, connection, pool } = fixture();
    const failed = expect(start()).rejects.toThrow("RabbitMQ channel error");
    await receive;
    channel.emit("error", new Error("channel transport failed"));

    await failed;
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("closes PostgreSQL when the startup probe fails", async () => {
    const { start, pool } = fixture();
    pool.query.mockRejectedValue(new Error("database down"));

    await expect(start()).rejects.toThrow("database down");
    expect(connect).not.toHaveBeenCalled();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("closes PostgreSQL when connecting to RabbitMQ fails", async () => {
    const { start, pool, channel } = fixture();
    vi.mocked(connect).mockRejectedValue(new Error("broker down"));

    await expect(start()).rejects.toThrow("broker down");
    expect(channel.consume).not.toHaveBeenCalled();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("closes both connections when queue declaration fails", async () => {
    const { start, channel, connection, pool } = fixture();
    channel.assertQueue.mockRejectedValue(new Error("queue unavailable"));

    await expect(start()).rejects.toThrow("queue unavailable");
    expect(channel.consume).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("leaves an in-flight job unsettled on cancellation failure", async () => {
    const { start, receive, channel, connection, pool } = fixture();
    channel.cancel.mockRejectedValue(new Error("cancel failed"));
    const failed = expect(start()).rejects.toThrow("Job message handling failed");
    (await receive)(delivery(JSON.stringify(csvStatsJob)));

    await failed;
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("cancels the consumer and drains the handler before closing connections", async () => {
    const { start, receive, shutdown, channel, connection, pool } = fixture();
    const processing = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    channel.cancel.mockReturnValue(cancelled.promise);
    const sum = vi.fn(() => processing.promise);
    const running = start({ sum });
    const onDelivery = await receive;
    const message = delivery();
    onDelivery(message);

    shutdown.abort();
    await vi.waitFor(() => expect(channel.cancel).toHaveBeenCalledExactlyOnceWith("worker"));
    onDelivery(delivery());
    cancelled.resolve();
    expect(sum).toHaveBeenCalledOnce();
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();
    expect(channel.close).not.toHaveBeenCalled();
    expect(connection.close).not.toHaveBeenCalled();
    expect(pool.end).not.toHaveBeenCalled();

    processing.resolve();
    await running;
    expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message);
    expect(channel.ack).toHaveBeenCalledBefore(channel.close);
    expect(channel.close).toHaveBeenCalledBefore(connection.close);
    expect(channel.ack).toHaveBeenCalledBefore(pool.end);
  });

  it.each(["success", "failure"])(
    "leaves a timed-out job unsettled on late %s",
    async (outcome) => {
      vi.useFakeTimers();
      const { start, receive, shutdown, channel, connection, pool } = fixture();
      const processing = Promise.withResolvers<void>();
      const stopped = expect(start({ sum: () => processing.promise }, 100)).rejects.toMatchObject({
        message: "Worker shutdown timed out after 100 ms while draining the consumer",
        forceExit: true,
      });
      (await receive)(delivery());

      shutdown.abort();
      await vi.advanceTimersByTimeAsync(100);
      await stopped;
      expect(channel.cancel).toHaveBeenCalledOnce();
      expect(connection.close).toHaveBeenCalledOnce();
      expect(pool.end).toHaveBeenCalledOnce();

      if (outcome === "success") {
        processing.resolve();
      } else {
        processing.reject(new Error("late failure"));
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(channel.ack).not.toHaveBeenCalled();
      expect(channel.nack).not.toHaveBeenCalled();
      expect(channel.sendToQueue).not.toHaveBeenCalled();
    },
  );

  it("attempts PostgreSQL cleanup when closing RabbitMQ stalls", async () => {
    vi.useFakeTimers();
    const { start, receive, shutdown, connection, pool } = fixture();
    const closed = Promise.withResolvers<void>();
    connection.close.mockReturnValue(closed.promise);
    const stopped = expect(start(undefined, 100)).rejects.toMatchObject({
      message: "Worker shutdown timed out after 100 ms while closing connections",
      forceExit: true,
    });
    await receive;

    shutdown.abort();
    await vi.advanceTimersByTimeAsync(100);
    await stopped;
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
    closed.resolve();
  });

  it.each([
    { attempt: 1, queue: QUEUES.RETRY, nextAttempt: 2 },
    { attempt: 2, queue: QUEUES.RETRY, nextAttempt: 3 },
    { attempt: 3, queue: QUEUES.DEAD, nextAttempt: 3 },
    { attempt: 5, queue: QUEUES.DEAD, nextAttempt: 5 },
  ])(
    "routes a failed attempt $attempt to $queue and keeps consuming",
    async ({ attempt, queue, nextAttempt }) => {
      const { start, receive, shutdown, channel, connection, state } = fixture({
        attempts: attempt - 1,
      });
      const sum = vi
        .fn()
        .mockResolvedValue(undefined)
        .mockImplementationOnce(() => {
          throw new Error("handler failed");
        });
      const running = start({ sum });
      const onDelivery = await receive;
      const message = delivery(JSON.stringify({ ...sumJob, attempt }));
      onDelivery(message);

      await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
      expect(channel.sendToQueue).toHaveBeenCalledExactlyOnceWith(
        queue,
        expect.any(Buffer),
        { contentType: "application/json", persistent: true, mandatory: true },
        expect.any(Function),
      );
      const [, content] = channel.sendToQueue.mock.calls[0];
      expect(JSON.parse(content.toString("utf8"))).toEqual({
        ...sumJob,
        attempt: nextAttempt,
      });
      expect(channel.ack).not.toHaveBeenCalled();
      expect(channel.nack).not.toHaveBeenCalled();
      channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
      await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
      expect(state.status).toBe(queue === QUEUES.DEAD ? "failed" : "pending");

      const next = delivery();
      onDelivery(next);
      await vi.waitFor(() => expect(channel.ack).toHaveBeenLastCalledWith(next));
      expect(connection.close).not.toHaveBeenCalled();
      shutdown.abort();
      await running;
    },
  );

  it("waits for retry publication confirmation before closing on abort", async () => {
    const { start, receive, shutdown, channel, connection } = fixture();
    const running = start({ sum: vi.fn().mockRejectedValue(new Error("handler failed")) });
    const message = delivery();
    (await receive)(message);
    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());

    shutdown.abort();
    await vi.waitFor(() => expect(channel.cancel).toHaveBeenCalledOnce());
    expect(connection.close).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await running;
    expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message);
    expect(channel.ack).toHaveBeenCalledBefore(connection.close);
  });

  it.each(["rejected", "unroutable"])(
    "leaves the original unsettled when publication is %s",
    async (outcome) => {
      const { start, receive, channel, connection } = fixture();
      const failed = expect(
        start({ sum: vi.fn().mockRejectedValue(new Error("handler failed")) }),
      ).rejects.toThrow("Job message handling failed");
      (await receive)(delivery());
      await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());

      const confirm = channel.sendToQueue.mock.calls[0]?.[3];
      if (outcome === "unroutable") {
        channel.emit("return");
        confirm?.(null, {});
      } else {
        confirm?.(new Error("publish failed"), {});
      }
      await failed;
      expect(channel.ack).not.toHaveBeenCalled();
      expect(channel.nack).not.toHaveBeenCalled();
      expect(connection.close).toHaveBeenCalledOnce();
    },
  );

  it("cleans up when RabbitMQ cancels the subscription", async () => {
    const { start, receive, connection, pool } = fixture();
    const failed = expect(start()).rejects.toThrow("RabbitMQ cancelled the job consumer");
    (await receive)(null);

    await failed;
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("cleans up after an unexpected broker connection error", async () => {
    const { start, receive, connection, pool } = fixture();
    const failed = expect(start()).rejects.toThrow("RabbitMQ connection error");
    await receive;
    connection.emit("error", new Error("transport failed"));

    await failed;
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });
});
