import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { vi } from "vitest";
import { declareQueues, failPendingPublishes, publishJob, QUEUES } from "./queues.js";
import type { JobMessage } from "./messages.js";

const job: JobMessage = {
  version: 1,
  jobId: "94c1923a-5361-4230-9904-5949ec415ad4",
  attempt: 1,
  type: "sum",
  payload: { numbers: [1, 2] },
};

function createChannel() {
  const sendToQueue = vi
    .fn<
      (
        queue: string,
        content: Buffer,
        options: { contentType: string; persistent: boolean },
        callback: (error: unknown) => void,
      ) => boolean
    >()
    .mockReturnValue(false);
  const channel = Object.assign(new EventEmitter(), { sendToQueue });
  return { channel, sendToQueue };
}

describe("QUEUES", () => {
  it("exposes the three queue names", () => {
    expect(QUEUES.JOBS).toBe("jobs");
    expect(QUEUES.RETRY).toBe("jobs.retry");
    expect(QUEUES.DEAD).toBe("jobs.dead");
  });
});

describe("queue declarations", () => {
  it("declares durable queues with retry dead-letter settings", async () => {
    const assertQueue = vi.fn().mockResolvedValue({});

    await declareQueues({ assertQueue });

    expect(assertQueue.mock.calls).toEqual([
      [QUEUES.JOBS, { durable: true }],
      [
        QUEUES.RETRY,
        {
          durable: true,
          messageTtl: 10_000,
          deadLetterExchange: "",
          deadLetterRoutingKey: QUEUES.JOBS,
        },
      ],
      [QUEUES.DEAD, { durable: true }],
    ]);
  });

  it("stops declaring queues when a declaration fails", async () => {
    const error = new Error("queue declaration failed");
    const assertQueue = vi.fn().mockRejectedValueOnce(error);

    await expect(declareQueues({ assertQueue })).rejects.toBe(error);
    expect(assertQueue).toHaveBeenCalledOnce();
  });
});

describe("job publishing", () => {
  it("ignores channel failures when no publications are pending", () => {
    const { channel, sendToQueue } = createChannel();

    expect(() => failPendingPublishes(channel, new Error("channel failed"))).not.toThrow();
    expect(sendToQueue).not.toHaveBeenCalled();
  });

  it("publishes persistent JSON and resolves on its confirmation", async () => {
    const { channel, sendToQueue } = createChannel();
    const publication = publishJob(channel, QUEUES.JOBS, job);

    expect(sendToQueue).toHaveBeenCalledExactlyOnceWith(
      QUEUES.JOBS,
      Buffer.from(JSON.stringify(job)),
      { contentType: "application/json", persistent: true },
      expect.any(Function),
    );
    expect(channel.listenerCount("error")).toBe(1);
    expect(channel.listenerCount("close")).toBe(1);

    const confirm = sendToQueue.mock.calls[0]?.[3];
    confirm?.(null);
    await expect(publication).resolves.toBeUndefined();
    confirm?.(new Error("duplicate confirmation"));
    expect(channel.listenerCount("error")).toBe(1);
    expect(channel.listenerCount("close")).toBe(1);
    const channelError = new Error("channel failed after confirmation");
    channel.emit("error", channelError);
    await expect(publishJob(channel, QUEUES.JOBS, job)).rejects.toBe(channelError);
    expect(sendToQueue).toHaveBeenCalledOnce();
  });

  it("settles concurrent publishes independently", async () => {
    const { channel, sendToQueue } = createChannel();
    const first = publishJob(channel, QUEUES.JOBS, job);
    const second = publishJob(channel, QUEUES.RETRY, { ...job, attempt: 2 });
    const error = new Error("message nacked");

    sendToQueue.mock.calls[1]?.[3]?.(null);
    await expect(second).resolves.toBeUndefined();
    sendToQueue.mock.calls[0]?.[3]?.(error);
    await expect(first).rejects.toBe(error);
    expect(sendToQueue).toHaveBeenCalledTimes(2);
    expect(channel.listenerCount("error")).toBe(1);
  });

  it.each([
    ["an Error", new Error("message nacked"), "message nacked"],
    ["a non-Error value", "message nacked", "RabbitMQ publication failed"],
  ])("rejects confirmations containing %s", async (_description, nack, message) => {
    const { channel, sendToQueue } = createChannel();
    const publication = publishJob(channel, QUEUES.JOBS, job);

    sendToQueue.mock.calls[0]?.[3]?.(nack);

    await expect(publication).rejects.toThrow(message);
  });

  it("rejects pending and future publishes after a channel error", async () => {
    const { channel, sendToQueue } = createChannel();
    const pending = publishJob(channel, QUEUES.JOBS, job);
    const error = new Error("channel failed");

    channel.emit("error", error);
    await expect(pending).rejects.toBe(error);
    sendToQueue.mock.calls[0]?.[3]?.(null);
    await expect(publishJob(channel, QUEUES.JOBS, job)).rejects.toBe(error);
    expect(sendToQueue).toHaveBeenCalledOnce();
  });

  it("rejects pending and future publishes after channel closure", async () => {
    const { channel, sendToQueue } = createChannel();
    const pending = publishJob(channel, QUEUES.JOBS, job);

    channel.emit("close");
    await expect(pending).rejects.toThrow("RabbitMQ publishing channel closed");
    sendToQueue.mock.calls[0]?.[3]?.(null);
    await expect(publishJob(channel, QUEUES.JOBS, job)).rejects.toThrow(
      "RabbitMQ publishing channel closed",
    );
    expect(sendToQueue).toHaveBeenCalledOnce();
  });

  it("rejects and cleans up when sending throws", async () => {
    const { channel, sendToQueue } = createChannel();
    const error = new Error("channel is closed");
    sendToQueue.mockImplementationOnce(() => {
      throw error;
    });

    await expect(publishJob(channel, QUEUES.JOBS, job)).rejects.toBe(error);
    expect(channel.listenerCount("error")).toBe(1);
    expect(channel.listenerCount("close")).toBe(1);
  });

  it("normalizes non-Error values thrown by sendToQueue", async () => {
    const { channel, sendToQueue } = createChannel();
    const sendFailure: unknown = "channel is closed";
    sendToQueue.mockImplementationOnce(() => {
      throw sendFailure;
    });

    await expect(publishJob(channel, QUEUES.JOBS, job)).rejects.toThrow(
      "RabbitMQ publication failed",
    );
    expect(sendToQueue).toHaveBeenCalledOnce();
  });
});
