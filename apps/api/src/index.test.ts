import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { JobMessage, startMetricsServer } from "@jobs/shared";
import { createApp } from "./app.js";
import { createApiMetrics } from "./metrics.js";

interface TestClient {
  query(statement: string): Promise<unknown>;
  release(destroy?: boolean): void;
}

async function withTemporaryServer(
  app: ReturnType<typeof createApp>,
  action: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const testServer = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => testServer.once("listening", resolve));
  const address = testServer.address() as AddressInfo;

  try {
    await action(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      testServer.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

describe("API endpoints", () => {
  let server: Server;
  let baseUrl: string;
  const metrics = createApiMetrics();
  const query = vi.fn<(statement: string) => Promise<unknown>>();
  const insertJob =
    vi.fn<
      (statement: string, values: string[]) => Promise<{ rows: { id: string; status: string }[] }>
    >();
  const release = vi.fn<(destroy?: boolean) => void>();
  const connect = vi.fn<() => Promise<TestClient>>();
  const publish = vi.fn<(message: unknown) => Promise<void>>();
  const sumJob = { type: "sum", payload: { numbers: [1, 2] } };
  const createdJob = { id: "94c1923a-5361-4230-9904-5949ec415ad4", status: "pending" };
  const fullJob = {
    id: createdJob.id,
    type: "sum",
    payload: { numbers: [1, 2] },
    status: "completed",
    result: { sum: 3 },
    error: null,
    attempts: 1,
    created_at: new Date("2026-11-27T10:00:00.000Z"),
    started_at: new Date("2026-11-27T10:01:00.000Z"),
    finished_at: new Date("2026-11-27T10:02:00.000Z"),
  };

  function postJob(body: unknown) {
    return fetch(`${baseUrl}/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  function getJob(id: string) {
    return fetch(`${baseUrl}/jobs/${id}`);
  }

  beforeAll(async () => {
    const app = createApp(
      { connect, query: insertJob },
      { publish, close: vi.fn(async () => {}) },
      metrics,
    );
    app.set("env", "production");
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));

    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  beforeEach(() => {
    query.mockReset();
    insertJob.mockReset().mockResolvedValue({ rows: [createdJob] });
    publish.mockReset().mockResolvedValue();
    release.mockReset();
    connect.mockReset().mockResolvedValue({ query, release });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it("returns 200 and the expected JSON from /health", async () => {
    const response = await fetch(`${baseUrl}/health`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.text()).toBe('{"status":"ok"}');
  });

  it("inserts a pending job with parameterized values and returns 202", async () => {
    const response = await postJob(sumJob);

    expect(insertJob).toHaveBeenCalledExactlyOnceWith(
      "INSERT INTO jobs (type, payload, status) VALUES ($1, $2, 'pending') RETURNING id, status",
      ["sum", JSON.stringify(sumJob.payload)],
    );
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      version: 1,
      jobId: createdJob.id,
      attempt: 1,
      ...sumJob,
    });
    expect(insertJob.mock.invocationCallOrder[0]).toBeLessThan(
      publish.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual(createdJob);
  });

  it("validates the RabbitMQ message using JobMessage.parse before publishing", async () => {
    const parse = vi.spyOn(JobMessage, "parse");

    const response = await postJob(sumJob);

    expect(parse).toHaveBeenCalledExactlyOnceWith({
      version: 1,
      jobId: createdJob.id,
      attempt: 1,
      ...sumJob,
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(202);
    parse.mockRestore();
  });

  it("does not publish a message when the database insert fails", async () => {
    insertJob.mockRejectedValueOnce(new Error("database unavailable"));

    const response = await postJob(sumJob);

    expect(response.status).toBe(500);
    expect(publish).not.toHaveBeenCalled();
  });

  it("does not publish an invalid job message", async () => {
    insertJob.mockResolvedValueOnce({ rows: [{ id: "not-a-uuid", status: "pending" }] });

    const response = await postJob(sumJob);

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to create job" });
    expect(publish).not.toHaveBeenCalled();
  });

  it("returns a generic 500 response when RabbitMQ publishing fails", async () => {
    const jobStatuses = new Map<string, string>();
    insertJob.mockImplementation((statement, values) => {
      if (statement.startsWith("INSERT INTO jobs")) {
        jobStatuses.set(createdJob.id, "pending");
        return Promise.resolve({ rows: [createdJob] });
      }
      if (statement.startsWith("UPDATE jobs")) {
        const [id] = values;
        if (id && jobStatuses.get(id) === "pending") {
          jobStatuses.set(id, "failed");
        }
      }
      return Promise.resolve({ rows: [] });
    });
    publish.mockRejectedValueOnce(new Error("private RabbitMQ credentials"));

    const response = await postJob(sumJob);
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(body).toBe('{"error":"Failed to create job"}');
    expect(body).not.toContain("RabbitMQ");
    expect(insertJob).toHaveBeenNthCalledWith(
      2,
      "UPDATE jobs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1 AND status = 'pending'",
      [createdJob.id, "RabbitMQ publication failed or its confirmation was lost"],
    );
    expect(jobStatuses.get(createdJob.id)).toBe("failed");
  });

  it("allows later jobs after a publish failure and preserves the successful response", async () => {
    publish.mockRejectedValueOnce(new Error("connection failed")).mockResolvedValueOnce(undefined);

    const failedResponse = await postJob(sumJob);
    const recoveredResponse = await postJob(sumJob);

    expect(failedResponse.status).toBe(500);
    expect(await failedResponse.json()).toEqual({ error: "Failed to create job" });
    expect(recoveredResponse.status).toBe(202);
    expect(await recoveredResponse.json()).toEqual(createdJob);
    expect(insertJob).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("supports a function publisher and job creation without a publisher", async () => {
    const functionPublisher = vi.fn<(message: unknown) => Promise<void>>().mockResolvedValue();
    const functionPublisherApp = createApp({ connect, query: insertJob }, functionPublisher);

    await withTemporaryServer(functionPublisherApp, async (url) => {
      const response = await fetch(`${url}/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(sumJob),
      });

      expect(response.status).toBe(202);
      expect(functionPublisher).toHaveBeenCalledExactlyOnceWith({
        version: 1,
        jobId: createdJob.id,
        attempt: 1,
        ...sumJob,
      });
    });

    const appWithoutPublisher = createApp({ connect, query: insertJob });
    await withTemporaryServer(appWithoutPublisher, async (url) => {
      const response = await fetch(`${url}/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(sumJob),
      });

      expect(response.status).toBe(202);
      expect(await response.json()).toEqual(createdJob);
    });
    expect(insertJob).toHaveBeenCalledTimes(2);
  });

  it("accepts a maximum-length CSV that exceeds the default JSON limit", async () => {
    const payload = { csv: "☃".repeat(200_000) };
    const response = await postJob({ type: "csv_stats", payload });

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual(createdJob);
    expect(insertJob.mock.calls[0]?.[1]).toEqual(["csv_stats", JSON.stringify(payload)]);
  });

  it("returns 413 without querying the database when the JSON body exceeds the route limit", async () => {
    const response = await postJob({ type: "csv_stats", payload: { csv: "x".repeat(2_097_152) } });

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "Request body too large" });
    expect(insertJob).not.toHaveBeenCalled();
  });

  it("handles parser errors before route matching without a route context", async () => {
    using warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const response = await fetch(`${baseUrl}/health`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"invalid":}',
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid request body" });
    expect(warning).toHaveBeenCalledExactlyOnceWith("Invalid request body", {
      method: "POST",
      route: undefined,
      status: 400,
    });
  });

  it("returns safe JSON for malformed JSON without logging request content", async () => {
    using warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const response = await fetch(`${baseUrl}/jobs?token=private-query-value`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"password":"private-body-value",}',
    });

    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ error: "Invalid request body" });
    expect(warning).toHaveBeenCalledExactlyOnceWith("Invalid request body", {
      method: "POST",
      route: "/jobs",
      status: 400,
    });
    expect(insertJob).not.toHaveBeenCalled();
  });

  it("returns JSON for an unsupported request body encoding", async () => {
    const response = await fetch(`${baseUrl}/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=iso-8859-1" },
      body: JSON.stringify(sumJob),
    });

    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({ error: "Unsupported request body encoding" });
    expect(insertJob).not.toHaveBeenCalled();
  });

  it("returns 400 with Zod validation errors without querying the database", async () => {
    const response = await postJob({ type: "sum", payload: { numbers: [] } });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      errors: [{ code: "too_small", path: ["payload", "numbers"] }],
    });
    expect(insertJob).not.toHaveBeenCalled();
  });

  it.each([
    ["a NUL character", "name\nA\u0000B"],
    ["an unpaired high surrogate", "name\n\uD83D"],
    ["an unpaired low surrogate", "name\n\uDE00"],
  ])("rejects CSV containing %s before querying the database", async (_description, csv) => {
    const response = await postJob({ type: "csv_stats", payload: { csv } });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      errors: [{ code: "custom", path: ["payload", "csv"] }],
    });
    expect(insertJob).not.toHaveBeenCalled();
  });

  it("accepts CSV containing an emoji and passes it to the database unchanged", async () => {
    const payload = { csv: "name\n😀" };
    const response = await postJob({ type: "csv_stats", payload });

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual(createdJob);
    expect(insertJob).toHaveBeenCalledTimes(1);
    expect(insertJob.mock.calls[0]?.[1]).toEqual(["csv_stats", JSON.stringify(payload)]);
  });

  it("returns a generic 500 response when inserting a job fails", async () => {
    using logError = vi.spyOn(console, "error").mockImplementation(() => {});
    const databaseError = Object.assign(new Error("private database details"), { status: 400 });
    insertJob.mockRejectedValueOnce(databaseError);

    const response = await postJob(sumJob);

    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ error: "Failed to create job" });
    expect(logError).toHaveBeenCalledExactlyOnceWith("Failed to create job", {
      method: "POST",
      route: "/jobs",
      status: 500,
    });
  });

  it("returns the full job record for an existing job", async () => {
    insertJob.mockResolvedValueOnce({ rows: [fullJob] });

    const response = await getJob(fullJob.id);

    expect(insertJob).toHaveBeenCalledExactlyOnceWith("SELECT * FROM jobs WHERE id = $1", [
      fullJob.id,
    ]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ...fullJob,
      created_at: fullJob.created_at.toISOString(),
      started_at: fullJob.started_at.toISOString(),
      finished_at: fullJob.finished_at.toISOString(),
    });
  });

  it("returns 400 for a malformed job ID without querying the database", async () => {
    const response = await getJob("not-a-uuid");

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid job ID" });
    expect(insertJob).not.toHaveBeenCalled();
  });

  it("returns 404 for a valid job ID that does not exist", async () => {
    insertJob.mockResolvedValueOnce({ rows: [] });

    const response = await getJob("550e8400-e29b-41d4-a716-446655440000");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Job not found" });
  });

  it("returns a generic 500 response when retrieving a job fails", async () => {
    using logError = vi.spyOn(console, "error").mockImplementation(() => {});
    const databaseError = Object.assign(new Error("database credentials must not be exposed"), {
      status: 400,
    });
    insertJob.mockRejectedValueOnce(databaseError);

    const response = await getJob(fullJob.id);
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(body).toBe('{"error":"Failed to retrieve job"}');
    expect(logError).toHaveBeenCalledExactlyOnceWith("Failed to retrieve job", {
      method: "GET",
      route: "/jobs/:id",
      status: 500,
    });
  });

  it("returns 200 when the database readiness query succeeds", async () => {
    query.mockResolvedValueOnce({ rows: [{ "?column?": 1 }] });

    const response = await fetch(`${baseUrl}/health/ready`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(query).toHaveBeenCalledWith("SELECT 1");
    expect(release).toHaveBeenCalledWith(false);
  });

  it("returns a generic 503 response when the database readiness query fails", async () => {
    query.mockRejectedValueOnce(new Error("database credentials must not be exposed"));

    const response = await fetch(`${baseUrl}/health/ready`);
    const body = await response.text();

    expect(response.status).toBe(503);
    expect(body).toBe('{"status":"error","database":"unavailable"}');
    expect(body).not.toContain("credentials");
    expect(release).toHaveBeenCalledWith(false);
  });

  it("logs only safe details when releasing a client fails after sending headers", async () => {
    using logError = vi.spyOn(console, "error").mockImplementation(() => {});
    release.mockImplementationOnce(() => {
      throw new Error("private database details");
    });

    const response = await fetch(`${baseUrl}/health/ready`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    await vi.waitFor(() => {
      expect(logError).toHaveBeenNthCalledWith(1, "Request failed after headers were sent", {
        method: "GET",
        route: "/health/ready",
        status: 200,
      });
      expect(logError).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ message: "Internal server error", stack: undefined }),
      );
    });
    expect(JSON.stringify(logError.mock.calls)).not.toContain("private database details");
  });

  it("returns 503 when acquiring a database client fails", async () => {
    connect.mockRejectedValueOnce(new Error("database connection failed"));

    const response = await fetch(`${baseUrl}/health/ready`);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "error", database: "unavailable" });
    expect(query).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it("returns 503 and destroys the connection when the readiness query times out", async () => {
    let rejectQuery: ((error: Error) => void) | undefined;
    query.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectQuery = reject;
        }),
    );
    release.mockImplementationOnce((destroy?: boolean) => {
      if (destroy) {
        rejectQuery?.(new Error("client destroyed after query timeout"));
      }
    });

    const response = await fetch(`${baseUrl}/health/ready`);
    const body = await response.text();

    expect(response.status).toBe(503);
    expect(body).toBe('{"status":"error","database":"unavailable"}');
    expect(release).toHaveBeenCalledWith(true);
  }, 10_000);

  it("returns 404 and JSON for an unknown route", async () => {
    const response = await fetch(`${baseUrl}/unknown-route`);

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ error: "Not found" });
  });

  it("does not expose /metrics on the public API and records metrics on the internal server", async () => {
    await postJob(sumJob);
    const publicMetrics = await fetch(`${baseUrl}/metrics`);
    expect(publicMetrics.status).toBe(404);

    const metricsServer = await startMetricsServer(0, metrics.register);
    const { port } = metricsServer.address() as AddressInfo;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/metrics`);
      const body = await response.text();

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/plain");
      expect(body).toContain("process_cpu_");
      expect(body).toContain('http_requests_total{method="POST",route="/jobs",status_code="202"}');
      expect(body).toContain(
        'http_request_duration_seconds_count{method="POST",route="/jobs",status_code="202"}',
      );
      expect(body).toContain('jobs_published_total{type="sum"}');

      const notFound = await fetch(`http://127.0.0.1:${port}/health`);
      expect(notFound.status).toBe(404);
    } finally {
      await new Promise<void>((resolve, reject) => {
        metricsServer.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
