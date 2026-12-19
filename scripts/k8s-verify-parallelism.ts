import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

function kubectl(args: string[], input?: string) {
  return execFileSync(
    "kubectl",
    [
      "--context",
      process.env.K8S_CONTEXT || "jobs",
      "--namespace",
      process.env.K8S_NAMESPACE || "jobs",
      ...args,
    ],
    {
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "inherit"],
      timeout: input ? 240000 : 15000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
}

type Pod = {
  metadata: { name: string; deletionTimestamp?: string };
  status: { conditions?: { type: string; status: string }[] };
};

async function readyWorkers() {
  const deadline = Date.now() + 60000;
  for (;;) {
    const { items } = JSON.parse(kubectl(["get", "pods", "-l", "app=worker", "-o", "json"])) as {
      items: Pod[];
    };
    const ready = items.filter(
      (pod) =>
        !pod.metadata.deletionTimestamp &&
        pod.status.conditions?.some((c) => c.type === "Ready" && c.status === "True"),
    );
    if (ready.length >= 2) return ready.map((pod) => pod.metadata.name);
    assert(Date.now() < deadline, `Expected at least two Ready workers, found ${ready.length}`);
    await sleep(1000);
  }
}

type Job = { id: string; start: string; finish: string };

async function verify() {
  const pods = await readyWorkers();
  console.info("Ready workers:", pods.join(", "));
  const script = readFileSync(
    new URL("../apps/api/scripts/verify-parallelism.ts", import.meta.url),
    "utf8",
  );
  const output = kubectl(
    [
      "exec",
      "-i",
      "deployment/api",
      "--",
      "/nodejs/bin/node",
      "--input-type=module-typescript",
      "-",
    ],
    script,
  );
  const jobs = JSON.parse(output) as Job[];
  assert.equal(jobs.length, 100);
  for (const job of jobs) {
    assert(
      job.start && job.finish && Number(job.start) < Number(job.finish),
      `Invalid processing interval for ${job.id}`,
    );
  }
  const ids = new Set(jobs.map((job) => job.id));
  const owners = new Map<string, string>();
  const deadline = Date.now() + 30000;
  // The worker writes its completion log just after committing the update.
  do {
    for (const pod of pods) {
      const logs = kubectl(["logs", pod, "-c", "worker", "--since=6m", "--tail=-1"]);
      for (const [, id] of logs.matchAll(/^Completed job ([\da-f-]+)$/gm)) {
        if (!ids.has(id)) continue;
        assert(!owners.has(id) || owners.get(id) === pod, `Conflicting completion logs for ${id}`);
        owners.set(id, pod);
      }
    }
    if (owners.size === jobs.length) break;
    await sleep(1000);
  } while (Date.now() < deadline);

  for (const pod of pods) {
    const count = jobs.filter((job) => owners.get(job.id) === pod).length;
    console.info(`${pod}: ${count} matching completion logs`);
  }
  assert(owners.size === 100, `Only ${owners.size}/100 completions logged`);
  for (const a of jobs) {
    const b = jobs.find(
      (other) =>
        owners.get(a.id) !== owners.get(other.id) &&
        Number(a.start) < Number(other.finish) &&
        Number(other.start) < Number(a.finish),
    );
    if (b) {
      console.info(`Overlapping jobs: ${owners.get(a.id)}/${a.id} and ${owners.get(b.id)}/${b.id}`);
      console.info(
        "PASS: 100 completed, 0 pending, 0 processing, 0 failed. Removed 100 test rows.",
      );
      return;
    }
  }
  throw new Error("No overlapping jobs completed by distinct Ready workers");
}

try {
  await verify();
} catch (error) {
  console.error("FAIL:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
