import process from "node:process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalExitCode = process.exitCode;

describe("queue declaration command", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("RABBITMQ_URL", "amqp://localhost");
    process.exitCode = undefined;
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.doUnmock("amqplib");
    vi.doUnmock("@jobs/shared");
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = originalExitCode;
  });

  it("reports a missing RabbitMQ URL without connecting", async () => {
    vi.stubEnv("RABBITMQ_URL", "");
    const connect = vi.fn();
    vi.doMock("amqplib", () => ({ connect }));
    vi.doMock("@jobs/shared", () => ({ declareQueues: vi.fn() }));

    await import("./declare-queues.js");

    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(connect).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith("RABBITMQ_URL is required");
  });

  it("declares queues and closes the connection", async () => {
    const channel = {};
    const connection = {
      createChannel: vi.fn().mockResolvedValue(channel),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const connect = vi.fn().mockResolvedValue(connection);
    const declareQueues = vi.fn().mockResolvedValue(undefined);
    vi.doMock("amqplib", () => ({ connect }));
    vi.doMock("@jobs/shared", () => ({ declareQueues }));

    await import("./declare-queues.js");

    await vi.waitFor(() => expect(connection.close).toHaveBeenCalledOnce());
    expect(connect).toHaveBeenCalledWith("amqp://localhost");
    expect(declareQueues).toHaveBeenCalledWith(channel);
    expect(process.exitCode).toBeUndefined();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("closes the connection and reports queue declaration failures", async () => {
    const connection = {
      createChannel: vi.fn().mockResolvedValue({}),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const connect = vi.fn().mockResolvedValue(connection);
    const declareQueues = vi.fn().mockRejectedValue(new Error("declaration failed"));
    vi.doMock("amqplib", () => ({ connect }));
    vi.doMock("@jobs/shared", () => ({ declareQueues }));

    await import("./declare-queues.js");

    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(connection.close).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith("RabbitMQ queue declaration failed");
  });
});
