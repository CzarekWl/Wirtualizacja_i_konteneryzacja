import { JobId, type JobRequest } from "@jobs/shared";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createPool } from "../apps/api/src/database.js";
import { claimJob } from "../apps/worker/src/worker.js";
import { startPostgres } from "./support/containers.js";
import { applyMigrations } from "./support/database.js";

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let pool: ReturnType<typeof createPool>;

beforeAll(async () => {
  postgres = await startPostgres();
  pool = createPool(postgres.getConnectionUri());
  await applyMigrations(pool);
});

beforeEach(async () => {
  // Each test starts with an empty jobs table.
  await pool.query("DELETE FROM jobs");
});

afterAll(async () => {
  try {
    await pool?.end();
  } finally {
    await postgres?.stop();
  }
});

async function createJob(request: JobRequest): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO jobs (type, payload) VALUES ($1, $2::jsonb) RETURNING id",
    [request.type, JSON.stringify(request.payload)],
  );
  const jobId = rows[0]?.id;
  if (!jobId) {
    throw new Error("Failed to create lease-test job");
  }
  return jobId;
}

async function expireLease(jobId: string): Promise<void> {
  await pool.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [
    jobId,
  ]);
}

it("only one concurrent claim wins", async () => {
  const jobId = await createJob({ type: "sum", payload: { numbers: [1] } });

  const results = await Promise.all([claimJob(pool, jobId), claimJob(pool, jobId)]);
  const firstLease = results.find((lease) => lease !== undefined);
  expect(results.filter((lease) => lease?.attempts === 1)).toHaveLength(1);
  expect(results.filter((lease) => lease === undefined)).toHaveLength(1);
  expect(JobId.safeParse(firstLease?.owner).success).toBe(true);

  const { rows: jobRows } = await pool.query<{
    status: string;
    attempts: number;
    lease_owner: string;
    lease_expires_at: Date;
  }>("SELECT status, attempts, lease_owner, lease_expires_at FROM jobs WHERE id = $1", [jobId]);
  expect(jobRows[0]).toMatchObject({
    status: "processing",
    attempts: 1,
    lease_owner: firstLease?.owner,
  });
  expect(jobRows[0]?.lease_expires_at).toBeInstanceOf(Date);
});

it("reclaims an expired lease with a new owner", async () => {
  const jobId = await createJob({ type: "sum", payload: { numbers: [1] } });
  const firstLease = await claimJob(pool, jobId);
  expect(firstLease).toMatchObject({ attempts: 1 });

  // Simulate a crashed worker whose lease has expired.
  await expireLease(jobId);

  const recoveredLease = await claimJob(pool, jobId);
  expect(recoveredLease).toMatchObject({ attempts: 2 });
  expect(recoveredLease?.owner).not.toBe(firstLease?.owner);
});

it("refuses a fourth claim after three attempts", async () => {
  const jobId = await createJob({ type: "sum", payload: { numbers: [1] } });

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    expect(await claimJob(pool, jobId)).toMatchObject({ attempts: attempt });
    await expireLease(jobId);
  }
  expect(await claimJob(pool, jobId)).toBeUndefined();
});
