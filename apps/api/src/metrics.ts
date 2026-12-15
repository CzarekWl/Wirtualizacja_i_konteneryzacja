import { collectDefaultMetrics, Counter, Histogram, Registry } from "prom-client";

export interface ApiMetrics {
  register: Registry;
  httpRequestsTotal: Counter<"method" | "route" | "status_code">;
  httpRequestDurationSeconds: Histogram<"method" | "route" | "status_code">;
  jobsPublishedTotal: Counter<"type">;
}

export function createApiMetrics(): ApiMetrics {
  const register = new Registry();
  collectDefaultMetrics({ register });

  return {
    register,
    httpRequestsTotal: new Counter({
      name: "http_requests_total",
      help: "Total number of HTTP requests",
      labelNames: ["method", "route", "status_code"] as const,
      registers: [register],
    }),
    httpRequestDurationSeconds: new Histogram({
      name: "http_request_duration_seconds",
      help: "Duration of HTTP requests in seconds",
      labelNames: ["method", "route", "status_code"] as const,
      registers: [register],
    }),
    jobsPublishedTotal: new Counter({
      name: "jobs_published_total",
      help: "Total number of jobs published to the queue",
      labelNames: ["type"] as const,
      registers: [register],
    }),
  };
}
