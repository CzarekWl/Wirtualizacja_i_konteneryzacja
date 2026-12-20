import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "..");

const MOCK_KUBECTL_SCRIPT = `#!/usr/bin/env python3
import json
import os
import re
import sys

state_path = os.environ["MOCK_STATE_FILE"]
with open(state_path, "r", encoding="utf-8") as fh:
    state = json.load(fh)

argv = sys.argv[1:]
state.setdefault("calls", []).append(argv)

def save_state():
    with open(state_path, "w", encoding="utf-8") as fh:
        json.dump(state, fh)

def parse_flags_and_cmd(args):
    if "--" in args:
        idx = args.index("--")
        return args[:idx], args[idx + 1:]
    return args, []

flags, cmd = parse_flags_and_cmd(argv)

if cmd:
    if cmd[:2] == ["bao", "status"]:
        initialized = state.get("initialized", True)
        sealed = state.get("sealed", False)
        sys.stdout.write(json.dumps({"initialized": initialized, "sealed": sealed}))
        save_state()
        sys.exit(0 if initialized and not sealed else 2)

    if cmd[:3] == ["bao", "operator", "init"]:
        if "-status" in cmd:
            initialized = state.get("initialized", False)
            save_state()
            sys.exit(0 if initialized else 2)
        behavior = state.get("initBehavior", "valid")
        if behavior == "fail_empty":
            save_state()
            sys.exit(1)
        if behavior == "invalid_json":
            sys.stdout.write("NOT-VALID-JSON-INIT-SECRET")
            save_state()
            sys.exit(0)
        if behavior == "missing_keys":
            sys.stdout.write(json.dumps({"unseal_keys_b64": [], "root_token": ""}))
            save_state()
            sys.exit(0)
        payload = state.get("initPayload") or {
            "unseal_keys_b64": ["key1", "key2", "key3"],
            "root_token": state.get("rootToken", "s.mock-root-token"),
        }
        sys.stdout.write(json.dumps(payload))
        state["initialized"] = True
        save_state()
        sys.exit(0)

    if cmd[:2] == ["sh", "-c"] and "exec bao" in cmd[2]:
        bao_args = cmd[4:]
        raw_stdin = sys.stdin.read()
        lines = raw_stdin.split("\\n", 1)
        token = lines[0]
        rest = lines[1] if len(lines) > 1 else ""
        if token != state.get("rootToken", "s.mock-root-token"):
            sys.stderr.write("permission denied\\n")
            save_state()
            sys.exit(2)

        if bao_args[:3] == ["kv", "metadata", "get"]:
            subpath = bao_args[-1]
            entry = state.get("secrets", {}).get(subpath)
            if not entry:
                sys.stderr.write("No value found\\n")
                save_state()
                sys.exit(2)
            ver = str(entry["version"])
            ver_meta = {
                "deletion_time": entry.get("deletion_time", ""),
                "destroyed": bool(entry.get("destroyed", False)),
            }
            doc = {
                "data": {
                    "current_version": entry["version"],
                    "versions": {ver: ver_meta},
                }
            }
            sys.stdout.write(json.dumps(doc))
            save_state()
            sys.exit(0)

        if bao_args[:2] == ["kv", "get"]:
            subpath = bao_args[-1]
            entry = state.get("secrets", {}).get(subpath)
            if not entry:
                sys.stderr.write("No value found\\n")
                save_state()
                sys.exit(2)
            doc = {
                "data": {
                    "data": entry["data"],
                    "metadata": {
                        "version": entry["version"],
                        "deletion_time": entry.get("deletion_time", ""),
                        "destroyed": bool(entry.get("destroyed", False)),
                    },
                }
            }
            sys.stdout.write(json.dumps(doc))
            save_state()
            sys.exit(0)

        if bao_args[:2] == ["kv", "put"]:
            subpath = bao_args[-1] if bao_args[-1] != "-" else bao_args[-2]
            if state.get("failKvPut"):
                sys.stderr.write("simulated OpenBao kv put failure\\n")
                save_state()
                sys.exit(1)
            payload = json.loads(rest.strip())
            secrets = state.setdefault("secrets", {})
            prev = secrets.get(subpath)
            new_version = (prev["version"] if prev else 0) + 1
            secrets[subpath] = {
                "version": new_version,
                "data": payload,
                "deletion_time": "",
                "destroyed": False,
            }
            sys.stdout.write(json.dumps({"data": {"version": new_version}}))
            save_state()
            sys.exit(0)

    if cmd[:2] == ["sh", "-c"] and "psql " in cmd[2]:
        sql = sys.stdin.read()
        match = re.search(r"WITH PASSWORD '((?:''|[^'])*)'", sql)
        if not match:
            sys.stderr.write("invalid SQL statement\\n")
            save_state()
            sys.exit(1)
        pw = match.group(1).replace("''", "'")
        updates = state.setdefault("serviceUpdates", {}).setdefault("postgres", [])
        if len(updates) >= 1 and state.get("failRollback"):
            sys.stderr.write("simulated postgres rollback failure\\n")
            save_state()
            sys.exit(1)
        updates.append(pw)
        state.setdefault("servicePasswords", {})["postgres"] = pw
        save_state()
        sys.exit(0)

    if cmd[:2] == ["rabbitmqctl", "change_password"]:
        pw = sys.stdin.read().rstrip("\\r\\n")
        updates = state.setdefault("serviceUpdates", {}).setdefault("rabbitmq", [])
        if len(updates) >= 1 and state.get("failRollback"):
            sys.stderr.write("simulated rabbitmq rollback failure\\n")
            save_state()
            sys.exit(1)
        updates.append(pw)
        state.setdefault("servicePasswords", {})["rabbitmq"] = pw
        save_state()
        sys.exit(0)

if "wait" in flags:
    save_state()
    sys.exit(0)

if "rollout" in flags:
    if "status" in flags and state.get("failRolloutStatus"):
        sys.stderr.write("simulated rollout status failure\\n")
        save_state()
        sys.exit(1)
    save_state()
    sys.exit(0)

if "get" in flags and "configmap" in flags:
    save_state()
    sys.exit(0)

if "get" in flags and "secret" in flags and "jobs-secrets" in flags:
    save_state()
    sys.exit(0 if state.get("hasLegacyJobsSecret") else 1)

if "delete" in flags and "secret" in flags and "jobs-secrets" in flags:
    state["hasLegacyJobsSecret"] = False
    state["deletedLegacyJobsSecret"] = True
    save_state()
    sys.exit(0)

sys.stderr.write(f"unexpected kubectl invocation: {argv}\\n")
save_state()
sys.exit(1)
`;

