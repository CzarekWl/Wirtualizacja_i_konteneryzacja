// Stream into the API pod so database credentials never leave the cluster.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { JobRequest, loadJobsSecrets } from "@jobs/shared";
import { Client } from "pg";

const { env } = process;
const fileSecrets = loadJobsSecrets(env);
const run = randomBytes(16);
console.error("Run:", run.toString("hex"), "Payload prefix:", JSON.stringify([...run]));
const db = new Client({
  host: env.POSTGRES_HOST,
  port: Number(env.POSTGRES_PORT),
  user: fileSecrets?.postgres.username ?? env.POSTGRES_USER,
  password: fileSecrets?.postgres.password ?? env.POSTGRES_PASSWORD,
  database: fileSecrets?.postgres.database ?? env.POSTGRES_DB,
  connectionTimeoutMillis: 5000,
  query_timeout: 5000,
});

async function submit(index: number) {
  const request = JobRequest.parse({ type: "sum", payload: { numbers: [...run, index] } });
  const response = await fetch(`http://127.0.0.1:${env.PORT}/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(response.status, 202, `Job ${index}: HTTP ${response.status}`);
  const { id } = (await response.json()) as { id: string };
  assert(typeof id === "string" && id.length, `Job ${index}: missing ID`);
  return id;
}

type Row = { id: string; status: string; start: string; finish: string };

async function waitForCompletion(ids: string[]) {
  const deadline = Date.now() + 120_000;
  for (;;) {
    // Preserve PostgreSQL microseconds for short jobs.
    const { rows } = await db.query<Row>(
      `SELECT id, status, extract(epoch FROM started_at) AS start,
              extract(epoch FROM finished_at) AS finish
       FROM jobs WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    const missing = ids.filter((id) => !rows.some((row) => row.id === id));
    assert(!missing.length, `Missing jobs: ${missing.join(", ")}`);
    const failed = rows.find((row) => ["failed", "dead_letter_pending"].includes(row.status));
    assert(!failed, `Job ${failed?.id}: ${failed?.status}`);
    const unfinished = rows.filter((row) => row.status !== "completed");
    if (!unfinished.length) return rows;
    assert(Date.now() < deadline, `Timed out: ${JSON.stringify(unfinished)}`);
    await sleep(500);
  }
}

await db.connect();
try {
  const ids: string[] = [];
  // Keep multiple requests in flight without retrying ambiguous POST failures.
  for (let offset = 0; offset < 100; offset += 10) {
    ids.push(...(await Promise.all(Array.from({ length: 10 }, (_, i) => submit(offset + i)))));
  }
  assert.equal(new Set(ids).size, 100, "Expected 100 distinct job IDs");
  const rows = await waitForCompletion(ids);
  const deleted = await db.query(
    `DELETE FROM jobs AS j USING unnest($1::uuid[]) WITH ORDINALITY AS test(id, position)
     WHERE j.id = test.id AND j.status = 'completed' AND j.type = 'sum'
       AND j.payload = jsonb_build_object('numbers', $2::jsonb || jsonb_build_array(test.position - 1))`,
    [ids, JSON.stringify([...run])],
  );
  assert.equal(deleted.rowCount, 100, "Expected to remove 100 completed test jobs");
  console.info(JSON.stringify(rows));
} finally {
  await db.end();
}
