import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import type { JobRequest, QUEUES } from "@jobs/shared";
import type { Channel } from "amqplib";
import { expect, vi } from "vitest";
import type { createApp } from "../../apps/api/src/app.js";

export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const POLL_INTERVAL_MS = 100;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export interface RunningApi {
  baseUrl: string;
  close(): Promise<void>;
}

export function localHttpUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

export async function availablePort(): Promise<number> {
  // Reserve a free port and release it so a real service can bind it.
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return address.port;
}

export async function startApi(app: ReturnType<typeof createApp>): Promise<RunningApi> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: localHttpUrl(port),
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        // Fetch keeps sockets alive; close them so server.close() resolves.
        server.closeAllConnections();
      });
    },
  };
}

export async function postJob(baseUrl: string, body: JobRequest): Promise<Response> {
  return await fetch(`${baseUrl}/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function getJob<T>(baseUrl: string, id: string): Promise<T> {
  const response = await fetch(`${baseUrl}/jobs/${id}`);
  expect(response.status).toBe(200);
  return (await response.json()) as T;
}

export async function waitForQueueCount(
  channel: Channel,
  queue: QueueName,
  count: number,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
): Promise<void> {
  await vi.waitFor(
    async () => {
      expect((await channel.checkQueue(queue)).messageCount).toBe(count);
    },
    { timeout: timeoutMs, interval: POLL_INTERVAL_MS },
  );
}
