import { Buffer } from "node:buffer";
import type { JobMessage } from "./messages.js";

export const QUEUES = {
  JOBS: "jobs",
  RETRY: "jobs.retry",
  DEAD: "jobs.dead",
} as const;

interface QueueChannel {
  assertQueue(
    queue: string,
    options?: {
      durable?: boolean;
      messageTtl?: number;
      deadLetterExchange?: string;
      deadLetterRoutingKey?: string;
    },
  ): Promise<unknown>;
}

export async function declareQueues(channel: QueueChannel): Promise<void> {
  await channel.assertQueue(QUEUES.JOBS, { durable: true });
  await channel.assertQueue(QUEUES.RETRY, {
    durable: true,
    messageTtl: 10_000,
    deadLetterExchange: "",
    deadLetterRoutingKey: QUEUES.JOBS,
  });
  await channel.assertQueue(QUEUES.DEAD, { durable: true });
}

interface PublishChannel {
  sendToQueue(
    queue: string,
    content: Buffer,
    options: { contentType: string; persistent: boolean; mandatory?: boolean },
    callback: (error: unknown) => void,
  ): boolean;
  on(event: "error", listener: (error: Error) => void): void;
  on(event: "close", listener: () => void): void;
}

type Confirmation = (error: unknown) => void;

const pendingByChannel = new WeakMap<
  PublishChannel,
  {
    confirmations: Set<Confirmation>;
    failure: Error | undefined;
  }
>();

export function failPendingPublishes(channel: PublishChannel, error: Error): void {
  const pending = pendingByChannel.get(channel);
  if (!pending) {
    return;
  }

  pending.failure ??= error;
  for (const confirm of [...pending.confirmations]) {
    confirm(pending.failure);
  }
}

export function publishJob(
  channel: PublishChannel,
  queue: (typeof QUEUES)[keyof typeof QUEUES],
  message: JobMessage,
  options?: { mandatory: boolean },
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let pending = pendingByChannel.get(channel);
    if (!pending) {
      const confirmations = new Set<Confirmation>();
      const state = { confirmations, failure: undefined as Error | undefined };
      const onError = (error: Error) => {
        failPendingPublishes(channel, error);
      };
      const onClose = () => {
        failPendingPublishes(channel, new Error("RabbitMQ publishing channel closed"));
      };
      pending = state;
      pendingByChannel.set(channel, pending);
      channel.on("error", onError);
      channel.on("close", onClose);
    }

    if (pending.failure) {
      reject(pending.failure);
      return;
    }

    const { confirmations } = pending;
    const confirm: Confirmation = (error) => {
      if (!confirmations.delete(confirm)) {
        return;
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
        { contentType: "application/json", persistent: true, ...options },
        confirm,
      );
    } catch (error) {
      confirm(error instanceof Error ? error : new Error("RabbitMQ publication failed"));
    }
  });
}
