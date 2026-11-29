import { EventEmitter } from "node:events";
import { QUEUES, type JobMessage } from "@jobs/shared";
import type { ConfirmChannel } from "amqplib";
import { afterEach, describe, expect, it, vi } from "vitest";

const { connectMock } = vi.hoisted(() => ({ connectMock: vi.fn() }));
vi.mock("amqplib", () => ({ connect: connectMock }));

import { createRabbitPublisher } from "./rabbitmq.js";

const job: JobMessage = {
  version: 1,
  jobId: "94c1923a-5361-4230-9904-5949ec415ad4",
  attempt: 1,
  type: "sum",
  payload: { numbers: [1, 2] },
};

function createRabbitMocks() {
  const sendToQueue = vi.fn<ConfirmChannel["sendToQueue"]>().mockReturnValue(false);
  const channel = Object.assign(new EventEmitter(), {
    assertQueue: vi.fn().mockResolvedValue({}),
    sendToQueue,
    close: vi.fn().mockResolvedValue(undefined),
  });
  const connection = {
    createConfirmChannel: vi.fn().mockResolvedValue(channel),
    createChannel: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  };
  connectMock.mockResolvedValue(connection);
  return { channel, connection, sendToQueue };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("RabbitMQ job publisher", () => {
  it("uses a confirm channel and waits for this message's confirmation", async () => {
    const { channel, connection, sendToQueue } = createRabbitMocks();
    const publisher = createRabbitPublisher("amqp://localhost");

    const publication = publisher.publish(job);

    await vi.waitFor(() => expect(sendToQueue).toHaveBeenCalledOnce());
    expect(connectMock).toHaveBeenCalledExactlyOnceWith("amqp://localhost");
    expect(connection.createConfirmChannel).toHaveBeenCalledOnce();
    expect(connection.createChannel).not.toHaveBeenCalled();
    expect(channel.assertQueue).toHaveBeenCalledWith(QUEUES.JOBS, { durable: true });

    sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await expect(publication).resolves.toBeUndefined();
    expect(channel.listenerCount("error")).toBe(2);
    expect(channel.listenerCount("close")).toBe(2);

    await publisher.close();
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("logs channel errors, rejects pending work, and keeps permanent listeners", async () => {
    const { channel, sendToQueue } = createRabbitMocks();
    const publisher = createRabbitPublisher("amqp://localhost");
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});
    const publication = publisher.publish(job);

    await vi.waitFor(() => expect(sendToQueue).toHaveBeenCalledOnce());
    const error = new Error("channel failure");
    channel.emit("error", error);

    await expect(publication).rejects.toBe(error);
    expect(logError).toHaveBeenCalledExactlyOnceWith("RabbitMQ publishing channel error", error);
    expect(channel.listenerCount("error")).toBe(2);
    expect(channel.listenerCount("close")).toBe(2);
    await expect(publisher.publish(job)).rejects.toBe(error);
    expect(sendToQueue).toHaveBeenCalledOnce();

    await publisher.close();
  });

  it("rejects pending and future publishes when the channel closes", async () => {
    const { channel, connection, sendToQueue } = createRabbitMocks();
    const publisher = createRabbitPublisher("amqp://localhost");
    const publication = publisher.publish(job);

    await vi.waitFor(() => expect(sendToQueue).toHaveBeenCalledOnce());
    channel.emit("close");

    await expect(publication).rejects.toThrow("RabbitMQ publishing channel closed");
    expect(channel.listenerCount("error")).toBe(2);
    expect(channel.listenerCount("close")).toBe(2);
    await expect(publisher.publish(job)).rejects.toThrow("RabbitMQ publishing channel closed");
    expect(connection.createConfirmChannel).toHaveBeenCalledOnce();
    expect(sendToQueue).toHaveBeenCalledOnce();

    await publisher.close();
  });
});
