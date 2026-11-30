import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { declareQueues, publishJob, QUEUES, type JobMessage } from "@jobs/shared";
import type { ConfirmChannel } from "amqplib";
import { describe, expect, it, vi } from "vitest";

const job: JobMessage = {
  version: 1,
  jobId: "94c1923a-5361-4230-9904-5949ec415ad4",
  attempt: 1,
  type: "sum",
  payload: { numbers: [1, 2] },
};

describe("RabbitMQ queues", () => {
  it("declares durable queues and routes expired retry messages back to jobs", async () => {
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

  function createChannel() {
    const sendToQueue = vi.fn<ConfirmChannel["sendToQueue"]>().mockReturnValue(false);
    const channel = Object.assign(new EventEmitter(), { sendToQueue });
    return { channel, sendToQueue };
  }

  it.each(Object.values(QUEUES))(
    "publishes persistent JSON to %s and waits for ACK",
    async (queue) => {
      const { channel, sendToQueue } = createChannel();
      const publication = publishJob(channel, queue, job);

      expect(sendToQueue).toHaveBeenCalledExactlyOnceWith(
        queue,
        Buffer.from(JSON.stringify(job)),
        { contentType: "application/json", persistent: true },
        expect.any(Function),
      );
      expect(channel.listenerCount("error")).toBe(1);
      expect(channel.listenerCount("close")).toBe(1);
      sendToQueue.mock.calls[0][3]?.(null, {});
      await expect(publication).resolves.toBeUndefined();
      expect(channel.listenerCount("error")).toBe(1);
      expect(channel.listenerCount("close")).toBe(1);
    },
  );

  it("settles concurrent publishes independently when one receives a NACK", async () => {
    const { channel, sendToQueue } = createChannel();
    const first = publishJob(channel, QUEUES.JOBS, job);
    const second = publishJob(channel, QUEUES.JOBS, { ...job, attempt: 2 });
    const error = new Error("message nacked");

    sendToQueue.mock.calls[1][3]?.(null, {});
    await expect(second).resolves.toBeUndefined();
    expect(channel.listenerCount("error")).toBe(1);
    expect(channel.listenerCount("close")).toBe(1);

    sendToQueue.mock.calls[0][3]?.(error, {});
    await expect(first).rejects.toBe(error);
    expect(channel.listenerCount("error")).toBe(1);
    expect(channel.listenerCount("close")).toBe(1);
  });

  it("rejects outstanding publishes when the channel emits an error", async () => {
    const { channel, sendToQueue } = createChannel();
    const first = publishJob(channel, QUEUES.JOBS, job);
    const second = publishJob(channel, QUEUES.JOBS, job);
    const error = new Error("Channel failed");

    expect(channel.listenerCount("error")).toBe(1);
    channel.emit("error", error);
    sendToQueue.mock.calls[0][3]?.(new Error("channel closed"), {});
    await expect(first).rejects.toBe(error);
    await expect(second).rejects.toBe(error);
    expect(channel.listenerCount("error")).toBe(1);
    expect(channel.listenerCount("close")).toBe(1);
  });

  it("rejects pending publications when the channel closes before confirmation", async () => {
    const { channel, sendToQueue } = createChannel();
    const publication = publishJob(channel, QUEUES.JOBS, job);

    channel.emit("close");
    await expect(publication).rejects.toThrow("RabbitMQ publishing channel closed");
    sendToQueue.mock.calls[0][3]?.(null, {});
    expect(channel.listenerCount("error")).toBe(1);
    expect(channel.listenerCount("close")).toBe(1);
  });

  it("rejects future publications after a channel failure", async () => {
    const { channel, sendToQueue } = createChannel();
    const publication = publishJob(channel, QUEUES.JOBS, job);
    const error = new Error("Channel failed");

    channel.emit("error", error);
    await expect(publication).rejects.toBe(error);
    await expect(publishJob(channel, QUEUES.JOBS, job)).rejects.toBe(error);
    expect(sendToQueue).toHaveBeenCalledOnce();
  });

  it("rejects and cleans up when sending on a closed channel throws", async () => {
    const { channel, sendToQueue } = createChannel();
    const error = new Error("Channel already closed");
    sendToQueue.mockImplementationOnce(() => {
      throw error;
    });

    await expect(publishJob(channel, QUEUES.JOBS, job)).rejects.toBe(error);
    expect(channel.listenerCount("error")).toBe(1);
    expect(channel.listenerCount("close")).toBe(1);
  });
});
