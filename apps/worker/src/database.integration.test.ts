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
  "allows only one concurrent PostgreSQL claim and increments attempts once",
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
      await pool.query(
        readFileSync(new URL("../../../db/migrations/001_init.sql", import.meta.url), "utf8"),
      );
      const { rows } = await pool.query<{ id: string }>(
        "INSERT INTO jobs (type, payload) VALUES ('sum', '{\"numbers\":[1]}'::jsonb) RETURNING id",
      );
      const jobId = rows[0]?.id;
      if (!jobId) {
        throw new Error("Failed to create integration-test job");
      }

      const results = await Promise.all([claimJob(pool, jobId), claimJob(pool, jobId)]);
      expect(results.filter((attempt) => attempt === 1)).toHaveLength(1);
      expect(results.filter((attempt) => attempt === undefined)).toHaveLength(1);
      const { rows: jobRows } = await pool.query(
        "SELECT status, attempts FROM jobs WHERE id = $1",
        [jobId],
      );
      expect(jobRows).toEqual([{ status: "processing", attempts: 1 }]);
    } finally {
      await pool?.end();
      docker("rm", "--force", "--volumes", container);
    }
  },
  120_000,
);
