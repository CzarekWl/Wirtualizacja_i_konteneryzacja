import { JobMessage, QUEUES, type JobMessage as JobMessageType } from "@jobs/shared";
import { connect, type ConfirmChannel, type ConsumeMessage } from "amqplib";
import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processCsvStatsJob } from "./csv-stats.js";
import { createWorkerMetrics } from "./metrics.js";
import { processSumJob, runWorker } from "./worker.js";

vi.mock("amqplib", () => ({ connect: vi.fn() }));
vi.mock("pg", () => ({ Pool: vi.fn() }));

const sumJob: JobMessageType = {
  version: 1,
  jobId: "df31c8e3-ed68-42cd-9a10-de0fe6b6d121",
  attempt: 1,
  type: "sum",
  payload: { numbers: [1, 2] },
};

const csvStatsJob: JobMessageType = {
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
  status: "pending" | "processing" | "dead_letter_pending" | "completed" | "failed";
  attempts: number;
  result: string | null;
  error: string | null;
  leaseOwner: string | null;
  leaseActive: boolean;
}

function fixture(
  initial: Partial<JobDatabaseState> & { state?: JobDatabaseState } = {},
  storedJob: JobMessageType = sumJob,
) {
  const shutdown = new AbortController();
  const state = initial.state ?? {
    status: initial.status ?? "pending",
    attempts: initial.attempts ?? 0,
    result: initial.result ?? null,
    error: initial.error ?? null,
    leaseOwner: initial.leaseOwner ?? (initial.status === "processing" ? "existing-owner" : null),
    leaseActive: initial.leaseActive ?? initial.status === "processing",
  };
  const pool = Object.assign(new EventEmitter(), {
    query: vi.fn((statement: string, values?: unknown[]) => {
      if (statement === "SELECT 1") {
        return Promise.resolve({});
      }
      if (statement.startsWith("SELECT id, type, payload, status")) {
        return Promise.resolve({
          rows: [
            {
              id: storedJob.jobId,
              type: storedJob.type,
              payload: storedJob.payload,
              status: state.status,
              attempts: state.attempts,
              error: state.error,
              lease_active: state.leaseActive,
            },
          ],
        });
      }
      if (statement.includes("SET status = 'processing'")) {
        if (
          state.attempts >= 3 ||
          (state.status !== "pending" && !(state.status === "processing" && !state.leaseActive))
        ) {
          return Promise.resolve({ rows: [] });
        }
        state.status = "processing";
        state.attempts += 1;
        state.leaseOwner = String(values?.[1]);
        state.leaseActive = true;
        state.error = null;
        return Promise.resolve({
          rows: [{ attempts: state.attempts, lease_owner: state.leaseOwner }],
        });
      }
      if (statement.includes("SET lease_expires_at = now()")) {
        return Promise.resolve({
          rows:
            state.status === "processing" && state.leaseOwner === values?.[1] && state.leaseActive
              ? [{ id: values?.[0] }]
              : [],
        });
      }
      if (statement.includes("SET status = 'completed'")) {
        if (
          state.status !== "processing" ||
          state.leaseOwner !== values?.[2] ||
          !state.leaseActive
        ) {
          return Promise.resolve({ rows: [] });
        }
        state.status = "completed";
        state.result = (values?.[1] as string | null) ?? null;
        state.error = null;
        state.leaseOwner = null;
        state.leaseActive = false;
        return Promise.resolve({ rows: [{ id: values?.[0] }] });
      }
      if (statement.includes("SET status = 'pending'")) {
        if (
          state.status !== "processing" ||
          state.leaseOwner !== values?.[2] ||
          state.attempts !== values?.[3]
        ) {
          return Promise.resolve({ rows: [] });
        }
        state.status = "pending";
        state.error = String(values?.[1]);
        state.leaseOwner = null;
        state.leaseActive = false;
        return Promise.resolve({ rows: [{ id: values?.[0] }] });
      }
      if (statement.includes("SET status = 'dead_letter_pending'")) {
        if (values?.length === 2) {
          if (
            state.attempts < Number(values[1]) ||
            (state.status !== "pending" && !(state.status === "processing" && !state.leaseActive))
          ) {
            return Promise.resolve({ rows: [] });
          }
        } else if (
          state.status !== "processing" ||
          state.leaseOwner !== values?.[2] ||
          state.attempts !== values?.[3]
        ) {
          return Promise.resolve({ rows: [] });
        }
        state.status = "dead_letter_pending";
        if (typeof values?.[1] === "string" && values.length !== 2) {
          state.error = values[1];
        }
        state.leaseOwner = null;
        state.leaseActive = false;
        return Promise.resolve({ rows: [{ id: values?.[0] }] });
      }
      if (statement.includes("SET lease_owner = $2")) {
        if (
          state.status !== "dead_letter_pending" ||
          (state.leaseOwner !== null && state.leaseActive)
        ) {
          return Promise.resolve({ rows: [] });
        }
        state.leaseOwner = String(values?.[1]);
        state.leaseActive = true;
        return Promise.resolve({
          rows: [
            {
              id: storedJob.jobId,
              type: storedJob.type,
              payload: storedJob.payload,
              status: state.status,
              attempts: state.attempts,
              error: state.error,
              lease_active: true,
              lease_owner: state.leaseOwner,
            },
          ],
        });
      }
      if (statement.includes("SET lease_owner = NULL")) {
        if (state.status !== "dead_letter_pending" || state.leaseOwner !== values?.[1]) {
          return Promise.resolve({ rows: [] });
        }
        state.leaseOwner = null;
        state.leaseActive = false;
        return Promise.resolve({ rows: [{ id: values?.[0] }] });
      }
      if (statement.includes("SET status = 'failed'")) {
        if (state.status !== "dead_letter_pending" || state.leaseOwner !== values?.[1]) {
          return Promise.resolve({ rows: [] });
        }
        state.status = "failed";
        state.leaseOwner = null;
        state.leaseActive = false;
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

function rejectQueryFor(pool: ReturnType<typeof fixture>["pool"], sql: string, error: Error): void {
  const originalQuery = pool.query.getMockImplementation();
  if (!originalQuery) {
    throw new Error("Worker test query mock has no implementation");
  }
  pool.query.mockImplementation((statement, values) =>
    statement.includes(sql) ? Promise.reject(error) : originalQuery(statement, values),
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
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("worker", () => {
  it.each([
    { numbers: [10, 20, 30], sum: 60 },
    { numbers: [-4, 2.5, 1.5], sum: 0 },
    { numbers: [42], sum: 42 },
    { numbers: [-10, 0, 10], sum: 0 },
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
      const { start, receive, shutdown, channel, pool } = fixture();
      const sum = vi.fn();
      const csvStats = vi.fn();
      const running = start({ sum, csv_stats: csvStats });
      const message = delivery(JSON.stringify({ ...sumJob, payload: { numbers } }));
      (await receive)(message);

      expect(channel.nack).toHaveBeenCalledExactlyOnceWith(message, false, false);
      expect(channel.ack).not.toHaveBeenCalled();
      expect(channel.cancel).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledExactlyOnceWith("Rejecting invalid job message");
      expect(sum).not.toHaveBeenCalled();
      expect(csvStats).not.toHaveBeenCalled();
      expect(pool.query).toHaveBeenCalledExactlyOnceWith("SELECT 1");
      shutdown.abort();
      await running;
    },
  );

  it.each([
    ["sum payload missing numbers", { ...sumJob, payload: {} }],
    ["sum payload has wrong type", { ...sumJob, payload: { numbers: "10,20" } }],
    ["csv_stats payload missing csv", { ...csvStatsJob, payload: {} }],
    ["csv_stats payload has wrong type", { ...csvStatsJob, payload: { csv: 123 } }],
    [
      "job type missing",
      Object.fromEntries(Object.entries(sumJob).filter(([key]) => key !== "type")),
    ],
    ["job type unsupported", { ...sumJob, type: "unknown" }],
    [
      "jobId missing",
      Object.fromEntries(Object.entries(sumJob).filter(([key]) => key !== "jobId")),
    ],
    ["jobId invalid", { ...sumJob, jobId: "not-a-uuid" }],
    ["version invalid", { ...sumJob, version: 2 }],
    ["attempt invalid", { ...sumJob, attempt: 0 }],
  ])("rejects %s before invoking a handler", async (_description, invalidJob) => {
    const { start, receive, shutdown, channel, pool } = fixture();
    const sum = vi.fn();
    const csvStats = vi.fn();
    const running = start({ sum, csv_stats: csvStats });
    const message = delivery(JSON.stringify(invalidJob));
    (await receive)(message);

    expect(channel.nack).toHaveBeenCalledExactlyOnceWith(message, false, false);
    expect(channel.ack).not.toHaveBeenCalled();
    expect(sum).not.toHaveBeenCalled();
    expect(csvStats).not.toHaveBeenCalled();
    expect(pool.query).toHaveBeenCalledExactlyOnceWith("SELECT 1");
    shutdown.abort();
    await running;
  });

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
    expect(pool.query.mock.calls[1]?.[0]).toContain("status = 'pending'");
    expect(pool.query.mock.calls[1]?.[0]).toContain("lease_expires_at <= now()");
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

  it("renews the processing lease while a long-running handler is active", async () => {
    vi.useFakeTimers();
    const { start, receive, shutdown, channel, pool, state } = fixture();
    const processing = Promise.withResolvers<{ sum: number }>();
    const running = start({ sum: () => processing.promise });
    const message = delivery();
    (await receive)(message);
    await vi.advanceTimersByTimeAsync(100_000);

    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining("SET lease_expires_at = now()"),
      expect.any(Array),
    );
    expect(state).toMatchObject({ status: "processing", attempts: 1 });
    expect(channel.ack).not.toHaveBeenCalled();

    processing.resolve({ sum: 3 });
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    shutdown.abort();
    await running;
  });

  it("saves a successful result after a transient lease-renewal query failure", async () => {
    vi.useFakeTimers();
    const { start, receive, shutdown, channel, pool, state } = fixture();
    const originalQuery = pool.query.getMockImplementation();
    if (!originalQuery) {
      throw new Error("Worker test query mock has no implementation");
    }
    let renewalFailed = false;
    pool.query.mockImplementation((statement, values) => {
      if (statement.includes("SET lease_expires_at = now()") && !renewalFailed) {
        renewalFailed = true;
        return Promise.reject(new Error("temporary lease renewal failure"));
      }
      return originalQuery(statement, values);
    });
    const processing = Promise.withResolvers<{ sum: number }>();
    const running = start({ sum: () => processing.promise });
    const message = delivery();
    (await receive)(message);
    await vi.advanceTimersByTimeAsync(100_000);
    processing.resolve({ sum: 3 });

    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(renewalFailed).toBe(true);
    expect(channel.sendToQueue).not.toHaveBeenCalled();
    expect(state).toMatchObject({
      status: "completed",
      attempts: 1,
      result: '{"sum":3}',
      error: null,
    });
    shutdown.abort();
    await running;
  });

  it("does not settle after a timed-out worker discovers it lost its lease", async () => {
    vi.useFakeTimers();
    const { start, receive, shutdown, channel, state } = fixture();
    const processing = Promise.withResolvers<{ sum: number }>();
    const stopped = expect(start({ sum: () => processing.promise }, 100)).rejects.toMatchObject({
      message: "Worker shutdown timed out after 100 ms while draining the consumer",
      forceExit: true,
    });
    (await receive)(delivery());

    shutdown.abort();
    await vi.advanceTimersByTimeAsync(100);
    await stopped;
    state.leaseOwner = "new-worker";
    await vi.advanceTimersByTimeAsync(100_000);
    processing.resolve({ sum: 111 });
    await vi.advanceTimersByTimeAsync(0);

    expect(channel.sendToQueue).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();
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

      if (status === "processing") {
        await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
        expect(channel.sendToQueue).toHaveBeenCalledWith(
          QUEUES.RETRY,
          expect.any(Buffer),
          expect.objectContaining({ mandatory: true }),
          expect.any(Function),
        );
        expect(channel.ack).not.toHaveBeenCalled();
        channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
      }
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

  it("reclaims and completes a processing job after its lease expires", async () => {
    const { start, receive, shutdown, channel, state } = fixture({
      status: "processing",
      attempts: 1,
      leaseOwner: "crashed-worker",
      leaseActive: false,
    });
    const sum = vi.fn().mockResolvedValue({ sum: 3 });
    const running = start({ sum });
    const message = delivery(JSON.stringify({ ...sumJob, attempt: 2 }));
    (await receive)(message);

    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(sum).toHaveBeenCalledOnce();
    expect(state).toMatchObject({ status: "completed", attempts: 2, result: '{"sum":3}' });
    shutdown.abort();
    await running;
  });

  it("retries the atomic claim when a lease expires after the initial claim fails", async () => {
    const { start, receive, shutdown, channel, pool, state } = fixture({
      status: "processing",
      attempts: 1,
      leaseOwner: "previous-worker",
      leaseActive: true,
    });
    const originalQuery = pool.query.getMockImplementation();
    if (!originalQuery) {
      throw new Error("Worker test query mock has no implementation");
    }
    let claims = 0;
    pool.query.mockImplementation((statement, values) => {
      if (statement.includes("SET status = 'processing'") && ++claims === 1) {
        return Promise.resolve({ rows: [] });
      }
      if (statement.startsWith("SELECT id, type, payload, status") && claims === 1) {
        state.leaseActive = false;
      }
      return originalQuery(statement, values);
    });
    const sum = vi.fn().mockResolvedValue({ sum: 3 });
    const running = start({ sum });
    const message = delivery(JSON.stringify({ ...sumJob, attempt: 2 }));
    (await receive)(message);

    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(claims).toBe(2);
    expect(
      pool.query.mock.calls.filter(([statement]) =>
        statement.includes("SET status = 'processing'"),
      ),
    ).toHaveLength(2);
    expect(sum).toHaveBeenCalledOnce();
    expect(state).toMatchObject({ status: "completed", attempts: 2, result: '{"sum":3}' });
    shutdown.abort();
    await running;
  });

  it("defers a pending job when its claim returns no lease", async () => {
    const { start, receive, shutdown, channel, pool, state } = fixture();
    const originalQuery = pool.query.getMockImplementation();
    if (!originalQuery) {
      throw new Error("Worker test query mock has no implementation");
    }
    pool.query.mockImplementation((statement, values) =>
      statement.includes("SET status = 'processing'")
        ? Promise.resolve({ rows: [] })
        : originalQuery(statement, values),
    );
    const sum = vi.fn().mockResolvedValue({ sum: 3 });
    const running = start({ sum });
    const message = delivery();
    (await receive)(message);

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    expect(channel.sendToQueue.mock.calls[0]?.[0]).toBe(QUEUES.RETRY);
    expect(JSON.parse(channel.sendToQueue.mock.calls[0]?.[1].toString("utf8"))).toEqual(sumJob);
    expect(sum).not.toHaveBeenCalled();
    expect(state).toMatchObject({ status: "pending", attempts: 0 });
    expect(channel.ack).not.toHaveBeenCalled();

    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    shutdown.abort();
    await running;
  });

  it("defers when another worker acquires the expired lease before the second claim", async () => {
    const { start, receive, shutdown, channel, pool, state } = fixture({
      status: "processing",
      attempts: 1,
      leaseOwner: "previous-worker",
      leaseActive: true,
    });
    const originalQuery = pool.query.getMockImplementation();
    if (!originalQuery) {
      throw new Error("Worker test query mock has no implementation");
    }
    let claims = 0;
    pool.query.mockImplementation((statement, values) => {
      if (statement.includes("SET status = 'processing'") && ++claims === 1) {
        return Promise.resolve({ rows: [] });
      }
      if (statement.startsWith("SELECT id, type, payload, status") && claims === 1) {
        state.leaseActive = false;
        return originalQuery(statement, values);
      }
      if (statement.includes("SET status = 'processing'") && claims === 2) {
        state.leaseOwner = "new-worker";
        state.leaseActive = true;
        return Promise.resolve({ rows: [] });
      }
      return originalQuery(statement, values);
    });
    const sum = vi.fn().mockResolvedValue({ sum: 3 });
    const running = start({ sum });
    const message = delivery(JSON.stringify({ ...sumJob, attempt: 2 }));
    (await receive)(message);

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    expect(channel.sendToQueue.mock.calls[0]?.[0]).toBe(QUEUES.RETRY);
    expect(sum).not.toHaveBeenCalled();
    expect(state).toMatchObject({
      status: "processing",
      attempts: 1,
      leaseOwner: "new-worker",
      leaseActive: true,
    });
    expect(channel.ack).not.toHaveBeenCalled();
    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    shutdown.abort();
    await running;
  });

  it("prevents a stale worker from overwriting a job after lease takeover", async () => {
    const state: JobDatabaseState = {
      status: "pending",
      attempts: 0,
      result: null,
      error: null,
      leaseOwner: null,
      leaseActive: false,
    };
    const staleWorker = fixture({ state });
    const currentWorker = fixture({ state });
    const staleResult = Promise.withResolvers<{ sum: number }>();
    const currentResult = Promise.withResolvers<{ sum: number }>();
    const staleRunning = staleWorker.start({ sum: () => staleResult.promise });
    const currentRunning = currentWorker.start({ sum: () => currentResult.promise });
    const staleMessage = delivery();
    const currentMessage = delivery();
    (await staleWorker.receive)(staleMessage);
    await vi.waitFor(() => expect(state).toMatchObject({ status: "processing", attempts: 1 }));

    state.leaseActive = false;
    (await currentWorker.receive)(currentMessage);
    await vi.waitFor(() => expect(state).toMatchObject({ status: "processing", attempts: 2 }));
    const currentOwner = state.leaseOwner;

    staleResult.resolve({ sum: 111 });
    await vi.waitFor(() => expect(staleWorker.channel.sendToQueue).toHaveBeenCalledOnce());
    staleWorker.channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() =>
      expect(staleWorker.channel.ack).toHaveBeenCalledExactlyOnceWith(staleMessage),
    );
    expect(state).toMatchObject({
      status: "processing",
      attempts: 2,
      leaseOwner: currentOwner,
      result: null,
    });

    currentResult.resolve({ sum: 222 });
    await vi.waitFor(() =>
      expect(currentWorker.channel.ack).toHaveBeenCalledExactlyOnceWith(currentMessage),
    );
    expect(state).toMatchObject({ status: "completed", attempts: 2, result: '{"sum":222}' });
    staleWorker.shutdown.abort();
    currentWorker.shutdown.abort();
    await Promise.all([staleRunning, currentRunning]);
  });

  it("allows only one concurrent worker to claim and execute a pending job", async () => {
    const state: JobDatabaseState = {
      status: "pending",
      attempts: 0,
      result: null,
      error: null,
      leaseOwner: null,
      leaseActive: false,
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
    await vi.waitFor(() => expect(secondWorker.channel.sendToQueue).toHaveBeenCalledOnce());
    expect(secondWorker.channel.ack).not.toHaveBeenCalled();
    secondWorker.channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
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

  it("defers when a successful handler cannot persist its completion", async () => {
    const { start, receive, shutdown, channel, pool, state } = fixture();
    returnNoRowsFor(pool, "SET status = 'completed'");
    const running = start({ sum: vi.fn().mockResolvedValue({ sum: 3 }) });
    const message = delivery();
    (await receive)(message);

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    expect(state).toMatchObject({
      status: "processing",
      attempts: 1,
      error: null,
    });
    expect(channel.sendToQueue).toHaveBeenCalledWith(
      QUEUES.RETRY,
      expect.any(Buffer),
      expect.objectContaining({ mandatory: true }),
      expect.any(Function),
    );
    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    shutdown.abort();
    await running;
  });

  it("releases a job for retry when persisting a successful result throws", async () => {
    const { start, receive, shutdown, channel, pool, state } = fixture();
    rejectQueryFor(pool, "SET status = 'completed'", new Error("completion database error"));
    const running = start({ sum: vi.fn().mockResolvedValue({ sum: 3 }) });
    const message = delivery();
    (await receive)(message);

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    expect(state).toMatchObject({
      status: "pending",
      attempts: 1,
      error: "completion database error",
    });
    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    shutdown.abort();
    await running;
  });

  it("defers a failure when the current worker can no longer release its lease", async () => {
    const { start, receive, shutdown, channel, state, pool } = fixture();
    returnNoRowsFor(pool, "SET status = 'pending'");
    const sum = vi.fn().mockRejectedValue(new Error("handler failed"));
    const running = start({ sum });
    const message = delivery();
    (await receive)(message);

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    expect(channel.ack).not.toHaveBeenCalled();
    expect(state).toMatchObject({ status: "processing", attempts: 1 });
    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(sum).toHaveBeenCalledOnce();
    shutdown.abort();
    await running;
  });

  it("persists dead-letter-pending and retries publication without rerunning the handler", async () => {
    const { start, receive, shutdown, channel, state } = fixture({ attempts: 2 });
    const sum = vi.fn().mockRejectedValue(new Error("handler failed"));
    const running = start({ sum });
    const message = delivery(JSON.stringify({ ...sumJob, attempt: 3 }));
    (await receive)(message);

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    expect(channel.sendToQueue.mock.calls[0]?.[0]).toBe(QUEUES.DEAD);
    expect(state).toMatchObject({
      status: "dead_letter_pending",
      attempts: 3,
      error: "handler failed",
    });
    expect(sum).toHaveBeenCalledOnce();
    expect(channel.ack).not.toHaveBeenCalled();

    channel.sendToQueue.mock.calls[0]?.[3]?.(new Error("dead queue unavailable"), {});
    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledTimes(2));
    expect(channel.sendToQueue.mock.calls[1]?.[0]).toBe(QUEUES.RETRY);
    expect(JSON.parse(channel.sendToQueue.mock.calls[1]?.[1].toString("utf8"))).toEqual({
      ...sumJob,
      attempt: 3,
    });
    expect(state).toMatchObject({ status: "dead_letter_pending", attempts: 3 });
    expect(channel.ack).not.toHaveBeenCalled();
    channel.sendToQueue.mock.calls[1]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(sum).toHaveBeenCalledOnce();

    const restarted = fixture({ state });
    const restartedSum = vi.fn();
    const restartedWorker = restarted.start({ sum: restartedSum });
    const redelivery = delivery(
      JSON.stringify({ ...sumJob, attempt: 3, payload: { numbers: [999] } }),
    );
    (await restarted.receive)(redelivery);
    await vi.waitFor(() => expect(restarted.channel.sendToQueue).toHaveBeenCalledOnce());
    expect(restarted.channel.sendToQueue.mock.calls[0]?.[0]).toBe(QUEUES.DEAD);
    expect(JSON.parse(restarted.channel.sendToQueue.mock.calls[0]?.[1].toString("utf8"))).toEqual({
      ...sumJob,
      attempt: 3,
    });
    expect(restartedSum).not.toHaveBeenCalled();
    restarted.channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() =>
      expect(restarted.channel.ack).toHaveBeenCalledExactlyOnceWith(redelivery),
    );
    expect(state).toMatchObject({ status: "failed", attempts: 3 });

    shutdown.abort();
    restarted.shutdown.abort();
    await Promise.all([running, restartedWorker]);
  });

  it("recovers a dead-letter-pending job without requiring a registered handler", async () => {
    const { start, receive, shutdown, channel, state } = fixture({
      status: "dead_letter_pending",
      attempts: 3,
      error: "handler failed",
    });
    const running = start();
    const message = delivery(JSON.stringify({ ...sumJob, attempt: 3 }));
    (await receive)(message);

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    expect(channel.sendToQueue.mock.calls[0]?.[0]).toBe(QUEUES.DEAD);
    expect(channel.cancel).not.toHaveBeenCalled();
    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(state).toMatchObject({ status: "failed", attempts: 3 });
    shutdown.abort();
    await running;
  });

  it("does not start dead-letter publication after settlement closes", async () => {
    vi.useFakeTimers();
    const { start, receive, shutdown, channel, pool } = fixture({
      status: "dead_letter_pending",
      attempts: 3,
    });
    const originalQuery = pool.query.getMockImplementation();
    if (!originalQuery) {
      throw new Error("Worker test query mock has no implementation");
    }
    const delayedRead = Promise.withResolvers<{
      rows: {
        id: string;
        type: "sum";
        payload: JobMessageType["payload"];
        status: string;
        attempts: number;
        error: string | null;
        lease_active: boolean;
      }[];
    }>();
    pool.query.mockImplementation((statement, values) =>
      statement.startsWith("SELECT id, type, payload, status")
        ? delayedRead.promise
        : originalQuery(statement, values),
    );
    const stopped = expect(start(undefined, 100)).rejects.toMatchObject({
      message: "Worker shutdown timed out after 100 ms while draining the consumer",
      forceExit: true,
    });
    (await receive)(delivery(JSON.stringify(csvStatsJob)));
    shutdown.abort();
    await vi.advanceTimersByTimeAsync(100);
    await stopped;

    delayedRead.resolve({
      rows: [
        {
          id: sumJob.jobId,
          type: "sum",
          payload: sumJob.payload,
          status: "dead_letter_pending",
          attempts: 3,
          error: "handler failed",
          lease_active: false,
        },
      ],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(channel.sendToQueue).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();
  });

  it.each(["failed", "completed", "pending", "processing"] as const)(
    "handles a dead-letter claim race when the stored row is %s",
    async (rowStatus) => {
      const { start, receive, shutdown, channel, pool, state } = fixture({
        status: "dead_letter_pending",
        attempts: 3,
      });
      const originalQuery = pool.query.getMockImplementation();
      if (!originalQuery) {
        throw new Error("Worker test query mock has no implementation");
      }
      pool.query.mockImplementation((statement, values) => {
        if (statement.includes("SET lease_owner = $2")) {
          state.status = rowStatus;
          state.leaseOwner = rowStatus === "processing" ? "current-owner" : null;
          state.leaseActive = rowStatus === "processing";
          return Promise.resolve({ rows: [] });
        }
        return originalQuery(statement, values);
      });

      const running = start({ sum: vi.fn() });
      const message = delivery(JSON.stringify({ ...sumJob, attempt: 3 }));
      (await receive)(message);

      if (rowStatus === "processing") {
        await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
        expect(channel.sendToQueue.mock.calls[0]?.[0]).toBe(QUEUES.RETRY);
        channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
      }
      await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
      expect(channel.sendToQueue).toHaveBeenCalledTimes(rowStatus === "processing" ? 1 : 0);
      shutdown.abort();
      await running;
    },
  );

  it("acknowledges a dead-letter delivery when its job row disappeared", async () => {
    const { start, receive, shutdown, channel, pool } = fixture({
      status: "dead_letter_pending",
      attempts: 3,
    });
    const originalQuery = pool.query.getMockImplementation();
    if (!originalQuery) {
      throw new Error("Worker test query mock has no implementation");
    }
    let reads = 0;
    pool.query.mockImplementation((statement, values) => {
      if (statement.includes("SET lease_owner = $2")) {
        return Promise.resolve({ rows: [] });
      }
      if (statement.startsWith("SELECT id, type, payload, status") && ++reads === 2) {
        return Promise.resolve({ rows: [] });
      }
      return originalQuery(statement, values);
    });
    const running = start({ sum: vi.fn() });
    const message = delivery(JSON.stringify({ ...sumJob, attempt: 3 }));
    (await receive)(message);

    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(channel.sendToQueue).not.toHaveBeenCalled();
    shutdown.abort();
    await running;
  });

  it("leaves dead-letter-pending unacknowledged when retry publication also fails", async () => {
    const { start, receive, channel, connection, state } = fixture({ attempts: 2 });
    const failed = expect(
      start({ sum: vi.fn().mockRejectedValue(new Error("handler failed")) }),
    ).rejects.toThrow("Job message handling failed");
    const message = delivery(JSON.stringify({ ...sumJob, attempt: 3 }));
    (await receive)(message);
    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    channel.sendToQueue.mock.calls[0]?.[3]?.(new Error("dead queue unavailable"), {});
    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledTimes(2));
    channel.sendToQueue.mock.calls[1]?.[3]?.(new Error("retry queue unavailable"), {});

    await failed;
    expect(state).toMatchObject({ status: "dead_letter_pending", attempts: 3 });
    expect(channel.ack).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("moves an exhausted pending job to dead-letter-pending without another handler attempt", async () => {
    const { start, receive, shutdown, channel, state } = fixture({
      status: "pending",
      attempts: 3,
    });
    const sum = vi.fn();
    const running = start({ sum });
    const message = delivery(JSON.stringify({ ...sumJob, attempt: 3 }));
    (await receive)(message);

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    expect(channel.sendToQueue.mock.calls[0]?.[0]).toBe(QUEUES.DEAD);
    expect(sum).not.toHaveBeenCalled();
    expect(state).toMatchObject({ status: "dead_letter_pending", attempts: 3 });
    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(state.status).toBe("failed");
    shutdown.abort();
    await running;
  });

  it("leaves an exhausted job unchanged if its conditional transition loses a race", async () => {
    const { start, receive, shutdown, channel, pool, state } = fixture({
      status: "pending",
      attempts: 3,
    });
    returnNoRowsFor(pool, "SET status = 'dead_letter_pending'");
    const sum = vi.fn();
    const running = start({ sum });
    const message = delivery(JSON.stringify({ ...sumJob, attempt: 3 }));
    (await receive)(message);

    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(sum).not.toHaveBeenCalled();
    expect(channel.sendToQueue).not.toHaveBeenCalled();
    expect(state).toMatchObject({ status: "pending", attempts: 3 });
    shutdown.abort();
    await running;
  });

  it("defers a final failure when the worker no longer owns the processing lease", async () => {
    const { start, receive, shutdown, channel, pool, state } = fixture({ attempts: 2 });
    returnNoRowsFor(pool, "SET status = 'dead_letter_pending'");
    const running = start({ sum: vi.fn().mockRejectedValue(new Error("handler failed")) });
    const message = delivery(JSON.stringify({ ...sumJob, attempt: 3 }));
    (await receive)(message);

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    expect(channel.sendToQueue.mock.calls[0]?.[0]).toBe(QUEUES.RETRY);
    expect(state).toMatchObject({ status: "processing", attempts: 3 });
    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    shutdown.abort();
    await running;
  });

  it("surfaces a failed database update after dead-letter publication", async () => {
    const { start, receive, channel, connection, state, pool } = fixture({ attempts: 2 });
    returnNoRowsFor(pool, "SET status = 'failed'");
    const failed = expect(
      start({ sum: vi.fn().mockRejectedValue(new Error("handler failed")) }),
    ).rejects.toMatchObject({
      message: "Job message handling failed",
      cause: {
        message: `Job ${sumJob.jobId} could not be marked failed after dead-letter publication`,
      },
    });
    (await receive)(delivery(JSON.stringify({ ...sumJob, attempt: 3 })));
    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());

    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await failed;
    expect(state).toMatchObject({ status: "dead_letter_pending", attempts: 3 });
    expect(channel.ack).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("preserves the dead-letter event identifier after a confirmed publish and database failure", async () => {
    const first = fixture({ attempts: 2 });
    rejectQueryFor(first.pool, "SET status = 'failed'", new Error("database unavailable"));
    const firstFailure = expect(
      first.start({ sum: vi.fn().mockRejectedValue(new Error("handler failed")) }),
    ).rejects.toMatchObject({
      message: "Job message handling failed",
      cause: {
        message: "database unavailable",
      },
    });
    const firstMessage = delivery(JSON.stringify({ ...sumJob, attempt: 3 }));
    (await first.receive)(firstMessage);
    await vi.waitFor(() => expect(first.channel.sendToQueue).toHaveBeenCalledOnce());
    const firstEvent = JobMessage.parse(
      JSON.parse(first.channel.sendToQueue.mock.calls[0]?.[1].toString("utf8")) as unknown,
    );
    first.channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await firstFailure;
    expect(firstEvent).toMatchObject({ jobId: sumJob.jobId, attempt: 3 });
    expect(first.channel.ack).not.toHaveBeenCalled();

    first.state.leaseActive = false;
    const restarted = fixture({ state: first.state });
    const secondRunning = restarted.start({ sum: vi.fn() });
    const redelivery = delivery(JSON.stringify({ ...sumJob, attempt: 3 }));
    (await restarted.receive)(redelivery);
    await vi.waitFor(() => expect(restarted.channel.sendToQueue).toHaveBeenCalledOnce());
    const secondEvent = JobMessage.parse(
      JSON.parse(restarted.channel.sendToQueue.mock.calls[0]?.[1].toString("utf8")) as unknown,
    );
    expect(secondEvent).toEqual(firstEvent);
    expect(secondEvent.jobId).toBe(sumJob.jobId);
    restarted.channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() =>
      expect(restarted.channel.ack).toHaveBeenCalledExactlyOnceWith(redelivery),
    );
    expect(first.state).toMatchObject({ status: "failed", attempts: 3 });
    first.shutdown.abort();
    restarted.shutdown.abort();
    await secondRunning;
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

    await vi.waitFor(() => expect(channel.cancel).toHaveBeenCalledExactlyOnceWith("worker"));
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

  it.each([
    { enabled: "true", attempts: 0, marked: true, held: true },
    { enabled: "true", attempts: 1, marked: true, held: false },
    { enabled: "false", attempts: 0, marked: true, held: false },
    { enabled: "true", attempts: 0, marked: false, held: false },
  ])(
    "holds only the opted-in TEST-4 first claim %o",
    async ({ enabled, attempts, marked, held }) => {
      vi.useFakeTimers();
      vi.stubEnv("WORKER_FAILURE_TEST", enabled);
      const csv = marked ? `value,run\n42,TEST-4-${"a".repeat(32)}` : "value\n42";
      const job = { ...csvStatsJob, payload: { csv } };
      const { start, receive, shutdown, channel, state } = fixture({ attempts }, job);
      const running = start({ csv_stats: processCsvStatsJob });
      const message = delivery(JSON.stringify(job));
      (await receive)(message);
      await vi.advanceTimersByTimeAsync(0);
      if (held) {
        expect(state).toMatchObject({ status: "processing", attempts: 1 });
        expect(console.info).toHaveBeenCalledWith(`TEST-4 processing ${job.jobId}`);
        expect(channel.ack).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(90000);
      }
      expect(state.status).toBe("completed");
      expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message);
      shutdown.abort();
      await running;
    },
  );

  it("persists CSV statistics before acknowledging the delivery", async () => {
    const job = { ...csvStatsJob, payload: { csv: "value\n-2\n3\n5" } };
    const { start, receive, shutdown, channel, state } = fixture({}, job);
    channel.ack.mockImplementation(() => {
      expect(state.status).toBe("completed");
      expect(JSON.parse(state.result ?? "null")).toEqual({
        count: 3,
        sum: 6,
        min: -2,
        max: 5,
        avg: 2,
      });
    });
    const running = start({ csv_stats: processCsvStatsJob });
    const message = delivery(JSON.stringify(job));
    (await receive)(message);

    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(channel.sendToQueue).not.toHaveBeenCalled();
    shutdown.abort();
    await running;
  });

  it.each(["", "value\n1\u0000", "value\n\uD800"])(
    "rejects a CSV payload outside the shared schema (%j) before claiming it",
    async (csv) => {
      const job = { ...csvStatsJob, payload: { csv } };
      const { start, receive, shutdown, channel, pool } = fixture({}, job);
      const csvStats = vi.fn(processCsvStatsJob);
      const running = start({ csv_stats: csvStats });
      const message = delivery(JSON.stringify(job));
      (await receive)(message);

      shutdown.abort();
      await running;
      expect(channel.nack).toHaveBeenCalledExactlyOnceWith(message, false, false);
      expect(channel.ack).not.toHaveBeenCalled();
      expect(channel.sendToQueue).not.toHaveBeenCalled();
      expect(csvStats).not.toHaveBeenCalled();
      expect(pool.query).toHaveBeenCalledExactlyOnceWith("SELECT 1");
    },
  );

  it("preserves the CSV retry when the delivery channel closes before confirmation", async () => {
    const job = { ...csvStatsJob, payload: { csv: "value\n1e308\n1e308" } };
    const { start, receive, channel, pool, state } = fixture({}, job);
    const stopped = expect(start({ csv_stats: processCsvStatsJob })).rejects.toThrow(
      "RabbitMQ channel closed",
    );
    (await receive)(delivery(JSON.stringify(job)));

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    const [queue, body, , confirm] = channel.sendToQueue.mock.calls[0];
    expect(queue).toBe(QUEUES.RETRY);
    expect(JSON.parse(body.toString("utf8"))).toEqual({ ...job, attempt: 2 });
    if (!confirm) {
      throw new Error("Missing RabbitMQ retry confirmation callback");
    }
    channel.emit("close");
    confirm(null, {});
    await stopped;

    expect(state).toMatchObject({
      status: "pending",
      attempts: 1,
      result: null,
      error: "CSV sum exceeds the finite numeric range",
    });
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("dead-letters an expired CSV job after its final attempt using the stored payload", async () => {
    const job = { ...csvStatsJob, attempt: 3, payload: { csv: "value\n5" } };
    const { start, receive, shutdown, channel, state } = fixture(
      { attempts: 3, status: "processing", leaseActive: false },
      job,
    );
    const csvStats = vi.fn(processCsvStatsJob);
    const running = start({ csv_stats: csvStats });
    const message = delivery(JSON.stringify({ ...job, payload: { csv: "value\n99" } }));
    (await receive)(message);

    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    const [queue, body, , confirm] = channel.sendToQueue.mock.calls[0];
    expect(queue).toBe(QUEUES.DEAD);
    expect(JSON.parse(body.toString("utf8"))).toEqual(job);
    expect(state).toMatchObject({ status: "dead_letter_pending", attempts: 3, result: null });
    expect(csvStats).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();

    if (!confirm) {
      throw new Error("Missing RabbitMQ dead-letter confirmation callback");
    }
    confirm(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(state).toMatchObject({ status: "failed", attempts: 3 });
    shutdown.abort();
    await running;
  });

  it.each([
    { attempts: 0, queue: QUEUES.RETRY, statusBeforeConfirm: "pending", status: "pending" },
    {
      attempts: 2,
      queue: QUEUES.DEAD,
      statusBeforeConfirm: "dead_letter_pending",
      status: "failed",
    },
  ])(
    "routes invalid CSV to $queue before acknowledging it",
    async ({ attempts, queue, statusBeforeConfirm, status }) => {
      const job = { ...csvStatsJob, attempt: attempts + 1, payload: { csv: "value\noops" } };
      const { start, receive, shutdown, channel, state } = fixture({ attempts }, job);
      const running = start({ csv_stats: processCsvStatsJob });
      const message = delivery(JSON.stringify(job));
      (await receive)(message);

      await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
      const publication = channel.sendToQueue.mock.calls[0];
      expect(publication?.[0]).toBe(queue);
      expect(JSON.parse(publication?.[1].toString("utf8") ?? "null")).toEqual({
        ...job,
        attempt: queue === QUEUES.RETRY ? job.attempt + 1 : job.attempt,
      });
      expect(channel.ack).not.toHaveBeenCalled();
      expect(state).toMatchObject({
        status: statusBeforeConfirm,
        error: 'CSV row 2: "value" must be a finite number',
        result: null,
      });

      publication?.[3]?.(null, {});
      await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
      expect(state.status).toBe(status);
      shutdown.abort();
      await running;
    },
  );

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

  it("persists dead-letter-pending but does not publish or settle after shutdown timeout", async () => {
    vi.useFakeTimers();
    const { start, receive, shutdown, channel, state } = fixture({ attempts: 2 });
    const processing = Promise.withResolvers<void>();
    const stopped = expect(start({ sum: () => processing.promise }, 100)).rejects.toMatchObject({
      message: "Worker shutdown timed out after 100 ms while draining the consumer",
      forceExit: true,
    });
    (await receive)(delivery(JSON.stringify({ ...sumJob, attempt: 3 })));

    shutdown.abort();
    await vi.advanceTimersByTimeAsync(100);
    await stopped;
    processing.reject(new Error("handler failed"));
    await vi.advanceTimersByTimeAsync(0);

    expect(state).toMatchObject({ status: "dead_letter_pending", attempts: 3 });
    expect(channel.sendToQueue).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();
  });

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

  it("records completed job metrics and shuts down the metrics server", async () => {
    const { shutdown, receive, channel } = fixture();
    const metrics = createWorkerMetrics();
    const running = runWorker({
      databaseUrl: "postgresql://jobs:jobs@127.0.0.1:5432/jobs",
      rabbitMqUrl: "amqp://jobs:jobs@127.0.0.1:5672",
      signal: shutdown.signal,
      metricsPort: 0,
      metrics,
    });
    (await receive)(delivery());
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledOnce());
    shutdown.abort();
    await running;

    const output = await metrics.register.metrics();
    expect(output).toContain('jobs_processed_total{type="sum",outcome="completed"} 1');
    expect(output).toContain(
      'job_processing_duration_seconds_count{type="sum",outcome="completed"} 1',
    );
  });

  it("records dead-letter metrics when recovering a dead_letter_pending job", async () => {
    const { shutdown, receive, channel } = fixture({
      status: "dead_letter_pending",
      attempts: 3,
      leaseOwner: null,
      leaseActive: false,
    });
    const metrics = createWorkerMetrics();
    const running = runWorker({
      databaseUrl: "postgresql://jobs:jobs@127.0.0.1:5432/jobs",
      rabbitMqUrl: "amqp://jobs:jobs@127.0.0.1:5672",
      signal: shutdown.signal,
      metrics,
    });
    (await receive)(delivery());
    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledOnce());
    shutdown.abort();
    await running;

    const output = await metrics.register.metrics();
    expect(output).toContain('jobs_processed_total{type="sum",outcome="dead_lettered"} 1');
    expect(output).toContain('job_dead_letters_total{type="sum"} 1');
  });

  it("records retry metrics when a job handler fails before max attempts", async () => {
    const { shutdown, receive, channel } = fixture();
    const metrics = createWorkerMetrics();
    const running = runWorker({
      databaseUrl: "postgresql://jobs:jobs@127.0.0.1:5432/jobs",
      rabbitMqUrl: "amqp://jobs:jobs@127.0.0.1:5672",
      signal: shutdown.signal,
      handlers: { sum: vi.fn().mockRejectedValue(new Error("transient failure")) },
      metrics,
    });
    (await receive)(delivery());
    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledOnce());
    shutdown.abort();
    await running;

    const output = await metrics.register.metrics();
    expect(output).toContain('job_retries_total{type="sum"} 1');
    expect(output).not.toContain('jobs_processed_total{type="sum",outcome="retried"}');
    expect(output).toContain(
      'job_processing_duration_seconds_count{type="sum",outcome="retried"} 1',
    );
  });

  it("records dead-letter duration metrics when the third attempt fails", async () => {
    const { shutdown, receive, channel } = fixture({ attempts: 2 });
    const metrics = createWorkerMetrics();
    const running = runWorker({
      databaseUrl: "postgresql://jobs:jobs@127.0.0.1:5432/jobs",
      rabbitMqUrl: "amqp://jobs:jobs@127.0.0.1:5672",
      signal: shutdown.signal,
      handlers: { sum: vi.fn().mockRejectedValue(new Error("permanent failure")) },
      metrics,
    });
    (await receive)(delivery(JSON.stringify({ ...sumJob, attempt: 3 })));
    await vi.waitFor(() => expect(channel.sendToQueue).toHaveBeenCalledOnce());
    channel.sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledOnce());
    shutdown.abort();
    await running;

    const output = await metrics.register.metrics();
    expect(output).toContain('jobs_processed_total{type="sum",outcome="dead_lettered"} 1');
    expect(output).toContain('job_dead_letters_total{type="sum"} 1');
    expect(output).toContain(
      'job_processing_duration_seconds_count{type="sum",outcome="dead_lettered"} 1',
    );
  });
});