interface MockSecret {
  version: number;
  data: Record<string, string>;
  deletion_time?: string;
  destroyed?: boolean;
}

interface MockState {
  rootToken: string;
  initialized?: boolean;
  sealed?: boolean;
  initBehavior?: "valid" | "fail_empty" | "invalid_json" | "missing_keys";
  initPayload?: { unseal_keys_b64: string[]; root_token: string };
  secrets?: Record<string, MockSecret>;
  servicePasswords?: Record<string, string>;
  serviceUpdates?: Record<string, string[]>;
  failKvPut?: boolean;
  failRollback?: boolean;
  failRolloutStatus?: boolean;
  hasLegacyJobsSecret?: boolean;
  deletedLegacyJobsSecret?: boolean;
  calls?: string[][];
}

interface Harness {
  rootDir: string;
  binDir: string;
  openbaoDir: string;
  stateFile: string;
  envFile: string;
  writeState: (state: MockState) => void;
  readState: () => MockState;
  runScript: (
    scriptName: string,
    args?: string[],
    options?: { stdin?: string; extraEnv?: Record<string, string> },
  ) => { status: number | null; stdout: string; stderr: string };
}

const tempDirs: string[] = [];

function createExecutable(path: string, content: string): void {
  writeFileSync(path, content, { encoding: "utf8", mode: 0o755 });
  chmodSync(path, 0o755);
}

