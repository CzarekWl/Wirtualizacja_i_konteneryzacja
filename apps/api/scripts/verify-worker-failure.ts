// Stream into the API pod to keep database credentials inside the cluster.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { JobId, JobRequest, loadJobsSecrets } from "@jobs/shared";
import { Client } from "pg";

const [phase, run, id] = process.argv.slice(2);
assert(/^[a-f0-9]{32}$/.test(run));
const request = JobRequest.parse({
  type: "csv_stats",
  payload: { csv: `value,run\n42,TEST-4-${run}` },
});
const env = process.env;
const fileSecrets = loadJobsSecrets(env);
const db = new Client({
  host: env.POSTGRES_HOST,
  port: Number(env.POSTGRES_PORT),
  user: fileSecrets?.postgres.username ?? env.POSTGRES_USER,
  password: fileSecrets?.postgres.password ?? env.POSTGRES_PASSWORD,
  database: fileSecrets?.postgres.database ?? env.POSTGRES_DB,
  connectionTimeoutMillis: 5000,
  query_timeout: 5000,
});

type Job = { status: string; attempts: number; active: boolean; result: unknown };
const filter = "id = $1 AND type = 'csv_stats' AND payload = $2::jsonb";
const params = [id, request.payload];

async function inspect() {
  const {
    rows: [job],
  } = await db.query<Job>(
    `SELECT status, attempts, result, lease_owner IS NOT NULL AND lease_expires_at > now() AS active
     FROM jobs WHERE ${filter}`,
    params,
  );
  assert(job, `Missing test job ${id}`);
  return job;
}

async function recover() {
  // Allow the original five-minute lease to expire naturally.
  const deadline = Date.now() + 390_000;
  let nextReport = 0;
  for (;;) {
    const job = await inspect();
    if (job.status === "completed") {
      assert(job.attempts >= 2, "Original attempt completed without interruption");
      assert.deepEqual(job.result, { count: 1, sum: 42, min: 42, max: 42, avg: 42 });
      const deleted = await db.query(
        `DELETE FROM jobs WHERE ${filter} AND status = 'completed' AND attempts >= 2`,
        params,
      );
      assert.equal(deleted.rowCount, 1, "Could not remove the verified test job");
      console.info(`completed after ${job.attempts} attempts, result verified, test row removed`);
      return;
    }
    const state = `${id}: ${job.status}, attempts=${job.attempts}, active lease=${job.active}`;
    assert(["pending", "processing"].includes(job.status), state);
    assert(Date.now() < deadline, `Recovery timed out: ${state}`);
    if (Date.now() >= nextReport) {
      console.error(state);
      nextReport = Date.now() + 30000;
    }
    await sleep(2000);
  }
}

if (phase === "submit") {
  const response = await fetch(`http://127.0.0.1:${env.PORT}/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(response.status, 202, `POST /jobs: HTTP ${response.status}`);
  const body = (await response.json()) as { id: string };
  console.info(JobId.parse(body.id));
} else {
  assert(id && (phase === "check" || phase === "recover"));
  await db.connect();
  try {
    if (phase === "check") {
      const job = await inspect();
      assert(
        job.status === "processing" && job.attempts === 1 && job.active,
        `Expected a live first attempt: ${JSON.stringify(job)}`,
      );
    } else {
      await recover();
    }
  } finally {
    await db.end();
  }
}
