import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createWorkerMetrics, startMetricsServer } from "./metrics.js";

describe("worker metrics", () => {
  it("serves Prometheus metrics on /metrics and 404 elsewhere", async () => {
    const metrics = createWorkerMetrics();
    metrics.jobsProcessed.inc({ type: "sum", outcome: "completed" });
    metrics.jobRetries.inc({ type: "sum" });
    metrics.jobDeadLetters.inc({ type: "csv_stats" });
    metrics.jobProcessingDuration.observe({ type: "sum", outcome: "completed" }, 0.25);

    const server = await startMetricsServer(0, metrics.register);
    const { port } = server.address() as AddressInfo;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/metrics`);
      const body = await response.text();

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/plain");
      expect(body).toContain("process_cpu_");
      expect(body).toContain('jobs_processed_total{type="sum",outcome="completed"} 1');
      expect(body).toContain('job_retries_total{type="sum"} 1');
      expect(body).toContain('job_dead_letters_total{type="csv_stats"} 1');
      expect(body).toContain(
        'job_processing_duration_seconds_count{type="sum",outcome="completed"} 1',
      );

      const notFound = await fetch(`http://127.0.0.1:${port}/health`);
      expect(notFound.status).toBe(404);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