function createHarness(initialState: MockState, options?: { createInitFile?: boolean }): Harness {
  const rootDir = mkdtempSync(join(tmpdir(), "openbao-scripts-test-"));
  tempDirs.push(rootDir);

  const binDir = join(rootDir, "bin");
  const openbaoDir = join(rootDir, "openbao");
  const stateFile = join(rootDir, "state.json");
  const envFile = join(rootDir, ".env");

  mkdirSync(binDir, { recursive: true });
  mkdirSync(openbaoDir, { recursive: true, mode: 0o700 });
  chmodSync(openbaoDir, 0o700);

  createExecutable(join(binDir, "kubectl"), MOCK_KUBECTL_SCRIPT);
  createExecutable(
    join(binDir, "minikube"),
    '#!/usr/bin/env bash\nif [[ "$1" == config ]]; then echo docker; fi\nexit 0\n',
  );
  createExecutable(join(binDir, "docker"), "#!/usr/bin/env bash\nexit 0\n");
  createExecutable(join(binDir, "terraform"), "#!/usr/bin/env bash\nexit 0\n");
  createExecutable(join(binDir, "helm"), "#!/usr/bin/env bash\nexit 0\n");

  if (options?.createInitFile !== false) {
    const initFile = join(openbaoDir, "init.json");
    writeFileSync(
      initFile,
      JSON.stringify({
        unseal_keys_b64: ["mock-key-1", "mock-key-2", "mock-key-3"],
        root_token: initialState.rootToken,
      }),
      { encoding: "utf8", mode: 0o600 },
    );
  }

  writeFileSync(stateFile, JSON.stringify(initialState), "utf8");

  return {
    rootDir,
    binDir,
    openbaoDir,
    stateFile,
    envFile,
    writeState(state: MockState) {
      writeFileSync(stateFile, JSON.stringify(state), "utf8");
    },
    readState() {
      return JSON.parse(readFileSync(stateFile, "utf8")) as MockState;
    },
    runScript(scriptName, args = [], runOptions = {}) {
      const scriptPath = join(REPO_ROOT, "scripts", scriptName);
      const res = spawnSync("bash", [scriptPath, ...args], {
        cwd: REPO_ROOT,
        input: runOptions.stdin,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          OPENBAO_DIR: openbaoDir,
          INIT_FILE: join(openbaoDir, "init.json"),
          ENV_FILE: envFile,
          MOCK_STATE_FILE: stateFile,
          K8S_CONTEXT: "jobs",
          K8S_NAMESPACE: "jobs",
          JOBS_NAMESPACE: "jobs",
          OPENBAO_NAMESPACE: "openbao",
          OPENBAO_POD: "openbao-0",
          ...runOptions.extraEnv,
        },
      });
      return {
        status: res.status,
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? "",
      };
    },
  };
}

