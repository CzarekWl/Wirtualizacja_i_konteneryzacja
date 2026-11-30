import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { QUEUES, type JobMessage } from "@jobs/shared";
import { connect, type ConsumeMessage } from "amqplib";
import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runWorker } from "./worker.js";

vi.mock("amqplib", () => ({ connect: vi.fn() }));
vi.mock("pg", () => ({ Pool: vi.fn() }));

const sumJob: JobMessage = {
  version: 1,
  jobId: "df31c8e3-ed68-42cd-9a10-de0fe6b6d121",
  attempt: 1,
  type: "sum",
  payload: { numbers: [1, 2] },
};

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

function fixture() {
  const shutdown = new AbortController();
  const pool = Object.assign(new EventEmitter(), {
    query: vi.fn().mockResolvedValue({}),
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
  });
  const connection = Object.assign(new EventEmitter(), {
    createChannel: vi.fn().mockResolvedValue(channel),
    close: vi.fn().mockResolvedValue(undefined),
  });
  vi.mocked(Pool).mockImplementation(function () {
    return pool as unknown as Pool;
  });
  vi.mocked(connect).mockResolvedValue(
    connection as unknown as Awaited<ReturnType<typeof connect>>,
  );
  const start = (handlers?: Parameters<typeof runWorker>[0]["handlers"]) =>
    runWorker({
      databaseUrl: "postgresql://localhost/jobs",
      rabbitMqUrl: "amqp://localhost",
      signal: shutdown.signal,
      handlers,
    });

  return { shutdown, pool, channel, connection, receive: ready.promise, start };
}

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("worker", () => {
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
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it.each(["{secret", '{"type":"sum","payload":{"numbers":[]}}'])(
    "rejects malformed or invalid messages without requeueing",
    async (content) => {
      const { start, receive, shutdown, channel } = fixture();
      const running = start();
      const message = delivery(content);
      (await receive)(message);

      expect(channel.nack).toHaveBeenCalledExactlyOnceWith(message, false, false);
      expect(channel.ack).not.toHaveBeenCalled();
      expect(channel.cancel).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledExactlyOnceWith("Rejecting invalid job message");
      shutdown.abort();
      await running;
    },
  );

  it("cancels consumption, requeues a job with no handler, and shuts down with an error", async () => {
    const { start, receive, channel, connection, pool } = fixture();
    const cancelled = Promise.withResolvers<void>();
    channel.cancel.mockReturnValue(cancelled.promise);
    const failed = expect(start()).rejects.toThrow(
      'No handler registered for job type "sum". Job requeued.',
    );
    const message = delivery();
    (await receive)(message);

    expect(channel.cancel).toHaveBeenCalledExactlyOnceWith("worker");
    expect(channel.nack).not.toHaveBeenCalled();
    expect(connection.close).not.toHaveBeenCalled();
    cancelled.resolve();
    await failed;
    expect(channel.nack).toHaveBeenCalledExactlyOnceWith(message, false, true);
    expect(channel.nack).toHaveBeenCalledBefore(connection.close);
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
    expect(channel.consume).toHaveBeenCalledOnce();
    expect(channel.ack).not.toHaveBeenCalled();
    expect(console.info).toHaveBeenCalledExactlyOnceWith("Received job", {
      jobId: sumJob.jobId,
      type: "sum",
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

    expect(sum).toHaveBeenCalledExactlyOnceWith(sumJob, pool);
    expect(channel.ack).not.toHaveBeenCalled();
    processing.resolve();
    await vi.waitFor(() => expect(channel.ack).toHaveBeenCalledExactlyOnceWith(message));
    expect(channel.nack).not.toHaveBeenCalled();
    shutdown.abort();
    await running;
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
    (await receive)(delivery());

    await failed;
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalledOnce();
    expect(pool.end).toHaveBeenCalledOnce();
  });

  it("leaves an in-flight job unsettled on handler failure", async () => {
    const { start, receive, channel, connection } = fixture();
    const failed = expect(
      start({ sum: vi.fn().mockRejectedValue(new Error("failed")) }),
    ).rejects.toThrow("Job message handling failed");
    (await receive)(delivery());

    await failed;
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalledOnce();
  });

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
