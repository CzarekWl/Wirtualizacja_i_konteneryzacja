import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { declareQueues, publishJob, QUEUES, type JobMessage } from "@jobs/shared";
import { connect } from "amqplib";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { DEFAULT_WAIT_TIMEOUT_MS, POLL_INTERVAL_MS, waitForQueueCount } from "./support/api.js";
import { createRabbitMqCredentials, rabbitMqUrl, startRabbitMq } from "./support/containers.js";

const RETRY_TTL_MS = 10_000;
// 10s TTL plus margin for broker scheduling.
const RETRY_WAIT_TIMEOUT_MS = 15_000;

let credentials: ReturnType<typeof createRabbitMqCredentials>;
let rabbitmq: Awaited<ReturnType<typeof startRabbitMq>>;
let url: string;
let job: JobMessage;

beforeAll(async () => {
  credentials = createRabbitMqCredentials();
  rabbitmq = await startRabbitMq(credentials);
  url = rabbitMqUrl(credentials, rabbitmq);
  job = {
    version: 1,
    jobId: randomUUID(),
    attempt: 1,
    type: "sum",
    payload: { numbers: [1, 2] },
  };
});

afterAll(async () => {
  await rabbitmq?.stop();
});

it("keeps queues and persistent messages across a restart and routes expired retries", async () => {
  const beforeRestart = await connect(url);
  try {
    const channel = await beforeRestart.createConfirmChannel();
    await declareQueues(channel);
    await publishJob(channel, QUEUES.JOBS, job);
  } finally {
    await beforeRestart.close();
  }

  await rabbitmq.restart();

  // Testcontainers assigns a new host port on restart, so rebuild the URL.
  const restartedUrl = rabbitMqUrl(credentials, rabbitmq);
  const afterRestart = await vi.waitFor(() => connect(restartedUrl, { timeout: 1_000 }), {
    timeout: DEFAULT_WAIT_TIMEOUT_MS,
    interval: POLL_INTERVAL_MS,
  });
  try {
    const channel = await afterRestart.createConfirmChannel();
    for (const queue of Object.values(QUEUES)) {
      expect(await channel.checkQueue(queue)).toMatchObject({ queue });
    }

    const saved = await channel.get(QUEUES.JOBS, { noAck: true });
    expect(saved).toMatchObject({
      content: Buffer.from(JSON.stringify(job)),
      properties: { deliveryMode: 2 },
    });

    const retryJob = { ...job, attempt: 2 };
    const started = performance.now();
    // jobs.retry holds messages for 10 seconds before dead-lettering them back to jobs.
    await publishJob(channel, QUEUES.RETRY, retryJob);
    expect(await channel.get(QUEUES.JOBS, { noAck: true })).toBe(false);

    await waitForQueueCount(channel, QUEUES.JOBS, 1, RETRY_WAIT_TIMEOUT_MS);
    expect(performance.now() - started).toBeGreaterThanOrEqual(RETRY_TTL_MS);

    // RabbitMQ adds these headers when the retry TTL expires.
    const retried = await channel.get(QUEUES.JOBS, { noAck: true });
    expect(retried).toMatchObject({
      content: Buffer.from(JSON.stringify(retryJob)),
      properties: {
        headers: { "x-first-death-queue": QUEUES.RETRY, "x-first-death-reason": "expired" },
      },
    });
    expect(await channel.checkQueue(QUEUES.RETRY)).toMatchObject({ messageCount: 0 });
  } finally {
    await afterRestart.close();
  }
});
