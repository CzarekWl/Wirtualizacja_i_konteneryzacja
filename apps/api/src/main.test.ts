import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { Pool, poolEnd, poolOn, publisherClose, publisherFactory } = vi.hoisted(() => ({
  poolEnd: vi.fn<() => Promise<void>>().mockResolvedValue(),
  poolOn: vi.fn<(event: string, listener: (error: Error) => void) => void>(),
  publisherClose: vi.fn<() => Promise<void>>().mockResolvedValue(),
  publisherFactory: vi.fn<(url: string | undefined) => void>(),
  Pool: vi.fn(
    class MockPool {
      on = poolOn;
      end = poolEnd;
    },
  ),
}));

vi.mock("pg", () => ({ Pool }));
vi.mock("./rabbitmq.js", () => ({
  createRabbitPublisher: (url: string | undefined) => {
    publisherFactory(url);
    return {
      publish: vi.fn().mockResolvedValue(undefined),
      close: publisherClose,
    };
  },
}));

import { startServer } from "./index.js";

const originalEnv = {
  PORT: process.env.PORT,
  METRICS_PORT: process.env.METRICS_PORT,
  JOBS_SECRETS_FILE: process.env.JOBS_SECRETS_FILE,
  DATABASE_URL: process.env.DATABASE_URL,
  POSTGRES_HOST: process.env.POSTGRES_HOST,
  POSTGRES_PORT: process.env.POSTGRES_PORT,
  POSTGRES_USER: process.env.POSTGRES_USER,
  POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD,
  POSTGRES_DB: process.env.POSTGRES_DB,
  RABBITMQ_URL: process.env.RABBITMQ_URL,
  RABBITMQ_HOST: process.env.RABBITMQ_HOST,
  RABBITMQ_PORT: process.env.RABBITMQ_PORT,
  RABBITMQ_USER: process.env.RABBITMQ_USER,
  RABBITMQ_PASSWORD: process.env.RABBITMQ_PASSWORD,
};
const originalArgv = process.argv;
const originalExitCode = process.exitCode;

beforeEach(() => {
  for (const name of Object.keys(originalEnv)) {
    delete process.env[name];
  }
});

afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;

  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  vi.resetModules();
  vi.clearAllMocks();
});

