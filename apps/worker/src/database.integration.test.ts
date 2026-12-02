import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import process from "node:process";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { claimJob } from "./worker.js";

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", timeout: 30_000 }).trim();
}

it.skipIf(process.env.JOB_4_INTEGRATION !== "1")(
  "serializes claims, recovers expired leases, and enforces the three-attempt limit",
  async () => {
    const username = randomUUID();
    const password = randomUUID();
    const database = randomUUID().replaceAll("-", "");
    const container = execFileSync(
      "docker",
      [
        "run",
        "--detach",
        "--publish",
        "127.0.0.1::5432",
        "--env",
        "POSTGRES_USER",
        "--env",
        "POSTGRES_PASSWORD",
        "--env",
        "POSTGRES_DB",
        "postgres:16-alpine",
      ],
      {
        encoding: "utf8",
        timeout: 60_000,
        env: {
          ...process.env,
          POSTGRES_USER: username,
          POSTGRES_PASSWORD: password,
          POSTGRES_DB: database,
        },
      },
    ).trim();
    let pool: Pool | undefined;

    try {
      const port = docker("port", container, "5432/tcp").split(":").at(-1);
      if (!port) {
        throw new Error("PostgreSQL container did not expose a port");
      }

      pool = new Pool({
        connectionString: `postgresql://${username}:${password}@127.0.0.1:${port}/${database}`,
        connectionTimeoutMillis: 1_000,
      });
      await vi.waitFor(() => pool?.query("SELECT 1"), { timeout: 30_000, interval: 250 });
      for (const migration of ["001_init.sql", "002_job_leases_and_dead_letter_pending.sql"]) {
        await pool.query(
          readFileSync(new URL(`../../../db/migrations/${migration}`, import.meta.url), "utf8"),
        );
      }
      const { rows } = await pool.query<{ id: string }>(
        "INSERT INTO jobs (type, payload) VALUES ('sum', '{\"numbers\":[1]}'::jsonb) RETURNING id",
      );
      const jobId = rows[0]?.id;
      if (!jobId) {
        throw new Error("Failed to create integration-test job");
      }

      const results = await Promise.all([claimJob(pool, jobId), claimJob(pool, jobId)]);
      const firstLease = results.find((lease) => lease !== undefined);
      expect(results.filter((lease) => lease?.attempts === 1)).toHaveLength(1);
      expect(results.filter((lease) => lease === undefined)).toHaveLength(1);
      expect(firstLease?.owner).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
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

      await pool.query(
        "UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1",
        [jobId],
      );
      const recoveredLease = await claimJob(pool, jobId);
      expect(recoveredLease).toMatchObject({ attempts: 2 });
      expect(recoveredLease?.owner).not.toBe(firstLease?.owner);

      const staleCompletion = await pool.query(
        `UPDATE jobs SET status = 'completed', result = '{"sum":1}'::jsonb
         WHERE id = $1 AND status = 'processing' AND lease_owner = $2 RETURNING id`,
        [jobId, firstLease?.owner],
      );
      expect(staleCompletion.rows).toHaveLength(0);
      const currentCompletion = await pool.query(
        `UPDATE jobs SET status = 'completed', result = '{"sum":2}'::jsonb
         WHERE id = $1 AND status = 'processing' AND lease_owner = $2 RETURNING id`,
        [jobId, recoveredLease?.owner],
      );
      expect(currentCompletion.rows).toHaveLength(1);

      const { rows: exhaustedRows } = await pool.query<{ id: string }>(
        "INSERT INTO jobs (type, payload) VALUES ('sum', '{\"numbers\":[1]}'::jsonb) RETURNING id",
      );
      const exhaustedJobId = exhaustedRows[0]?.id;
      if (!exhaustedJobId) {
        throw new Error("Failed to create max-attempt integration-test job");
      }
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        expect(await claimJob(pool, exhaustedJobId)).toMatchObject({ attempts: attempt });
        await pool.query(
          "UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1",
          [exhaustedJobId],
        );
      }
      expect(await claimJob(pool, exhaustedJobId)).toBeUndefined();
      const { rows: exhaustedState } = await pool.query<{ status: string; attempts: number }>(
        "UPDATE jobs SET status = 'dead_letter_pending' WHERE id = $1 RETURNING status, attempts",
        [exhaustedJobId],
      );
      expect(exhaustedState).toEqual([{ status: "dead_letter_pending", attempts: 3 }]);
    } finally {
      await pool?.end();
      docker("rm", "--force", "--volumes", container);
    }
  },
  120_000,
);
