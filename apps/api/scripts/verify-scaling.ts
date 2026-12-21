// Stream into the API pod with Node 24 so credentials stay inside the pod.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { JobRequest, loadJobsSecrets, QUEUES } from "@jobs/shared";
import { Client } from "pg";

const ips = process.argv.slice(2);
assert(ips.length === 5 && new Set(ips).size === 5, "Expected five worker pod IPs");
const env = process.env;
const fileSecrets = loadJobsSecrets(env);
const rabbitUser = fileSecrets?.rabbitmq.username ?? env.RABBITMQ_USER;
const rabbitPassword = fileSecrets?.rabbitmq.password ?? env.RABBITMQ_PASSWORD;
const auth = Buffer.from(`${rabbitUser}:${rabbitPassword}`).toString("base64");

async function management<T>(path: string): Promise<T[]> {
  const response = await fetch(`http://${env.RABBITMQ_HOST}:15672/api/${path}`, {
    headers: { Authorization: `Basic ${auth}` },
    signal: AbortSignal.timeout(5000),
  });
  assert(response.ok, `RabbitMQ ${path}: HTTP ${response.status}`);
  return (await response.json()) as T[];
}

type Consumer = { queue: { name: string }; channel_details: { peer_host: string; name: string } };
type Channel = { name: string; message_stats?: { ack?: number } };
type Queue = { name: string; messages?: number };

async function sample() {
  const consumers = (await management<Consumer>("consumers/%2F")).filter(
    (c) => c.queue.name === QUEUES.JOBS,
  );
  const channels = await management<Channel>("channels");
  const queues = await management<Queue>("queues/%2F");
  const empty = Object.values(QUEUES).every(
    (name) => queues.find((q) => q.name === name)?.messages === 0,
  );
  const workers = ips.map((ip) => {
    const name = consumers.find((c) => c.channel_details.peer_host === ip)?.channel_details.name;
    const channel = channels.find((c) => c.name === name);
    return { ip, name, ack: channel?.message_stats?.ack ?? 0, connected: !!channel };
  });
  return empty && consumers.length === 5 && workers.every((w) => w.connected) ? workers : undefined;
}

async function waitForWorkers() {
  for (let i = 0; i < 30; i++) {
    const workers = await sample();
    if (workers) return workers;
    await sleep(2000);
  }
  throw new Error("Expected five jobs consumers and empty jobs, retry and dead queues");
}

const before = await waitForWorkers();
const db = new Client({
  host: env.POSTGRES_HOST,
  port: Number(env.POSTGRES_PORT),
  user: fileSecrets?.postgres.username ?? env.POSTGRES_USER,
  password: fileSecrets?.postgres.password ?? env.POSTGRES_PASSWORD,
  database: fileSecrets?.postgres.database ?? env.POSTGRES_DB,
  connectionTimeoutMillis: 5000,
  query_timeout: 5000,
});
// A random payload also identifies requests whose HTTP response is lost.
const numbers = Array.from(randomBytes(16));
const request = JobRequest.parse({ type: "sum", payload: { numbers } });
const sum = numbers.reduce((a, b) => a + b, 0);
const count = 50;
const filter = "type = 'sum' AND payload = $1::jsonb";
console.info("Test payload:", JSON.stringify(request.payload));
let verified = false;
let failure: unknown;
await db.connect();
try {
  for (let i = 0; i < count; i++) {
    const response = await fetch(`http://127.0.0.1:${env.PORT}/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 202);
    await response.body?.cancel();
  }
  for (let i = 0; i < 30; i++) {
    await sleep(2000);
    const after = await sample();
    if (!after) continue;
    const deltas = after.map((worker, index) => {
      assert.equal(worker.name, before[index].name, "Worker channel changed");
      return worker.ack - before[index].ack;
    });
    if (!deltas.every((n) => n > 0) || deltas.reduce((a, b) => a + b, 0) !== count) continue;
    const completed = await db.query(
      `SELECT id FROM jobs WHERE ${filter} AND status = 'completed' AND attempts = 1 AND result = $2::jsonb`,
      [request.payload, { sum }],
    );
    if (completed.rowCount !== count) continue;
    ips.forEach((ip, index) => console.info(ip, "jobs acknowledged:", deltas[index]));
    console.info(`All ${count} jobs completed with sum`, sum);
    verified = true;
    break;
  }
  assert(verified, `Timed out waiting for ${count} acknowledgements across all five workers`);
} catch (error) {
  failure = error;
}

try {
  const deleted = await db.query(
    `DELETE FROM jobs WHERE ${filter} AND status IN ('completed','failed')`,
    [request.payload],
  );
  console.info("Removed terminal test rows:", deleted.rowCount);

  const remaining = await db.query(`SELECT id FROM jobs WHERE ${filter}`, [request.payload]);
  assert.equal(remaining.rowCount, 0, "Unfinished test rows remain; inspect the printed payload");
} catch (error) {
  if (failure === undefined) {
    failure = error;
  } else {
    console.error("Cleanup failed:", error);
  }
}

try {
  await db.end();
} catch (error) {
  if (failure === undefined) {
    failure = error;
  } else {
    console.error("Database close failed:", error);
  }
}

if (failure !== undefined) {
  throw failure;
}
