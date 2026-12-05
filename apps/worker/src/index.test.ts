import process from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processCsvStatsJob } from "./csv-stats.js";

type WorkerOptions = {
  databaseUrl?: string;
  rabbitMqUrl?: string;
  signal: AbortSignal;
  shutdownTimeoutMs?: number;
};

const workerMocks = vi.hoisted(() => ({
  runWorker: vi.fn<(options: WorkerOptions) => Promise<void>>(),
  MissingJobHandlerError: class MissingJobHandlerError extends Error {},
  WorkerShutdownError: class WorkerShutdownError extends Error {
    forceExit = false;
  },
}));

vi.mock("./worker.js", () => ({
  runWorker: workerMocks.runWorker,
  MissingJobHandlerError: workerMocks.MissingJobHandlerError,
  WorkerShutdownError: workerMocks.WorkerShutdownError,
}));

import { main, SERVICE_NAME, SHARED_PACKAGE_NAME } from "./index.js";

const originalEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  RABBITMQ_URL: process.env.RABBITMQ_URL,
  RABBITMQ_USER: process.env.RABBITMQ_USER,
  RABBITMQ_PASSWORD: process.env.RABBITMQ_PASSWORD,
  WORKER_SHUTDOWN_TIMEOUT_MS: process.env.WORKER_SHUTDOWN_TIMEOUT_MS,
};
const originalExitCode = process.exitCode;
const originalArgv = process.argv;

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  process.exitCode = undefined;
  delete process.env.DATABASE_URL;
  delete process.env.RABBITMQ_URL;
  delete process.env.RABBITMQ_USER;
  delete process.env.RABBITMQ_PASSWORD;
  delete process.env.WORKER_SHUTDOWN_TIMEOUT_MS;
  workerMocks.runWorker.mockReset();
});

afterEach(() => {
  process.exitCode = originalExitCode;
  process.argv = originalArgv;
  vi.resetModules();
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  vi.restoreAllMocks();
});

describe("worker entry point", () => {
  it("identifies the worker service", () => {
    expect(SERVICE_NAME).toBe("@jobs/worker");
  });

  it("re-exports the shared package name", () => {
    expect(SHARED_PACKAGE_NAME).toBe("@jobs/shared");
  });

  it("runs main automatically when index.ts is executed directly", async () => {
    process.env.DATABASE_URL = "postgresql://localhost/jobs";
    process.env.RABBITMQ_URL = "amqp://broker";
    workerMocks.runWorker.mockResolvedValue(undefined);
    process.argv = [
      process.argv[0] ?? "node",
      fileURLToPath(new URL("./index.ts", import.meta.url)),
    ];
    vi.resetModules();

    await import("./index.js");
    await vi.waitFor(() => expect(workerMocks.runWorker).toHaveBeenCalledOnce());

    expect(workerMocks.runWorker).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        databaseUrl: "postgresql://localhost/jobs",
        rabbitMqUrl: "amqp://broker",
      }),
    );
    expect(workerMocks.runWorker.mock.calls[0]?.[0].signal).toBeInstanceOf(AbortSignal);
  });

  it("aborts the worker when SIGINT is received", async () => {
    process.env.DATABASE_URL = "postgresql://localhost/jobs";
    process.env.RABBITMQ_URL = "amqp://broker";
    let onSigint: (() => void) | undefined;
    vi.spyOn(process, "once").mockImplementation(((event: string, listener: () => void) => {
      if (event === "SIGINT") {
        onSigint = listener;
      }
      return process;
    }) as typeof process.once);

    let workerSignal: AbortSignal | undefined;
    workerMocks.runWorker.mockImplementation(({ signal }) => {
      workerSignal = signal;
      return Promise.resolve();
    });

    await main();
    expect(onSigint).toBeDefined();
    expect(workerSignal?.aborted).toBe(false);

    onSigint?.();

    expect(workerSignal?.aborted).toBe(true);
  });

  it("sets exit code 1 and logs a configuration error when credentials are missing", async () => {
    await main();

    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      "Set DATABASE_URL and either RABBITMQ_URL or RABBITMQ_USER and RABBITMQ_PASSWORD",
    );
    expect(workerMocks.runWorker).not.toHaveBeenCalled();
  });

  it("uses RABBITMQ_URL and the configured shutdown timeout", async () => {
    process.env.DATABASE_URL = "postgresql://localhost/jobs";
    process.env.RABBITMQ_URL = "amqp://broker";
    process.env.WORKER_SHUTDOWN_TIMEOUT_MS = "250";
    workerMocks.runWorker.mockResolvedValue(undefined);

    await main();

    expect(workerMocks.runWorker).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        databaseUrl: "postgresql://localhost/jobs",
        rabbitMqUrl: "amqp://broker",
        shutdownTimeoutMs: 250,
        handlers: { csv_stats: processCsvStatsJob },
      }),
    );
    expect(workerMocks.runWorker.mock.calls[0]?.[0].signal).toBeInstanceOf(AbortSignal);
    expect(process.exitCode).not.toBe(1);
  });

  it("builds and percent-encodes a RabbitMQ URL from credentials", async () => {
    process.env.DATABASE_URL = "postgresql://localhost/jobs";
    process.env.RABBITMQ_USER = "jobs user";
    process.env.RABBITMQ_PASSWORD = "p@ss";
    workerMocks.runWorker.mockResolvedValue(undefined);

    await main();

    expect(workerMocks.runWorker).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        rabbitMqUrl: "amqp://jobs%20user:p%40ss@localhost:5672",
        shutdownTimeoutMs: undefined,
      }),
    );
  });

  it("does not build a RabbitMQ URL unless both credentials are present", async () => {
    process.env.DATABASE_URL = "postgresql://localhost/jobs";
    process.env.RABBITMQ_PASSWORD = "secret";

    await main();

    expect(console.error).toHaveBeenCalledOnce();
    expect(workerMocks.runWorker).not.toHaveBeenCalled();
  });

  it("logs a known missing-handler error and sets exit code 1", async () => {
    process.env.DATABASE_URL = "postgresql://localhost/jobs";
    process.env.RABBITMQ_URL = "amqp://broker";
    const error = new workerMocks.MissingJobHandlerError("No handler");
    workerMocks.runWorker.mockRejectedValue(error);

    await main();

    expect(console.error).toHaveBeenCalledExactlyOnceWith("No handler");
    expect(process.exitCode).toBe(1);
  });

  it("logs a known shutdown error and force-exits when requested", async () => {
    process.env.DATABASE_URL = "postgresql://localhost/jobs";
    process.env.RABBITMQ_URL = "amqp://broker";
    const error = new workerMocks.WorkerShutdownError("shutdown timed out");
    error.forceExit = true;
    workerMocks.runWorker.mockRejectedValue(error);

    await main();

    expect(console.error).toHaveBeenCalledExactlyOnceWith("shutdown timed out");
    expect(process.exitCode).toBe(1);
    expect(vi.spyOn(process, "exit")).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("logs a generic error for unexpected worker failures", async () => {
    process.env.DATABASE_URL = "postgresql://localhost/jobs";
    process.env.RABBITMQ_URL = "amqp://broker";
    workerMocks.runWorker.mockRejectedValue(new Error("transport failed"));

    await main();

    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      "Worker stopped after a connection, initialization, or message handling failure",
    );
    expect(process.exitCode).toBe(1);
  });
});