describe("API server startup", () => {
  it("fails during entry point startup when DATABASE_URL is missing", async () => {
    delete process.env.DATABASE_URL;
    process.argv = [
      process.argv[0] ?? "node",
      fileURLToPath(new URL("./index.ts", import.meta.url)),
    ];
    vi.resetModules();

    await expect(import("./index.js")).rejects.toThrow(
      "DATABASE_URL or POSTGRES_USER, POSTGRES_PASSWORD, and POSTGRES_DB environment variables are required",
    );
    expect(Pool).not.toHaveBeenCalled();
  });

  it("fails clearly when DATABASE_URL is missing", () => {
    delete process.env.DATABASE_URL;

    expect(() => startServer()).toThrow(
      "DATABASE_URL or POSTGRES_USER, POSTGRES_PASSWORD, and POSTGRES_DB environment variables are required",
    );
    expect(Pool).not.toHaveBeenCalled();
  });

  it("creates one pool with DATABASE_URL and starts the server", async () => {
    process.env.PORT = "0";
    const connectionString = "postgresql://jobs:jobs@127.0.0.1:5432/jobs";
    process.env.DATABASE_URL = connectionString;

    const { server, shutdown } = startServer();

    expect(Pool).toHaveBeenCalledTimes(1);
    expect(Pool).toHaveBeenCalledWith({
      connectionString,
      connectionTimeoutMillis: 5_000,
    });

    if (!server.listening) {
      await new Promise<void>((resolve) => server.once("listening", resolve));
    }

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(server.listening).toBe(true);

    const closed = new Promise<void>((resolve) => server.once("close", resolve));
    try {
      Reflect.apply(shutdown, process, []);
      Reflect.apply(shutdown, process, []);
      await closed;
    } finally {
      if (server.listening) {
        shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(poolEnd).toHaveBeenCalledTimes(1);
  });

  it("builds DATABASE_URL from PostgreSQL parts with percent-encoded credentials", async () => {
    process.env.PORT = "0";
    process.env.POSTGRES_HOST = "postgres";
    process.env.POSTGRES_PORT = "6543";
    process.env.POSTGRES_USER = "jobs user";
    process.env.POSTGRES_PASSWORD = "p@ss/word";
    process.env.POSTGRES_DB = "jobs";

    const { server, shutdown } = startServer();

    expect(Pool).toHaveBeenCalledTimes(1);
    expect(Pool).toHaveBeenCalledWith({
      connectionString: "postgresql://jobs%20user:p%40ss%2Fword@postgres:6543/jobs",
      connectionTimeoutMillis: 5_000,
    });

    if (!server.listening) {
      await new Promise<void>((resolve) => server.once("listening", resolve));
    }

    const closed = new Promise<void>((resolve) => server.once("close", resolve));
    try {
      shutdown();
      await closed;
    } finally {
      if (server.listening) {
        shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it("uses RabbitMQ URL overrides or builds a URL from available credentials", async () => {
    const cases = [
      {
        url: "amqp://override",
        user: "ignored",
        password: "ignored",
        host: undefined,
        port: undefined,
        expected: "amqp://override",
      },
      {
        url: undefined,
        user: "jobs user",
        password: "p@ss",
        host: undefined,
        port: undefined,
        expected: "amqp://jobs%20user:p%40ss@localhost:5672",
      },
      {
        url: undefined,
        user: "jobs user",
        password: "p@ss",
        host: "rabbitmq",
        port: "5673",
        expected: "amqp://jobs%20user:p%40ss@rabbitmq:5673",
      },
      {
        url: undefined,
        user: undefined,
        password: "p@ss",
        host: undefined,
        port: undefined,
        expected: undefined,
      },
      {
        url: undefined,
        user: "jobs",
        password: undefined,
        host: undefined,
        port: undefined,
        expected: undefined,
      },
    ];

    for (const { url, user, password, host, port, expected } of cases) {
      process.env.PORT = "0";
      process.env.DATABASE_URL = "postgresql://jobs:jobs@127.0.0.1:5432/jobs";
      if (url === undefined) {
        delete process.env.RABBITMQ_URL;
      } else {
        process.env.RABBITMQ_URL = url;
      }
      if (user === undefined) {
        delete process.env.RABBITMQ_USER;
      } else {
        process.env.RABBITMQ_USER = user;
      }
      if (password === undefined) {
        delete process.env.RABBITMQ_PASSWORD;
      } else {
        process.env.RABBITMQ_PASSWORD = password;
      }
      if (host === undefined) {
        delete process.env.RABBITMQ_HOST;
      } else {
        process.env.RABBITMQ_HOST = host;
      }
      if (port === undefined) {
        delete process.env.RABBITMQ_PORT;
      } else {
        process.env.RABBITMQ_PORT = port;
      }

      publisherFactory.mockClear();
      const { server, shutdown } = startServer();
      try {
        if (!server.listening) {
          await new Promise<void>((resolve) => server.once("listening", resolve));
        }
        expect(publisherFactory).toHaveBeenCalledExactlyOnceWith(expected);

        const closed = new Promise<void>((resolve) => server.once("close", resolve));
        shutdown();
        await closed;
        await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        if (server.listening) {
          shutdown();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    }
  });

  it("logs a server close failure and still closes the pool", async () => {
    process.env.PORT = "0";
    process.env.DATABASE_URL = "postgresql://jobs:jobs@127.0.0.1:5432/jobs";
    const { server, shutdown } = startServer();

    if (!server.listening) {
      await new Promise<void>((resolve) => server.once("listening", resolve));
    }

    await new Promise<void>((resolve) => server.close(() => resolve()));

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      shutdown();
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(consoleError).toHaveBeenCalledWith("Failed to close API server");
      expect(poolEnd).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("logs a pool close failure and sets the process exit code", async () => {
    process.env.PORT = "0";
    process.env.DATABASE_URL = "postgresql://jobs:jobs@127.0.0.1:5432/jobs";
    poolEnd.mockRejectedValueOnce(new Error("pool close failure"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { server, shutdown } = startServer();

    if (!server.listening) {
      await new Promise<void>((resolve) => server.once("listening", resolve));
    }

    const closed = new Promise<void>((resolve) => server.once("close", resolve));
    try {
      shutdown();
      await closed;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(consoleError).toHaveBeenCalledWith("Failed to close database connection pool");
      expect(process.exitCode).toBe(1);
    } finally {
      consoleError.mockRestore();
      if (server.listening) {
        shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it("logs a RabbitMQ close failure and sets the process exit code", async () => {
    process.env.PORT = "0";
    process.env.DATABASE_URL = "postgresql://jobs:jobs@127.0.0.1:5432/jobs";
    publisherClose.mockRejectedValueOnce(new Error("RabbitMQ close failure"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { server, shutdown } = startServer();

    if (!server.listening) {
      await new Promise<void>((resolve) => server.once("listening", resolve));
    }

    const closed = new Promise<void>((resolve) => server.once("close", resolve));
    try {
      shutdown();
      await closed;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(publisherClose).toHaveBeenCalledOnce();
      expect(consoleError).toHaveBeenCalledWith("Failed to close RabbitMQ connection");
      expect(process.exitCode).toBe(1);
    } finally {
      consoleError.mockRestore();
      if (server.listening) {
        shutdown();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it("rejects an invalid METRICS_PORT on startup", () => {
    process.env.DATABASE_URL = "postgresql://jobs:jobs@127.0.0.1:5432/jobs";
    process.env.METRICS_PORT = "invalid";

    expect(() => startServer()).toThrow("METRICS_PORT must be an integer between 1 and 65535");
  });

  it("starts the metrics server when METRICS_PORT is valid and closes it on shutdown", async () => {
    const probe = createNetServer();
    await new Promise<void>((resolve) => probe.listen(0, resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve, reject) =>
      probe.close((error) => (error ? reject(error) : resolve())),
    );

    process.env.PORT = "0";
    process.env.METRICS_PORT = String(port);
    process.env.DATABASE_URL = "postgresql://jobs:jobs@127.0.0.1:5432/jobs";

    const { server, metricsServer, shutdown } = startServer();
    expect(metricsServer).toBeDefined();

    try {
      if (!server.listening) {
        await new Promise<void>((resolve) => server.once("listening", resolve));
      }
      if (metricsServer && !metricsServer.listening) {
        await new Promise<void>((resolve) => metricsServer.once("listening", resolve));
      }

      const response = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("process_cpu_");

      const serverClosed = new Promise<void>((resolve) => server.once("close", resolve));
      const metricsClosed = new Promise<void>((resolve) => metricsServer?.once("close", resolve));
      shutdown();
      await Promise.all([serverClosed, metricsClosed]);
      expect(metricsServer?.listening).toBe(false);
    } finally {
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      if (metricsServer?.listening) {
        await new Promise<void>((resolve) => metricsServer.close(() => resolve()));
      }
    }
  });

  it("handles a metrics server bind error gracefully and triggers shutdown", async () => {
    const blocker = createNetServer();
    await new Promise<void>((resolve) => blocker.listen(0, resolve));
    const { port } = blocker.address() as AddressInfo;

    process.env.PORT = "0";
    process.env.METRICS_PORT = String(port);
    process.env.DATABASE_URL = "postgresql://jobs:jobs@127.0.0.1:5432/jobs";

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { server, metricsServer } = startServer();

    try {
      await vi.waitFor(() => {
        expect(consoleError).toHaveBeenCalledWith("Metrics server failed", {
          error: expect.any(Error) as unknown,
        });
      });
      expect(process.exitCode).toBe(1);
      await vi.waitFor(() => expect(poolEnd).toHaveBeenCalledTimes(1));
      expect(server.listening).toBe(false);
      expect(metricsServer?.listening).toBe(false);
    } finally {
      consoleError.mockRestore();
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      if (metricsServer?.listening) {
        await new Promise<void>((resolve) => metricsServer.close(() => resolve()));
      }
      await new Promise<void>((resolve, reject) =>
        blocker.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("loads credentials from JOBS_SECRETS_FILE with precedence over env credentials", async () => {
    const dir = mkdtempSync(join(tmpdir(), "api-secrets-test-"));
    try {
      const secretsFile = join(dir, "jobs.json");
      writeFileSync(
        secretsFile,
        JSON.stringify({
          postgres: { username: "vault-pg", password: "pg/secret", database: "jobs" },
          rabbitmq: { username: "vault-rmq", password: "rmq@secret" },
        }),
        "utf8",
      );

      process.env.PORT = "0";
      process.env.JOBS_SECRETS_FILE = secretsFile;
      process.env.POSTGRES_HOST = "postgres";
      process.env.POSTGRES_PORT = "5432";
      process.env.RABBITMQ_HOST = "rabbitmq";
      process.env.RABBITMQ_PORT = "5672";
      process.env.DATABASE_URL = "postgresql://ignored:ignored@ignored:5432/ignored";
      process.env.RABBITMQ_URL = "amqp://ignored:ignored@ignored:5672";

      const { server, shutdown } = startServer();
      try {
        if (!server.listening) {
          await new Promise<void>((resolve) => server.once("listening", resolve));
        }

        expect(Pool).toHaveBeenCalledWith({
          connectionString: "postgresql://vault-pg:pg%2Fsecret@postgres:5432/jobs",
          connectionTimeoutMillis: 5_000,
        });
        expect(publisherFactory).toHaveBeenCalledExactlyOnceWith(
          "amqp://vault-rmq:rmq%40secret@rabbitmq:5672",
        );

        const closed = new Promise<void>((resolve) => server.once("close", resolve));
        shutdown();
        await closed;
      } finally {
        if (server.listening) {
          shutdown();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails without falling back to env when JOBS_SECRETS_FILE is missing", () => {
    process.env.JOBS_SECRETS_FILE = "/nonexistent/path/jobs.json";
    process.env.DATABASE_URL = "postgresql://jobs:jobs@127.0.0.1:5432/jobs";

    expect(() => startServer()).toThrow(
      'Failed to read secrets file "/nonexistent/path/jobs.json"',
    );
    expect(Pool).not.toHaveBeenCalled();
  });
});
