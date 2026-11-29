import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import process from "node:process";
import { QUEUES } from "@jobs/shared";
import { connect } from "amqplib";
import { expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { createRabbitPublisher } from "./rabbitmq.js";

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return address.port;
}

it.skipIf(process.env.JOB_2_INTEGRATION !== "1")(
  "recovers in the running API after RabbitMQ becomes available",
  async () => {
    const username = randomUUID();
    const password = randomUUID();
    const port = await availablePort();
    const url = `amqp://${username}:${password}@127.0.0.1:${port}`;
    const ids = [randomUUID(), randomUUID()];
    let insertCount = 0;
    const query = vi.fn((statement: string) => {
      if (statement.startsWith("INSERT INTO jobs")) {
        return Promise.resolve({ rows: [{ id: ids[insertCount++], status: "pending" }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const publisher = createRabbitPublisher(url);
    const app = createApp({ connect: vi.fn(), query }, publisher);
    const server = app.listen(0, "127.0.0.1");
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});
    let container: string | undefined;

    try {
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const address = server.address() as AddressInfo;
      const postJob = () =>
        fetch(`http://127.0.0.1:${address.port}/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "sum", payload: { numbers: [1, 2] } }),
        });

      const initialResponse = await postJob();
      expect(initialResponse.status).toBe(500);
      expect(query).toHaveBeenNthCalledWith(
        2,
        "UPDATE jobs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1 AND status = 'pending'",
        expect.any(Array),
      );

      container = execFileSync(
        "docker",
        [
          "run",
          "--detach",
          "--publish",
          `127.0.0.1:${port}:5672`,
          "--env",
          "RABBITMQ_DEFAULT_USER",
          "--env",
          "RABBITMQ_DEFAULT_PASS",
          "rabbitmq:3.13-management-alpine",
        ],
        {
          encoding: "utf8",
          timeout: 60_000,
          env: {
            ...process.env,
            RABBITMQ_DEFAULT_USER: username,
            RABBITMQ_DEFAULT_PASS: password,
          },
        },
      ).trim();

      const readyConnection = await vi.waitFor(() => connect(url, { timeout: 1_000 }), {
        timeout: 30_000,
        interval: 250,
      });
      await readyConnection.close();

      const recoveredResponse = await postJob();
      expect(recoveredResponse.status).toBe(202);
      expect(await recoveredResponse.json()).toEqual({ id: ids[1], status: "pending" });

      const verificationConnection = await connect(url);
      try {
        const verificationChannel = await verificationConnection.createChannel();
        const message = await verificationChannel.get(QUEUES.JOBS, { noAck: true });
        if (message === false) {
          throw new Error("Recovered message was not present in the jobs queue");
        }
        expect(JSON.parse(message.content.toString())).toEqual({
          version: 1,
          jobId: ids[1],
          attempt: 1,
          type: "sum",
          payload: { numbers: [1, 2] },
        });
        await verificationChannel.close();
      } finally {
        await verificationConnection.close();
      }
    } finally {
      logError.mockRestore();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await publisher.close();
      if (container) {
        execFileSync("docker", ["rm", "--force", "--volumes", container], {
          timeout: 30_000,
          stdio: "ignore",
        });
      }
    }
  },
  120_000,
);
