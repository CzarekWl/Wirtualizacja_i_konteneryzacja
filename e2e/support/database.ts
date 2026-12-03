import { readdir, readFile } from "node:fs/promises";
import type { createPool } from "../../apps/api/src/database.js";

export async function applyMigrations(pool: ReturnType<typeof createPool>): Promise<void> {
  const directory = new URL("../../db/migrations/", import.meta.url);
  const migrations = (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort();
  // Apply migrations in filename order, matching docker compose initialization.
  for (const migration of migrations) {
    await pool.query(await readFile(new URL(migration, directory), "utf8"));
  }
}
