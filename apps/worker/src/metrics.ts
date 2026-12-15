import { parseMetricsPort, startMetricsServer } from "@jobs/shared";
import { collectDefaultMetrics, Counter, Histogram, Registry } from "prom-client";

export { parseMetricsPort, startMetricsServer };

export interface WorkerMetrics {
  register: Registry;
  jobsProcessed: Counter<"type" | "outcome">;
  jobRetries: Counter<"type">;
  jobDeadLetters: Counter<"type">;
  jobProcessingDuration: Histogram<"type" | "outcome">;
}

export function createWorkerMetrics(): WorkerMetrics {
  const register = new Registry();
  collectDefaultMetrics({ register });

  return {
    register,
    jobsProcessed: new Counter({
      name: "jobs_processed_total",
      help: "Total number of jobs processed by terminal outcome",
      labelNames: ["type", "outcome"] as const,
      registers: [register],
    }),
    jobRetries: new Counter({
      name: "job_retries_total",
      help: "Total number of job retries scheduled",
      labelNames: ["type"] as const,
      registers: [register],
    }),
    jobDeadLetters: new Counter({
      name: "job_dead_letters_total",
      help: "Total number of jobs sent to the dead-letter queue",
      labelNames: ["type"] as const,
      registers: [register],
    }),
    jobProcessingDuration: new Histogram({
      name: "job_processing_duration_seconds",
      help: "Duration of job handler execution in seconds",
      labelNames: ["type", "outcome"] as const,
      buckets: [0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
      registers: [register],
    }),
  };
}
