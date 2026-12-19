import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startStack, type E2EStack } from "./support/stack.js";

const JOB_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 500;
const SUM_JOB = {
  type: "sum",
  payload: { numbers: [1, 2, 3] },
} as const;

interface JobResponse {
  id: string;
  status: string;
  result: unknown;
}

let stack: E2EStack;

beforeAll(async () => {
  stack = await startStack();
});

afterAll(async () => {
  await stack?.close();
});

function timeoutError(jobId: string | undefined, lastStatus: string): Error {
  return new Error(
    `Job ${jobId ?? "(not yet assigned)"} did not complete within ${JOB_TIMEOUT_MS}ms; last known status: ${lastStatus}`,
  );
}

async function requestJson<T>(
  url: string,
  deadline: number,
  jobId: string | undefined,
  lastStatus: string,
  init?: RequestInit,
): Promise<{ response: Response; body: T }> {
  const remainingMs = deadline - performance.now();
  if (remainingMs <= 0) {
    throw timeoutError(jobId, lastStatus);
  }

  const requestTimeoutMs = Math.floor(remainingMs);
  if (requestTimeoutMs < 1) {
    throw timeoutError(jobId, lastStatus);
  }
  const signal = AbortSignal.timeout(requestTimeoutMs);
  let response: Response;
  let body: T;
  try {
    response = await fetch(url, { ...init, signal });
    body = (await response.json()) as T;
  } catch (error) {
    if (signal.aborted || performance.now() >= deadline) {
      throw timeoutError(jobId, lastStatus);
    }
    throw new Error(
      `HTTP request failed for job ${jobId ?? "(not yet assigned)"}; last known status: ${lastStatus}`,
      { cause: error },
    );
  }
  if (signal.aborted || performance.now() >= deadline) {
    throw timeoutError(jobId, lastStatus);
  }
  return { response, body };
}

async function waitForJob(baseUrl: string, jobId: string, deadline: number): Promise<JobResponse> {
  let lastStatus = "pending";
  while (true) {
    const { response, body: job } = await requestJson<JobResponse>(
      `${baseUrl}/jobs/${jobId}`,
      deadline,
      jobId,
      lastStatus,
    );
    expect(response.status, `GET /jobs/${jobId} failed; last known status: ${lastStatus}`).toBe(
      200,
    );
    expect(job.id, `GET /jobs/${jobId} returned a different job ID`).toBe(jobId);
    lastStatus = job.status;

    if (lastStatus === "completed") {
      return job;
    }
    if (lastStatus !== "pending" && lastStatus !== "processing") {
      throw new Error(`Job ${jobId} reached terminal status "${lastStatus}"`);
    }

    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) {
      throw timeoutError(jobId, lastStatus);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.floor(Math.min(POLL_INTERVAL_MS, remainingMs)));
    });
  }
}

it("submits a sum job and verifies its completed result", async () => {
  const deadline = performance.now() + JOB_TIMEOUT_MS;
  const { response, body } = await requestJson<{ id: string; status: string }>(
    `${stack.baseUrl}/jobs`,
    deadline,
    undefined,
    "not submitted",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(SUM_JOB),
    },
  );

  expect(response.status, "POST /jobs should accept the job with HTTP 202").toBe(202);
  const jobId = body.id;
  expect(jobId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  expect(body.status).toBe("pending");

  const job = await waitForJob(stack.baseUrl, jobId, deadline);
  expect(job.id).toBe(jobId);
  expect(job.status).toBe("completed");
  expect(job.result).toEqual({ sum: 6 });
});
