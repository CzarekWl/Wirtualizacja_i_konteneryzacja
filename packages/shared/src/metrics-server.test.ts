import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  createMetricsServer,
  parseMetricsPort,
  startMetricsServer,
  type MetricsRegistry,
} from "./metrics-server.js";

describe("metrics server", () => {
  it("parses valid METRICS_PORT values and rejects invalid ones", () => {
    expect(parseMetricsPort(undefined)).toBeUndefined();
    expect(parseMetricsPort("")).toBeUndefined();
    expect(parseMetricsPort("1")).toBe(1);
    expect(parseMetricsPort("9100")).toBe(9100);
    expect(parseMetricsPort("65535")).toBe(65_535);
    expect(() => parseMetricsPort("0")).toThrow(
      "METRICS_PORT must be an integer between 1 and 65535",
    );
    expect(() => parseMetricsPort("65536")).toThrow(
      "METRICS_PORT must be an integer between 1 and 65535",
    );
    expect(() => parseMetricsPort("-1")).toThrow(
      "METRICS_PORT must be an integer between 1 and 65535",
    );
    expect(() => parseMetricsPort("9100.5")).toThrow(
      "METRICS_PORT must be an integer between 1 and 65535",
    );
    expect(() => parseMetricsPort("abc")).toThrow(
      "METRICS_PORT must be an integer between 1 and 65535",
    );
  });

  it("serves metrics on GET /metrics and returns 404 for other paths or methods", async () => {
    const registry: MetricsRegistry = {
      contentType: "text/plain; version=0.0.4; charset=utf-8",
      metrics: () => Promise.resolve("test_metric 1\n"),
    };

    const server = await startMetricsServer(0, registry);
    const { port } = server.address() as AddressInfo;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(registry.contentType);
      expect(await response.text()).toBe("test_metric 1\n");

      const postResponse = await fetch(`http://127.0.0.1:${port}/metrics`, { method: "POST" });
      expect(postResponse.status).toBe(404);

      const notFound = await fetch(`http://127.0.0.1:${port}/health`);
      expect(notFound.status).toBe(404);
      expect(await notFound.text()).toBe("Not found");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("returns 500 when metrics collection fails", async () => {
    const registry: MetricsRegistry = {
      contentType: "text/plain",
      metrics: () => Promise.reject(new Error("scrape failure")),
    };

    const server = createMetricsServer(registry);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(response.status).toBe(500);
      expect(await response.text()).toBe("Failed to collect metrics");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("rejects startMetricsServer when binding fails", async () => {
    const registry: MetricsRegistry = {
      contentType: "text/plain",
      metrics: () => Promise.resolve(""),
    };

    const first = await startMetricsServer(0, registry);
    const { port } = first.address() as AddressInfo;

    try {
      await expect(startMetricsServer(port, registry)).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve, reject) => {
        first.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("handles runtime server errors after listen without an unhandled exception", async () => {
    const registry: MetricsRegistry = {
      contentType: "text/plain",
      metrics: () => Promise.resolve(""),
    };
    const onError = vi.fn();
    const server = await startMetricsServer(0, registry, onError);

    try {
      const runtimeError = new Error("EMFILE");
      server.emit("error", runtimeError);
      expect(onError).toHaveBeenCalledExactlyOnceWith(runtimeError);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
