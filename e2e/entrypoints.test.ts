import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { declareQueues, QUEUES } from "@jobs/shared";
import { connect, type Channel, type ChannelModel } from "amqplib";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createPool } from "../apps/api/src/database.js";
import {
  availablePort,
  DEFAULT_WAIT_TIMEOUT_MS,
  getJob,
  localHttpUrl,
  POLL_INTERVAL_MS,
  postJob,
} from "./support/api.js";
import {
  createRabbitMqCredentials,
  rabbitMqUrl,
  startPostgresAndRabbitMq,
} from "./support/containers.js";
import { applyMigrations } from "./support/database.js";

const API_ENTRYPOINT = "apps/api/src/index.ts";
const WORKER_ENTRYPOINT = "apps/worker/src/index.ts";
const STOP_TIMEOUT_MS = 10_000;

interface Entrypoint {
  child: ChildProcess;
  output(): string;
}

let containers: Awaited<ReturnType<typeof startPostgresAndRabbitMq>>;
let pool: ReturnType<typeof createPool>;
let connection: ChannelModel;
let channel: Channel;
let apiPort: number;
let env: NodeJS.ProcessEnv;
let apiProcess: Entrypoint | undefined;
let workerProcess: Entrypoint | undefined;

beforeAll(async () => {
  // The spawned API and worker processes share this database and broker.
  const credentials = createRabbitMqCredentials();
  containers = await startPostgresAndRabbitMq(credentials);
  const amqpUrl = rabbitMqUrl(credentials, containers.rabbitmq);
  apiPort = await availablePort();
  env = {
    ...process.env,
    DATABASE_URL: containers.postgres.getConnectionUri(),
    RABBITMQ_URL: amqpUrl,
    PORT: String(apiPort),
  };
  pool = createPool(containers.postgres.getConnectionUri());
  await applyMigrations(pool);
  connection = await connect(amqpUrl);
  channel = await connection.createChannel();
  await declareQueues(channel);
});

afterAll(async () => {
  const stopped = await Promise.allSettled([
    stopEntrypoint(workerProcess),
    stopEntrypoint(apiProcess),
  ]);
  if (channel) {
    await channel.close().catch(() => undefined);
  }
  if (connection) {
    await connection.close().catch(() => undefined);
  }
  if (pool) {
    await pool.end().catch(() => undefined);
  }
  await Promise.allSettled([containers?.postgres.stop(), containers?.rabbitmq.stop()]);

  const failure = stopped.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") {
    throw new Error("Failed to stop an entrypoint process", { cause: failure.reason });
  }
});

function spawnEntrypoint(file: string, environment: NodeJS.ProcessEnv): Entrypoint {
  // Run the real entrypoints from source; no build step is needed.
  const child = spawn(process.execPath, ["--import", "tsx", file], {
    // Run from the repo root so tsx resolves from the root install.
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const append = (chunk: Buffer) => {
    output += chunk.toString();
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  return { child, output: () => output };
}

// SIGTERM, then SIGKILL after 10s.
async function stopEntrypoint(entrypoint: Entrypoint | undefined): Promise<void> {
  if (!entrypoint || entrypoint.child.exitCode !== null || entrypoint.child.signalCode !== null) {
    return;
  }
  const { child } = entrypoint;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), STOP_TIMEOUT_MS);
    }),
  ]);
  if (timer) {
    clearTimeout(timer);
  }
  if (!timedOut) {
    if (child.exitCode !== 0) {
      throw new Error(
        `Entrypoint exited with ${String(child.exitCode ?? child.signalCode)}:\n${entrypoint.output()}`,
      );
    }
    return;
  }

  child.kill("SIGKILL");
  await exited;
  throw new Error(`Entrypoint did not exit after SIGTERM:\n${entrypoint.output()}`);
}

it("starts the real API and worker entrypoints and processes a CSV job", async () => {
  const runningApi = spawnEntrypoint(API_ENTRYPOINT, env);
  apiProcess = runningApi;
  const baseUrl = localHttpUrl(apiPort);
  await vi.waitFor(
    async () => {
      if (runningApi.child.exitCode !== null) {
        throw new Error(`API exited during startup:\n${runningApi.output()}`);
      }
      const response = await fetch(`${baseUrl}/health/ready`);
      expect(response.status).toBe(200);
    },
    { timeout: DEFAULT_WAIT_TIMEOUT_MS, interval: POLL_INTERVAL_MS },
  );

  const runningWorker = spawnEntrypoint(WORKER_ENTRYPOINT, env);
  workerProcess = runningWorker;
  await vi.waitFor(
    async () => {
      if (runningWorker.child.exitCode !== null) {
        throw new Error(`Worker exited during startup:\n${runningWorker.output()}`);
      }
      const { consumerCount } = await channel.checkQueue(QUEUES.JOBS);
      expect(consumerCount).toBe(1);
    },
    { timeout: DEFAULT_WAIT_TIMEOUT_MS, interval: POLL_INTERVAL_MS },
  );

  // CSV exercises the handler registered by the worker entrypoint.
  // Header row plus data rows 1 and 2: count 2, sum 3, avg 1.5.
  const response = await postJob(baseUrl, {
    type: "csv_stats",
    payload: { csv: "value\n1\n2" },
  });
  expect(response.status).toBe(202);
  const { id } = (await response.json()) as { id: string };

  await vi.waitFor(
    async () => {
      if (runningApi.child.exitCode !== null) {
        throw new Error(`API exited while processing:\n${runningApi.output()}`);
      }
      if (runningWorker.child.exitCode !== null) {
        throw new Error(`Worker exited while processing:\n${runningWorker.output()}`);
      }
      const job = await getJob<{ status: string; result: unknown }>(baseUrl, id);
      expect(job).toMatchObject({
        status: "completed",
        result: { count: 2, sum: 3, min: 1, max: 2, avg: 1.5 },
      });
    },
    { timeout: DEFAULT_WAIT_TIMEOUT_MS, interval: POLL_INTERVAL_MS },
  );
});
