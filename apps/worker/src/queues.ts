import { Buffer } from "node:buffer";
import { QUEUES, type JobMessage } from "@jobs/shared";
import type { Channel, ConfirmChannel } from "amqplib";

export async function declareQueues(channel: Pick<Channel, "assertQueue">): Promise<void> {
  await channel.assertQueue(QUEUES.JOBS, { durable: true });
  await channel.assertQueue(QUEUES.RETRY, {
    durable: true,
    messageTtl: 10_000,
    deadLetterExchange: "",
    deadLetterRoutingKey: QUEUES.JOBS,
  });
  await channel.assertQueue(QUEUES.DEAD, { durable: true });
}

interface PublishChannel extends Pick<ConfirmChannel, "sendToQueue"> {
  on(event: "error", listener: (error: Error) => void): void;
  off(event: "error", listener: (error: Error) => void): void;
}
type Confirmation = (error: unknown) => void;

const pendingByChannel = new WeakMap<
  PublishChannel,
  { confirmations: Set<Confirmation>; onError: (error: Error) => void }
>();

export function publishJob(
  channel: PublishChannel,
  queue: (typeof QUEUES)[keyof typeof QUEUES],
  message: JobMessage,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let pending = pendingByChannel.get(channel);
    if (!pending) {
      const confirmations = new Set<Confirmation>();
      const onError = (error: Error) => {
        for (const confirm of confirmations) {
          confirm(error);
        }
      };
      pending = { confirmations, onError };
      pendingByChannel.set(channel, pending);
      channel.on("error", onError);
    }

    const { confirmations, onError } = pending;
    const confirm: Confirmation = (error) => {
      if (!confirmations.delete(confirm)) {
        return;
      }
      if (confirmations.size === 0) {
        channel.off("error", onError);
        pendingByChannel.delete(channel);
      }
      if (error == null) {
        resolve();
      } else {
        reject(error instanceof Error ? error : new Error("RabbitMQ publication failed"));
      }
    };

    confirmations.add(confirm);
    try {
      channel.sendToQueue(
        queue,
        Buffer.from(JSON.stringify(message)),
        { contentType: "application/json", persistent: true },
        confirm,
      );
    } catch (error) {
      confirm(error instanceof Error ? error : new Error("RabbitMQ publication failed"));
    }
  });
}
