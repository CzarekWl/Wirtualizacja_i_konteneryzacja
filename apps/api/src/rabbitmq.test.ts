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
  it("shares channel initialization across concurrent publishes", async () => {
    const { channel, connection, sendToQueue } = createRabbitMocks();
    let releaseQueueDeclaration: (() => void) | undefined;
    channel.assertQueue.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseQueueDeclaration = () => resolve({});
        }),
    );
    const publisher = createRabbitPublisher("amqp://localhost");

    const first = publisher.publish(job);
    const second = publisher.publish({ ...job, attempt: 2 });
    await vi.waitFor(() => expect(connection.createConfirmChannel).toHaveBeenCalledOnce());
    expect(sendToQueue).not.toHaveBeenCalled();
    releaseQueueDeclaration?.();
    await vi.waitFor(() => expect(sendToQueue).toHaveBeenCalledTimes(2));

    sendToQueue.mock.calls[0]?.[3]?.(null, {});
    sendToQueue.mock.calls[1]?.[3]?.(null, {});
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    expect(connectMock).toHaveBeenCalledOnce();

    await publisher.close();
  });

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

  it("fails clearly when no RabbitMQ URL is configured", async () => {
    const publisher = createRabbitPublisher(undefined);

    await expect(publisher.publish(job)).rejects.toThrow("RabbitMQ URL is required");
    await publisher.close();
    expect(connectMock).not.toHaveBeenCalled();
  });

  it("closes cleanly if the connection attempt fails", async () => {
    const error = new Error("connection failed");
    connectMock.mockRejectedValueOnce(error);
    const publisher = createRabbitPublisher("amqp://localhost");

    await expect(publisher.publish(job)).rejects.toBe(error);
    await expect(publisher.close()).resolves.toBeUndefined();
  });

  it("rejects initialization if the channel fails while queues are declared", async () => {
    const { channel, connection } = createRabbitMocks();
    const channelError = new Error("channel failed during setup");
    channel.assertQueue.mockImplementationOnce(() => {
      channel.emit("error", channelError);
      return Promise.resolve({});
    });
    const publisher = createRabbitPublisher("amqp://localhost");
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(publisher.publish(job)).rejects.toThrow("RabbitMQ publishing channel failed");
    expect(logError).toHaveBeenCalledExactlyOnceWith(
      "RabbitMQ publishing channel error",
      channelError,
    );
    expect(connection.createConfirmChannel).toHaveBeenCalledOnce();

    await publisher.close();
    expect(connection.close).toHaveBeenCalledOnce();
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
