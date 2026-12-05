import { JobMessage, QUEUES } from "@jobs/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  getJob,
  POLL_INTERVAL_MS,
  postJob,
  waitForQueueCount,
} from "./support/api.js";
import { startStack, type E2EStack } from "./support/stack.js";

// jobs.retry has a 10-second TTL; allow a small scheduling margin.
const MINIMUM_RETRY_DELAY_MS = 9_000;

interface JobDetails {
  id: string;
  status: string;
  attempts: number;
  error: string | null;
  finished_at: string | null;
}

async function waitForFailedAttempt(
  baseUrl: string,
  id: string,
  attempt: number,
): Promise<JobDetails> {
  return await vi.waitFor(
    async () => {
      const job = await getJob<JobDetails>(baseUrl, id);
      expect(job).toMatchObject({ status: "pending", attempts: attempt });
      expect(job.error).toEqual(expect.any(String));
      return job;
    },
    { timeout: DEFAULT_WAIT_TIMEOUT_MS, interval: POLL_INTERVAL_MS },
  );
}

describe("retry and dead-letter delivery", () => {
  let stack: E2EStack;

  beforeAll(async () => {
    stack = await startStack();
  });

  afterAll(async () => {
    await stack?.close();
  });

  it("retries twice with the broker delay, then dead-letters the third failure", async () => {
    // Both values are finite and pass validation, but their sum overflows to Infinity.
    const response = await postJob(stack.baseUrl, {
      type: "sum",
      payload: { numbers: [1e308, 1e308] },
    });
    expect(response.status).toBe(202);
    const { id } = (await response.json()) as { id: string };

    await waitForFailedAttempt(stack.baseUrl, id, 1);
    await waitForQueueCount(stack.channel, QUEUES.RETRY, 1);
    const retryObservedAt = performance.now();

    await waitForFailedAttempt(stack.baseUrl, id, 2);
    expect(performance.now() - retryObservedAt).toBeGreaterThanOrEqual(MINIMUM_RETRY_DELAY_MS);
    await waitForQueueCount(stack.channel, QUEUES.RETRY, 1);

    // The worker publishes the dead letter before marking the row failed.
    await vi.waitFor(
      async () => {
        const job = await getJob<JobDetails>(stack.baseUrl, id);
        // processSumJob throws this message when the computed sum is not finite.
        expect(job).toMatchObject({
          status: "failed",
          attempts: 3,
          error: "Sum job result is not finite",
        });
        expect(job.finished_at).toEqual(expect.any(String));
      },
      { timeout: DEFAULT_WAIT_TIMEOUT_MS, interval: POLL_INTERVAL_MS },
    );

    await waitForQueueCount(stack.channel, QUEUES.DEAD, 1);
    const message = await stack.channel.get(QUEUES.DEAD, { noAck: true });
    if (message === false) {
      throw new Error("Expected a dead-letter message");
    }
    expect(JobMessage.parse(JSON.parse(message.content.toString("utf8")))).toMatchObject({
      type: "sum",
      jobId: id,
      attempt: 3,
      payload: { numbers: [1e308, 1e308] },
    });

    expect((await stack.channel.checkQueue(QUEUES.JOBS)).messageCount).toBe(0);
    expect((await stack.channel.checkQueue(QUEUES.RETRY)).messageCount).toBe(0);
    // Give any delayed redelivery time to appear; the job must stay failed.
    await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
    expect(await getJob<JobDetails>(stack.baseUrl, id)).toMatchObject({
      status: "failed",
      attempts: 3,
    });
  });
});
