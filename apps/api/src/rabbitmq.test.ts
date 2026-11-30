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
  const connection = Object.assign(new EventEmitter(), {
    createConfirmChannel: vi.fn().mockResolvedValue(channel),
    createChannel: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  });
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

  it("recreates a channel after an error and rejects pending work", async () => {
    const { channel, connection, sendToQueue } = createRabbitMocks();
    const nextSendToQueue = vi.fn<ConfirmChannel["sendToQueue"]>().mockReturnValue(false);
    const nextChannel = Object.assign(new EventEmitter(), {
      assertQueue: vi.fn().mockResolvedValue({}),
      sendToQueue: nextSendToQueue,
      close: vi.fn().mockResolvedValue(undefined),
    });
    connection.createConfirmChannel
      .mockResolvedValueOnce(channel)
      .mockResolvedValueOnce(nextChannel);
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

    const recovered = publisher.publish(job);
    await vi.waitFor(() => expect(nextSendToQueue).toHaveBeenCalledOnce());
    nextSendToQueue.mock.calls[0]?.[3]?.(null, {});
    await expect(recovered).resolves.toBeUndefined();
    expect(connectMock).toHaveBeenCalledOnce();
    expect(connection.createConfirmChannel).toHaveBeenCalledTimes(2);
    expect(sendToQueue).toHaveBeenCalledOnce();

    await publisher.close();
  });

  it("fails clearly when no RabbitMQ URL is configured", async () => {
    const publisher = createRabbitPublisher(undefined);

    await expect(publisher.publish(job)).rejects.toThrow("RabbitMQ URL is required");
    await publisher.close();
    expect(connectMock).not.toHaveBeenCalled();
  });

  it("clears a failed connection attempt so a later publish can recover", async () => {
    const error = new Error("connection failed");
    const { channel, connection, sendToQueue } = createRabbitMocks();
    connectMock.mockReset().mockRejectedValueOnce(error).mockResolvedValueOnce(connection);
    const publisher = createRabbitPublisher("amqp://localhost");

    await expect(publisher.publish(job)).rejects.toBe(error);
    const publication = publisher.publish(job);
    await vi.waitFor(() => expect(sendToQueue).toHaveBeenCalledOnce());
    sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await expect(publication).resolves.toBeUndefined();
    expect(connectMock).toHaveBeenCalledTimes(2);
    expect(connection.createConfirmChannel).toHaveBeenCalledOnce();
    expect(channel.assertQueue).toHaveBeenCalledTimes(3);
    await expect(publisher.close()).resolves.toBeUndefined();
  });

  it("rejects initialization if the channel fails while queues are declared", async () => {
    const { channel, connection } = createRabbitMocks();
    const retrySendToQueue = vi.fn<ConfirmChannel["sendToQueue"]>().mockReturnValue(false);
    const retryChannel = Object.assign(new EventEmitter(), {
      assertQueue: vi.fn().mockResolvedValue({}),
      sendToQueue: retrySendToQueue,
      close: vi.fn().mockResolvedValue(undefined),
    });
    const channelError = new Error("channel failed during setup");
    connection.createConfirmChannel
      .mockResolvedValueOnce(channel)
      .mockResolvedValueOnce(retryChannel);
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
    const retry = publisher.publish(job);
    await vi.waitFor(() => expect(retrySendToQueue).toHaveBeenCalledOnce());
    retrySendToQueue.mock.calls[0]?.[3]?.(null, {});
    await expect(retry).resolves.toBeUndefined();
    expect(connection.createConfirmChannel).toHaveBeenCalledTimes(2);

    await publisher.close();
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("closes a channel after queue declaration fails and preserves the declaration error", async () => {
    const { channel, connection } = createRabbitMocks();
    const retrySendToQueue = vi.fn<ConfirmChannel["sendToQueue"]>().mockReturnValue(false);
    const retryChannel = Object.assign(new EventEmitter(), {
      assertQueue: vi.fn().mockResolvedValue({}),
      sendToQueue: retrySendToQueue,
      close: vi.fn().mockResolvedValue(undefined),
    });
    const declarationError = new Error("queue declaration failed");
    channel.assertQueue.mockRejectedValueOnce(declarationError);
    channel.close.mockRejectedValueOnce(new Error("channel was already unusable"));
    connection.createConfirmChannel
      .mockResolvedValueOnce(channel)
      .mockResolvedValueOnce(retryChannel);
    const publisher = createRabbitPublisher("amqp://localhost");

    await expect(publisher.publish(job)).rejects.toBe(declarationError);
    expect(channel.close).toHaveBeenCalledOnce();

    const retry = publisher.publish({ ...job, attempt: 2 });
    await vi.waitFor(() => expect(retrySendToQueue).toHaveBeenCalledOnce());
    retrySendToQueue.mock.calls[0]?.[3]?.(null, {});
    await expect(retry).resolves.toBeUndefined();
    expect(connection.createConfirmChannel).toHaveBeenCalledTimes(2);
    expect(connectMock).toHaveBeenCalledOnce();

    await publisher.close();
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("recreates a closed channel and ignores events from its predecessor", async () => {
    const { channel, connection, sendToQueue } = createRabbitMocks();
    const nextSendToQueue = vi.fn<ConfirmChannel["sendToQueue"]>().mockReturnValue(false);
    const nextChannel = Object.assign(new EventEmitter(), {
      assertQueue: vi.fn().mockResolvedValue({}),
      sendToQueue: nextSendToQueue,
      close: vi.fn().mockResolvedValue(undefined),
    });
    connection.createConfirmChannel
      .mockResolvedValueOnce(channel)
      .mockResolvedValueOnce(nextChannel);
    const publisher = createRabbitPublisher("amqp://localhost");
    const publication = publisher.publish(job);

    await vi.waitFor(() => expect(sendToQueue).toHaveBeenCalledOnce());
    channel.emit("close");

    await expect(publication).rejects.toThrow("RabbitMQ publishing channel closed");
    const recovered = publisher.publish({ ...job, attempt: 2 });
    await vi.waitFor(() => expect(nextSendToQueue).toHaveBeenCalledOnce());

    channel.emit("close");
    const concurrent = publisher.publish({ ...job, attempt: 3 });
    await vi.waitFor(() => expect(nextSendToQueue).toHaveBeenCalledTimes(2));
    nextSendToQueue.mock.calls[0]?.[3]?.(null, {});
    nextSendToQueue.mock.calls[1]?.[3]?.(null, {});
    await expect(Promise.all([recovered, concurrent])).resolves.toEqual([undefined, undefined]);

    expect(connectMock).toHaveBeenCalledOnce();
    expect(connection.createConfirmChannel).toHaveBeenCalledTimes(2);
    expect(sendToQueue).toHaveBeenCalledOnce();
    expect(nextChannel.assertQueue).toHaveBeenCalledTimes(3);

    await publisher.close();
  });

  it("recreates a channel after its connection closes", async () => {
    const { channel, connection, sendToQueue } = createRabbitMocks();
    const recoveredSendToQueue = vi.fn<ConfirmChannel["sendToQueue"]>().mockReturnValue(false);
    const recoveredChannel = Object.assign(new EventEmitter(), {
      assertQueue: vi.fn().mockResolvedValue({}),
      sendToQueue: recoveredSendToQueue,
      close: vi.fn().mockResolvedValue(undefined),
    });
    const recoveredConnection = Object.assign(new EventEmitter(), {
      createConfirmChannel: vi.fn().mockResolvedValue(recoveredChannel),
      createChannel: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    });
    connection.createConfirmChannel.mockResolvedValueOnce(channel);
    connectMock
      .mockReset()
      .mockResolvedValueOnce(connection)
      .mockResolvedValueOnce(recoveredConnection);
    const publisher = createRabbitPublisher("amqp://localhost");
    const pending = publisher.publish(job);

    await vi.waitFor(() => expect(sendToQueue).toHaveBeenCalledOnce());
    connection.emit("close");
    await expect(pending).rejects.toThrow("RabbitMQ publishing channel closed");

    const next = publisher.publish({ ...job, attempt: 2 });
    await vi.waitFor(() => expect(recoveredSendToQueue).toHaveBeenCalledOnce());
    recoveredSendToQueue.mock.calls[0]?.[3]?.(null, {});
    await expect(next).resolves.toBeUndefined();

    expect(connectMock).toHaveBeenCalledTimes(2);
    expect(recoveredConnection.createConfirmChannel).toHaveBeenCalledOnce();
    await publisher.close();
  });

  it("reconnects after connection errors and ignores stale connection events", async () => {
    const { connection, sendToQueue } = createRabbitMocks();
    const recoveredSendToQueue = vi.fn<ConfirmChannel["sendToQueue"]>().mockReturnValue(false);
    const recoveredChannel = Object.assign(new EventEmitter(), {
      assertQueue: vi.fn().mockResolvedValue({}),
      sendToQueue: recoveredSendToQueue,
      close: vi.fn().mockResolvedValue(undefined),
    });
    const recoveredConnection = Object.assign(new EventEmitter(), {
      createConfirmChannel: vi.fn().mockResolvedValue(recoveredChannel),
      createChannel: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    });
    connectMock
      .mockReset()
      .mockResolvedValueOnce(connection)
      .mockResolvedValueOnce(recoveredConnection);
    const publisher = createRabbitPublisher("amqp://localhost");
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});
    const pending = publisher.publish(job);

    await vi.waitFor(() => expect(sendToQueue).toHaveBeenCalledOnce());
    const connectionError = new Error("connection failure");
    connection.emit("error", connectionError);
    await expect(pending).rejects.toBe(connectionError);

    const recovered = publisher.publish({ ...job, attempt: 2 });
    await vi.waitFor(() => expect(recoveredSendToQueue).toHaveBeenCalledOnce());
    recoveredSendToQueue.mock.calls[0]?.[3]?.(null, {});
    await expect(recovered).resolves.toBeUndefined();

    connection.emit("error", new Error("stale connection error"));
    connection.emit("close");
    const stillUsable = publisher.publish({ ...job, attempt: 3 });
    await vi.waitFor(() => expect(recoveredSendToQueue).toHaveBeenCalledTimes(2));
    recoveredSendToQueue.mock.calls[1]?.[3]?.(null, {});
    await expect(stillUsable).resolves.toBeUndefined();

    expect(connectMock).toHaveBeenCalledTimes(2);
    expect(recoveredConnection.createConfirmChannel).toHaveBeenCalledOnce();
    expect(logError).toHaveBeenCalledExactlyOnceWith("RabbitMQ connection error", connectionError);
    await publisher.close();
  });

  it("closes a channel created by a connection that closed during initialization", async () => {
    const staleChannel = Object.assign(new EventEmitter(), {
      assertQueue: vi.fn().mockResolvedValue({}),
      sendToQueue: vi.fn<ConfirmChannel["sendToQueue"]>().mockReturnValue(false),
      close: vi.fn().mockRejectedValue(new Error("channel already closed")),
    });
    let resolveChannel: (value: typeof staleChannel) => void = () => {};
    const pendingChannel = new Promise<typeof staleChannel>((resolve) => {
      resolveChannel = resolve;
    });
    const connection = Object.assign(new EventEmitter(), {
      createConfirmChannel: vi.fn(() => pendingChannel),
      close: vi.fn().mockResolvedValue(undefined),
    });
    const recoveredSendToQueue = vi.fn<ConfirmChannel["sendToQueue"]>().mockReturnValue(false);
    const recoveredChannel = Object.assign(new EventEmitter(), {
      assertQueue: vi.fn().mockResolvedValue({}),
      sendToQueue: recoveredSendToQueue,
      close: vi.fn().mockResolvedValue(undefined),
    });
    const recoveredConnection = Object.assign(new EventEmitter(), {
      createConfirmChannel: vi.fn().mockResolvedValue(recoveredChannel),
      close: vi.fn().mockResolvedValue(undefined),
    });
    connectMock
      .mockReset()
      .mockResolvedValueOnce(connection)
      .mockResolvedValueOnce(recoveredConnection);
    const publisher = createRabbitPublisher("amqp://localhost");
    const pending = publisher.publish(job);

    await vi.waitFor(() => expect(connection.createConfirmChannel).toHaveBeenCalledOnce());
    connection.emit("close");
    resolveChannel(staleChannel);
    await expect(pending).rejects.toThrow(
      "RabbitMQ connection closed during channel initialization",
    );
    expect(staleChannel.close).toHaveBeenCalledOnce();

    const recovered = publisher.publish({ ...job, attempt: 2 });
    await vi.waitFor(() => expect(recoveredSendToQueue).toHaveBeenCalledOnce());
    recoveredSendToQueue.mock.calls[0]?.[3]?.(null, {});
    await expect(recovered).resolves.toBeUndefined();
    expect(connectMock).toHaveBeenCalledTimes(2);
    await publisher.close();
  });

  it("settles close while a connection attempt is rejected", async () => {
    let rejectConnection: (error: Error) => void = () => {};
    connectMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectConnection = reject;
        }),
    );
    const publisher = createRabbitPublisher("amqp://localhost");
    const publication = publisher.publish(job);
    const closing = publisher.close();

    const error = new Error("connection failed");
    rejectConnection(error);
    await expect(publication).rejects.toBe(error);
    await expect(closing).resolves.toBeUndefined();
  });

  it("does not create a channel when shutdown races with connection initialization", async () => {
    const connection = Object.assign(new EventEmitter(), {
      createConfirmChannel: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    });
    let resolveConnection: (value: typeof connection) => void = () => {};
    const pendingConnection = new Promise<typeof connection>((resolve) => {
      resolveConnection = resolve;
    });
    connectMock.mockReturnValueOnce(pendingConnection);
    const publisher = createRabbitPublisher("amqp://localhost");
    const publication = publisher.publish(job);
    await vi.waitFor(() => expect(connectMock).toHaveBeenCalledOnce());

    const closing = publisher.close();
    const subsequentPublication = publisher.publish(job);
    await expect(subsequentPublication).rejects.toThrow("RabbitMQ publisher is closed");
    resolveConnection(connection);

    await expect(publication).rejects.toThrow("RabbitMQ publisher is closed");
    await expect(closing).resolves.toBeUndefined();
    expect(connection.createConfirmChannel).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalledOnce();
    expect(connectMock).toHaveBeenCalledOnce();
  });

  it("closes a channel created after shutdown begins", async () => {
    const { channel, connection } = createRabbitMocks();
    let resolveChannel: (value: typeof channel) => void = () => {};
    const pendingChannel = new Promise<typeof channel>((resolve) => {
      resolveChannel = resolve;
    });
    connection.createConfirmChannel.mockReturnValueOnce(pendingChannel);
    const publisher = createRabbitPublisher("amqp://localhost");
    const publication = publisher.publish(job);

    await vi.waitFor(() => expect(connection.createConfirmChannel).toHaveBeenCalledOnce());
    const closing = publisher.close();
    resolveChannel(channel);

    await expect(publication).rejects.toThrow("RabbitMQ publisher is closed");
    await expect(closing).resolves.toBeUndefined();
    expect(channel.close).toHaveBeenCalledOnce();
    expect(channel.assertQueue).not.toHaveBeenCalled();
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("closes an initializing channel and settles publication during shutdown", async () => {
    const { channel, connection } = createRabbitMocks();
    let rejectDeclaration: (error: Error) => void = () => {};
    const declarationError = new Error("channel closed during queue declaration");
    const cleanupError = new Error("channel close failed");
    channel.assertQueue.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDeclaration = reject;
        }),
    );
    channel.close.mockImplementationOnce(() => {
      rejectDeclaration(declarationError);
      return Promise.reject(cleanupError);
    });
    const publisher = createRabbitPublisher("amqp://localhost");
    const publication = publisher.publish(job);

    await vi.waitFor(() => expect(channel.assertQueue).toHaveBeenCalledOnce());
    const closing = publisher.close();

    await expect(publication).rejects.toBe(declarationError);
    await expect(closing).rejects.toBe(cleanupError);
    await expect(publisher.publish(job)).rejects.toThrow("RabbitMQ publisher is closed");
    expect(channel.close).toHaveBeenCalledOnce();
    expect(connection.close).toHaveBeenCalledOnce();
    expect(connectMock).toHaveBeenCalledOnce();
  });

  it("checks shutdown again before publishing on an initialized channel", async () => {
    const { channel, connection, sendToQueue } = createRabbitMocks();
    const publisher = createRabbitPublisher("amqp://localhost");
    const initialPublication = publisher.publish(job);

    await vi.waitFor(() => expect(sendToQueue).toHaveBeenCalledOnce());
    sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await expect(initialPublication).resolves.toBeUndefined();

    const latePublication = publisher.publish({ ...job, attempt: 2 });
    const closing = publisher.close();

    await expect(latePublication).rejects.toThrow("RabbitMQ publisher is closed");
    await expect(closing).resolves.toBeUndefined();
    expect(sendToQueue).toHaveBeenCalledOnce();
    expect(connection.createConfirmChannel).toHaveBeenCalledOnce();
    expect(channel.close).toHaveBeenCalledOnce();
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("attempts connection cleanup and aggregates close failures", async () => {
    const channelError = new Error("channel close failed");
    const connectionError = new Error("connection close failed");
    const { channel, connection, sendToQueue } = createRabbitMocks();
    channel.close.mockRejectedValueOnce(channelError);
    connection.close.mockRejectedValueOnce(connectionError);
    const publisher = createRabbitPublisher("amqp://localhost");
    const publication = publisher.publish(job);

    await vi.waitFor(() => expect(sendToQueue).toHaveBeenCalledOnce());
    sendToQueue.mock.calls[0]?.[3]?.(null, {});
    await expect(publication).resolves.toBeUndefined();

    await expect(publisher.close()).rejects.toMatchObject({
      errors: [channelError, connectionError],
    });
    expect(channel.close).toHaveBeenCalledOnce();
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("rejects pending publications after close and performs cleanup only once", async () => {
    const { channel, connection, sendToQueue } = createRabbitMocks();
    const publisher = createRabbitPublisher("amqp://localhost");
    const publication = publisher.publish(job);

    await vi.waitFor(() => expect(sendToQueue).toHaveBeenCalledOnce());
    const firstClose = publisher.close();
    const secondClose = publisher.close();

    expect(secondClose).toBe(firstClose);
    await expect(publication).rejects.toThrow("RabbitMQ publisher is closed");
    await Promise.all([firstClose, secondClose]);
    await expect(publisher.publish(job)).rejects.toThrow("RabbitMQ publisher is closed");

    expect(connectMock).toHaveBeenCalledOnce();
    expect(connection.createConfirmChannel).toHaveBeenCalledOnce();
    expect(channel.close).toHaveBeenCalledOnce();
    expect(connection.close).toHaveBeenCalledOnce();
  });
});
