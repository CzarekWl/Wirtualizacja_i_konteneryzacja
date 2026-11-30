import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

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

const originalPort = process.env.PORT;
const originalDatabaseUrl = process.env.DATABASE_URL;
const originalRabbitMqUrl = process.env.RABBITMQ_URL;
const originalRabbitMqUser = process.env.RABBITMQ_USER;
const originalRabbitMqPassword = process.env.RABBITMQ_PASSWORD;
const originalArgv = process.argv;
const originalExitCode = process.exitCode;

afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;

  if (originalPort === undefined) {
    delete process.env.PORT;
  } else {
    process.env.PORT = originalPort;
  }

  if (originalDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = originalDatabaseUrl;
  }

  if (originalRabbitMqUrl === undefined) {
    delete process.env.RABBITMQ_URL;
  } else {
    process.env.RABBITMQ_URL = originalRabbitMqUrl;
  }

  if (originalRabbitMqUser === undefined) {
    delete process.env.RABBITMQ_USER;
  } else {
    process.env.RABBITMQ_USER = originalRabbitMqUser;
  }

  if (originalRabbitMqPassword === undefined) {
    delete process.env.RABBITMQ_PASSWORD;
  } else {
    process.env.RABBITMQ_PASSWORD = originalRabbitMqPassword;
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
      "DATABASE_URL environment variable is required",
    );
    expect(Pool).not.toHaveBeenCalled();
  });

  it("fails clearly when DATABASE_URL is missing", () => {
    delete process.env.DATABASE_URL;

    expect(() => startServer()).toThrow("DATABASE_URL environment variable is required");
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

  it("uses RabbitMQ URL overrides or builds a URL from available credentials", async () => {
    const cases = [
      {
        url: "amqp://override",
        user: "ignored",
        password: "ignored",
        expected: "amqp://override",
      },
      {
        url: undefined,
        user: "jobs user",
        password: "p@ss",
        expected: "amqp://jobs%20user:p%40ss@localhost:5672",
      },
      { url: undefined, user: undefined, password: "p@ss", expected: undefined },
      { url: undefined, user: "jobs", password: undefined, expected: undefined },
    ];

    for (const { url, user, password, expected } of cases) {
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
});