function assertNoSecretsLeaked(
  output: { stdout: string; stderr: string },
  state: MockState,
  secrets: string[],
): void {
  const serializedCalls = JSON.stringify(state.calls ?? []);
  for (const secret of secrets) {
    if (!secret) continue;
    expect(output.stdout).not.toContain(secret);
    expect(output.stderr).not.toContain(secret);
    expect(serializedCalls).not.toContain(secret);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("openbao-rotate.sh", () => {
  it("rotates postgres password via --password-stdin and restarts api and worker", () => {
    const rootToken = "s.super-secret-root-token-pg";
    const oldPw = "OldPostgresPass123!";
    const newPw = "NewPostgresPass456!";
    const harness = createHarness({
      rootToken,
      secrets: {
        "jobs/postgres": {
          version: 1,
          data: { username: "jobs_user", password: oldPw, database: "jobs_db" },
        },
      },
      servicePasswords: { postgres: oldPw },
    });

    const result = harness.runScript("openbao-rotate.sh", ["postgres", "--password-stdin"], {
      stdin: `${newPw}\n`,
    });
    const state = harness.readState();

    expect(result.status).toBe(0);
    expect(state.servicePasswords?.postgres).toBe(newPw);
    expect(state.serviceUpdates?.postgres).toEqual([newPw]);
    expect(state.secrets?.["jobs/postgres"]).toEqual({
      version: 2,
      data: { username: "jobs_user", password: newPw, database: "jobs_db" },
      deletion_time: "",
      destroyed: false,
    });
    expect(
      state.calls?.some(
        (call) =>
          call.includes("rollout") &&
          call.includes("restart") &&
          call.includes("deploy/api") &&
          call.includes("deploy/worker"),
      ),
    ).toBe(true);
    expect(result.stdout).toContain("version 1 -> 2");
    assertNoSecretsLeaked(result, state, [rootToken, oldPw, newPw]);
  });

  it("rotates rabbitmq password via --password-stdin and restarts api and worker", () => {
    const rootToken = "s.super-secret-root-token-rmq";
    const oldPw = "OldRabbitPass123!";
    const newPw = "NewRabbitPass789!";
    const harness = createHarness({
      rootToken,
      secrets: {
        "jobs/rabbitmq": {
          version: 3,
          data: { username: "jobs", password: oldPw },
        },
      },
      servicePasswords: { rabbitmq: oldPw },
    });

    const result = harness.runScript("openbao-rotate.sh", ["rabbitmq", "--password-stdin"], {
      stdin: `${newPw}\n`,
    });
    const state = harness.readState();

    expect(result.status).toBe(0);
    expect(state.servicePasswords?.rabbitmq).toBe(newPw);
    expect(state.serviceUpdates?.rabbitmq).toEqual([newPw]);
    expect(state.secrets?.["jobs/rabbitmq"]?.version).toBe(4);
    expect(state.secrets?.["jobs/rabbitmq"]?.data.password).toBe(newPw);
    expect(
      state.calls?.some(
        (call) =>
          call.includes("rollout") &&
          call.includes("restart") &&
          call.includes("deploy/api") &&
          call.includes("deploy/worker"),
      ),
    ).toBe(true);
    assertNoSecretsLeaked(result, state, [rootToken, oldPw, newPw]);
  });

  it("rejects short passwords, '#', and whitespace with --password-stdin", () => {
    const rootToken = "s.super-secret-root-token-invalid";
    const oldPw = "ExistingSafePass123!";
    const invalidInputs = [
      "short1!",
      "ValidPassWith#Hash",
      " LeadingSpacePass123",
      "TrailingSpacePass123 ",
      "Embedded SpacePass123",
      "Tab\tInsidePass123",
    ];

    for (const badPw of invalidInputs) {
      const harness = createHarness({
        rootToken,
        secrets: {
          "jobs/rabbitmq": {
            version: 1,
            data: { username: "jobs", password: oldPw },
          },
        },
      });
      const result = harness.runScript("openbao-rotate.sh", ["rabbitmq", "--password-stdin"], {
        stdin: `${badPw}\n`,
      });
      const state = harness.readState();

      expect(result.status).not.toBe(0);
      expect(result.stderr.length).toBeGreaterThan(0);
      expect(state.serviceUpdates?.rabbitmq).toBeUndefined();
      assertNoSecretsLeaked(result, state, [rootToken, oldPw, badPw]);
    }
  });

  it("automatically rolls back backing service password when OpenBao kv put fails", () => {
    const rootToken = "s.super-secret-root-token-rb";
    const oldPw = "PrevPostgresPass123!";
    const newPw = "AttemptedNewPass456!";
    const harness = createHarness({
      rootToken,
      failKvPut: true,
      secrets: {
        "jobs/postgres": {
          version: 2,
          data: { username: "jobs_user", password: oldPw, database: "jobs_db" },
        },
      },
      servicePasswords: { postgres: oldPw },
    });

    const result = harness.runScript("openbao-rotate.sh", ["postgres", "--password-stdin"], {
      stdin: `${newPw}\n`,
    });
    const state = harness.readState();

    expect(result.status).not.toBe(0);
    expect(state.serviceUpdates?.postgres).toEqual([newPw, oldPw]);
    expect(state.servicePasswords?.postgres).toBe(oldPw);
    expect(state.secrets?.["jobs/postgres"]?.data.password).toBe(oldPw);
    expect(state.calls?.some((call) => call.includes("rollout"))).toBe(false);
    expect(result.stderr).toContain("rolled back");
    expect(result.stderr).toContain("version 2");
    expect(existsSync(join(harness.openbaoDir, "recovery"))).toBe(false);
    assertNoSecretsLeaked(result, state, [rootToken, oldPw, newPw]);
  });

  it("preserves new password in 0600 recovery file when both OpenBao put and rollback fail", () => {
    const rootToken = "s.super-secret-root-token-df";
    const oldPw = "PrevRabbitPass123!";
    const newPw = "UnrecoverableNewPass789!";
    const harness = createHarness({
      rootToken,
      failKvPut: true,
      failRollback: true,
      secrets: {
        "jobs/rabbitmq": {
          version: 5,
          data: { username: "jobs", password: oldPw },
        },
      },
      servicePasswords: { rabbitmq: oldPw },
    });

    const result = harness.runScript("openbao-rotate.sh", ["rabbitmq", "--password-stdin"], {
      stdin: `${newPw}\n`,
    });
    const state = harness.readState();

    expect(result.status).not.toBe(0);
    expect(state.calls?.some((call) => call.includes("rollout"))).toBe(false);

    const recoveryDir = join(harness.openbaoDir, "recovery");
    expect(existsSync(recoveryDir)).toBe(true);
    expect(statSync(recoveryDir).mode & 0o777).toBe(0o700);

    const files = readdirSync(recoveryDir);
    expect(files).toHaveLength(1);
    const recoveryFile = join(recoveryDir, files[0]);
    expect(files[0]).toMatch(/^failed-rotate-rabbitmq-.*\.pw$/);
    expect(statSync(recoveryFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(recoveryFile, "utf8")).toBe(newPw);
    expect(result.stderr).toContain(recoveryFile);
    assertNoSecretsLeaked(result, state, [rootToken, oldPw, newPw]);
  });
});

describe("openbao-put-secrets.sh", () => {
  it("writes missing or deleted secrets, skips active existing secrets, and overwrites only with --force", () => {
    const rootToken = "s.super-secret-root-token-put";
    const rotatedPgPw = "RotatedPostgresSecret99!";
    const stalePgPw = "StaleEnvPostgresSecret11!";
    const rmqPw = "FreshRabbitEnvSecret22!";
    const harness = createHarness({
      rootToken,
      secrets: {
        "jobs/postgres": {
          version: 3,
          data: { username: "jobs_user", password: rotatedPgPw, database: "jobs_db" },
        },
      },
    });

    writeFileSync(
      harness.envFile,
      [
        "POSTGRES_USER=jobs_user",
        "POSTGRES_DB=jobs_db",
        `POSTGRES_PASSWORD=${stalePgPw}`,
        "RABBITMQ_USER=jobs",
        `RABBITMQ_PASSWORD=${rmqPw}`,
      ].join("\n"),
      "utf8",
    );

    // 1. Default run: skips active postgres (version 3), writes missing rabbitmq (version 1).
    const first = harness.runScript("openbao-put-secrets.sh");
    const stateAfterFirst = harness.readState();

    expect(first.status).toBe(0);
    expect(first.stdout).toContain("secret/jobs/postgres: already exists (version 3) — skipped");
    expect(first.stdout).toContain("--force");
    expect(first.stdout).toContain("secret/jobs/rabbitmq: written (version 1)");
    expect(stateAfterFirst.secrets?.["jobs/postgres"]?.data.password).toBe(rotatedPgPw);
    expect(stateAfterFirst.secrets?.["jobs/rabbitmq"]?.data.password).toBe(rmqPw);
    assertNoSecretsLeaked(first, stateAfterFirst, [rootToken, rotatedPgPw, stalePgPw, rmqPw]);

    // 2. Deleted secret should be written again without --force.
    harness.writeState({
      ...stateAfterFirst,
      calls: [],
      secrets: {
        ...stateAfterFirst.secrets,
        "jobs/rabbitmq": {
          version: 1,
          data: { username: "jobs", password: rmqPw },
          deletion_time: "2026-12-20T00:00:00Z",
          destroyed: false,
        },
      },
    });
    const second = harness.runScript("openbao-put-secrets.sh");
    const stateAfterSecond = harness.readState();

    expect(second.status).toBe(0);
    expect(second.stdout).toContain("secret/jobs/postgres: already exists (version 3) — skipped");
    expect(second.stdout).toContain("secret/jobs/rabbitmq: written (version 2)");
    expect(stateAfterSecond.secrets?.["jobs/postgres"]?.data.password).toBe(rotatedPgPw);
    assertNoSecretsLeaked(second, stateAfterSecond, [rootToken, rotatedPgPw, stalePgPw, rmqPw]);

    // 3. --force overwrites even active secrets.
    const third = harness.runScript("openbao-put-secrets.sh", ["--force"]);
    const stateAfterThird = harness.readState();

    expect(third.status).toBe(0);
    expect(third.stdout).toContain("secret/jobs/postgres: written (version 4)");
    expect(third.stdout).toContain("secret/jobs/rabbitmq: written (version 3)");
    expect(stateAfterThird.secrets?.["jobs/postgres"]?.data.password).toBe(stalePgPw);
    assertNoSecretsLeaked(third, stateAfterThird, [rootToken, rotatedPgPw, stalePgPw, rmqPw]);
  });
});

describe("openbao-init.sh", () => {
  it("preserves non-empty init output with mode 0600 when post-init JSON validation fails", () => {
    const rootToken = "s.super-secret-root-token-init";
    const harness = createHarness(
      { rootToken, initialized: false, initBehavior: "invalid_json" },
      { createInitFile: false },
    );

    const result = harness.runScript("openbao-init.sh");
    const state = harness.readState();

    expect(result.status).not.toBe(0);
    const preserved = readdirSync(harness.openbaoDir).filter((name) =>
      name.startsWith(".init.json."),
    );
    expect(preserved).toHaveLength(1);

    const preservedPath = join(harness.openbaoDir, preserved[0]);
    expect(statSync(preservedPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(preservedPath, "utf8")).toBe("NOT-VALID-JSON-INIT-SECRET");
    expect(result.stderr).toContain(preservedPath);
    assertNoSecretsLeaked(result, state, [rootToken, "NOT-VALID-JSON-INIT-SECRET"]);
  });

  it("removes temporary init file when bao operator init itself fails with empty output", () => {
    const rootToken = "s.super-secret-root-token-init-fail";
    const harness = createHarness(
      { rootToken, initialized: false, initBehavior: "fail_empty" },
      { createInitFile: false },
    );

    const result = harness.runScript("openbao-init.sh");
    expect(result.status).not.toBe(0);

    const leftovers = readdirSync(harness.openbaoDir).filter((name) =>
      name.startsWith(".init.json."),
    );
    expect(leftovers).toHaveLength(0);
    expect(existsSync(join(harness.openbaoDir, "init.json"))).toBe(false);
  });
});

describe("minikube-up.sh legacy jobs-secrets cleanup", () => {
  it("deletes legacy jobs-secrets after rollout succeeds and prints migration notice", () => {
    const rootToken = "s.super-secret-root-token-up";
    const pgPw = "PgSecretUpTest123!";
    const rmqPw = "RmqSecretUpTest123!";
    const harness = createHarness({
      rootToken,
      hasLegacyJobsSecret: true,
      secrets: {
        "jobs/postgres": {
          version: 1,
          data: { username: "jobs_user", password: pgPw, database: "jobs_db" },
        },
        "jobs/rabbitmq": {
          version: 1,
          data: { username: "jobs", password: rmqPw },
        },
      },
    });

    const result = harness.runScript("minikube-up.sh");
    const state = harness.readState();
    const calls = state.calls ?? [];

    expect(result.status).toBe(0);
    expect(state.deletedLegacyJobsSecret).toBe(true);
    expect(result.stdout).toContain("Migration notice:");
    expect(result.stdout).toContain("jobs-secrets");

    const apiStatusIdx = calls.findIndex(
      (call) => call.includes("rollout") && call.includes("status") && call.includes("deploy/api"),
    );
    const workerStatusIdx = calls.findIndex(
      (call) =>
        call.includes("rollout") && call.includes("status") && call.includes("deploy/worker"),
    );
    const deleteIdx = calls.findIndex(
      (call) => call.includes("delete") && call.includes("secret") && call.includes("jobs-secrets"),
    );
    expect(apiStatusIdx).toBeGreaterThanOrEqual(0);
    expect(workerStatusIdx).toBeGreaterThanOrEqual(0);
    expect(deleteIdx).toBeGreaterThan(apiStatusIdx);
    expect(deleteIdx).toBeGreaterThan(workerStatusIdx);
    assertNoSecretsLeaked(result, state, [rootToken, pgPw, rmqPw]);
  });

  it("does nothing silently when jobs-secrets does not exist", () => {
    const rootToken = "s.super-secret-root-token-up-clean";
    const harness = createHarness({
      rootToken,
      hasLegacyJobsSecret: false,
      secrets: {
        "jobs/postgres": {
          version: 1,
          data: { username: "jobs_user", password: "PgSecretClean123!", database: "jobs_db" },
        },
        "jobs/rabbitmq": {
          version: 1,
          data: { username: "jobs", password: "RmqSecretClean123!" },
        },
      },
    });

    const result = harness.runScript("minikube-up.sh");
    const state = harness.readState();

    expect(result.status).toBe(0);
    expect(state.deletedLegacyJobsSecret).toBeUndefined();
    expect(result.stdout).not.toContain("jobs-secrets");
    expect(
      state.calls?.some((call) => call.includes("delete") && call.includes("jobs-secrets")),
    ).toBe(false);
  });

  it("does not delete jobs-secrets when rollout status fails", () => {
    const rootToken = "s.super-secret-root-token-up-fail";
    const harness = createHarness({
      rootToken,
      hasLegacyJobsSecret: true,
      failRolloutStatus: true,
      secrets: {
        "jobs/postgres": {
          version: 1,
          data: { username: "jobs_user", password: "PgSecretFail123!", database: "jobs_db" },
        },
        "jobs/rabbitmq": {
          version: 1,
          data: { username: "jobs", password: "RmqSecretFail123!" },
        },
      },
    });

    const result = harness.runScript("minikube-up.sh");
    const state = harness.readState();

    expect(result.status).not.toBe(0);
    expect(state.deletedLegacyJobsSecret).toBeUndefined();
    expect(
      state.calls?.some((call) => call.includes("delete") && call.includes("jobs-secrets")),
    ).toBe(false);
  });
});
