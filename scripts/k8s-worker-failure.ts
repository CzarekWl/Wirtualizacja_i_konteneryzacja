import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const run = randomBytes(16).toString("hex");
const script = readFileSync(
  new URL("../apps/api/scripts/verify-worker-failure.ts", import.meta.url),
  "utf8",
);

function kubectl(args: string[], input?: string, timeout = 10000) {
  return execFileSync(
    "kubectl",
    [
      "--context",
      process.env.K8S_CONTEXT || "jobs",
      "--namespace",
      process.env.K8S_NAMESPACE || "jobs",
      ...args,
    ],
    { encoding: "utf8", input, timeout, stdio: ["pipe", "pipe", "inherit"] },
  ).trim();
}

function api(phase: "submit" | "check" | "recover", id = "") {
  return kubectl(
    [
      "exec",
      "-i",
      "deployment/api",
      "--",
      "/nodejs/bin/node",
      "--input-type=module-typescript",
      "-",
      phase,
      run,
      id,
    ],
    script,
    phase === "recover" ? 415000 : 20000,
  );
}

type Resource = {
  metadata: {
    name: string;
    uid: string;
    deletionTimestamp?: string;
    ownerReferences?: { controller?: boolean; uid: string; kind: string }[];
  };
};
type Pod = Resource & {
  spec: { containers: { name: string; env?: { name: string; value?: string }[] }[] };
  status: {
    conditions?: { type: string; status: string }[];
    containerStatuses?: { name: string; containerID?: string }[];
  };
};

function owner(resource: Resource, kind: string) {
  return resource.metadata.ownerReferences?.find((ref) => ref.controller && ref.kind === kind)?.uid;
}

function pods() {
  const result = JSON.parse(kubectl(["get", "pods", "-l", "app=worker", "-o", "json"])) as {
    items: Pod[];
  };
  return result.items;
}

function ready(pod: Pod) {
  return (
    !pod.metadata.deletionTimestamp &&
    pod.status.conditions?.some((c) => c.type === "Ready" && c.status === "True")
  );
}

function container(pod: Pod) {
  return pod.status.containerStatuses?.find((c) => c.name === "worker")?.containerID;
}

async function verify() {
  console.info("TEST-4 run", run);
  kubectl(["rollout", "status", "deployment/worker", "--timeout=60s"], undefined, 65000);
  const deployment = JSON.parse(kubectl(["get", "deployment/worker", "-o", "json"])) as Resource & {
    spec: { replicas: number };
  };
  const before = pods();
  assert(
    before.length >= 2 && before.length === deployment.spec.replicas && before.every(ready),
    "Expected a stable worker deployment with at least two Ready pods",
  );
  const rs = owner(before[0], "ReplicaSet");
  const sets = JSON.parse(kubectl(["get", "replicasets", "-o", "json"])) as { items: Resource[] };
  assert(
    rs &&
      sets.items.some(
        (set) => set.metadata.uid === rs && owner(set, "Deployment") === deployment.metadata.uid,
      ) &&
      before.every((p) => owner(p, "ReplicaSet") === rs),
    "Workers must belong to one ReplicaSet of deployment/worker",
  );
  assert(
    before.every((p) =>
      p.spec.containers
        .find((c) => c.name === "worker")
        ?.env?.some((e) => e.name === "WORKER_FAILURE_TEST" && e.value === "true"),
    ),
    "Test mode disabled. Run TF_VAR_worker_failure_test=true pnpm k8s:up in isolated Minikube",
  );
  console.info(before.length, "Ready workers, ReplicaSet UID", rs);

  const submitted = performance.now();
  const id = api("submit");
  console.info("Submitted job", id);
  let target: Pod | undefined;
  while (!target && performance.now() - submitted < 45000) {
    target = before.find((p) =>
      kubectl(["logs", p.metadata.name, "-c", "worker", "--tail=100"])
        .split("\n")
        .includes(`TEST-4 processing ${id}`),
    );
    if (!target) await sleep(500);
  }
  assert(target, "No worker logged a first claim for this job; no pod deleted");
  const { name, uid } = target.metadata;
  api("check", id);
  const current = pods();
  assert(
    current.length === before.length &&
      before.every((p) =>
        current.some(
          (c) =>
            ready(c) &&
            c.metadata.uid === p.metadata.uid &&
            container(c) &&
            container(c) === container(p),
        ),
      ),
    "Workers changed before deletion; aborting",
  );
  assert(performance.now() - submitted < 60000, "Too late to guarantee interruption");
  console.info("Active first attempt on", name, uid, "deleting at", new Date().toISOString());
  const start = performance.now();
  kubectl(["delete", "pod", name, "--grace-period=1", "--wait=false", "--ignore-not-found=false"]);
  const elapsed = () => performance.now() - start;
  let gone = false;
  let replacement: Pod | undefined;
  while (elapsed() < 30000) {
    const snapshot = pods();
    if (!gone && !snapshot.some((p) => p.metadata.uid === uid)) {
      gone = true;
      console.info("Original pod gone after", Math.round(elapsed()), "ms");
    }
    replacement = snapshot.find(
      (p) =>
        owner(p, "ReplicaSet") === rs &&
        ready(p) &&
        !before.some((old) => old.metadata.uid === p.metadata.uid),
    );
    if (gone && replacement) break;
    await sleep(500);
  }
  const time = elapsed();
  assert(
    gone && replacement && time <= 30000,
    `Replacement deadline missed after ${Math.round(time)} ms (gone=${gone}, ready=${!!replacement})`,
  );
  console.info(
    "Replacement Ready:",
    replacement.metadata.name,
    replacement.metadata.uid,
    Math.round(time),
    "ms",
  );
  const result = api("recover", id);
  console.info(
    `PASS: ${id} ${result}. Recovery observed ${(elapsed() / 1000).toFixed(1)} s after deletion.`,
  );
}

try {
  await verify();
} catch (error) {
  console.error("FAIL:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
