import { spawn, spawnSync } from "node:child_process";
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
        if behavior == "emit_then_fail":
            payload = state.get("initPayload") or {
                "unseal_keys_b64": ["key1", "key2", "key3"],
                "root_token": state.get("rootToken", "s.mock-root-token"),
            }
            sys.stdout.write(json.dumps(payload))
            sys.stderr.write("error: connection lost after init output\\n")
            state["initialized"] = True
            save_state()
            sys.exit(1)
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
            meta_err = state.get("metadataError")
            if isinstance(meta_err, dict):
                meta_err = meta_err.get(subpath)
            if meta_err == "permission_denied":
                sys.stderr.write("Error making API request.\\nCode: 403. Errors:\\n* permission denied\\n")
                save_state()
                sys.exit(2)
            if meta_err == "invalid_json":
                sys.stdout.write("{not-valid-json")
                save_state()
                sys.exit(0)
            if meta_err == "network_error":
                sys.stderr.write("Unable to connect to the server: dial tcp: i/o timeout\\n")
                save_state()
                sys.exit(1)
            entry = state.get("secrets", {}).get(subpath)
            if not entry:
                sys.stderr.write(f"No value found at secret/metadata/{subpath}\\n")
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
            if state.get("failRereadAfterKvPut") and state.get("kvPutAttempted"):
                sys.stderr.write("simulated OpenBao kv get failure after kv put\\n")
                save_state()
                sys.exit(1)
            entry = state.get("secrets", {}).get(subpath)
            if not entry:
                sys.stderr.write(f"No value found at secret/data/{subpath}\\n")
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
            state["kvPutAttempted"] = True
            cas_expected = None
            for arg in bao_args:
                if arg.startswith("-cas="):
                    cas_expected = int(arg.split("=", 1)[1])
            concurrent = state.pop("simulateConcurrentWriteBeforeKvPut", None)
            if concurrent and concurrent.get("subpath") == subpath:
                secrets = state.setdefault("secrets", {})
                prev_c = secrets.get(subpath)
                bumped = (prev_c["version"] if prev_c else 0) + 1
                secrets[subpath] = {
                    "version": bumped,
                    "data": concurrent["data"],
                    "deletion_time": "",
                    "destroyed": False,
                }
            if state.get("failKvPut"):
                sys.stderr.write("simulated OpenBao kv put failure\\n")
                save_state()
                sys.exit(1)
            secrets = state.setdefault("secrets", {})
            prev = secrets.get(subpath)
            current_ver = prev["version"] if prev else 0
            if cas_expected is not None and cas_expected != current_ver:
                sys.stderr.write(
                    f"Error writing data to secret/data/{subpath}: check-and-set parameter did not match the current version\\n"
                )
                save_state()
                sys.exit(2)
            payload = json.loads(rest.strip())
            new_version = current_ver + 1
            secrets[subpath] = {
                "version": new_version,
                "data": payload,
                "deletion_time": "",
                "destroyed": False,
            }
            if state.get("commitThenFailKvPut"):
                sys.stderr.write("simulated lost response after kv put commit\\n")
                save_state()
                sys.exit(1)
            sys.stdout.write(json.dumps({"data": {"version": new_version}}))
            save_state()
            sys.exit(0)

    if cmd[:2] == ["sh", "-c"] and "psql " in cmd[2]:
        sql = sys.stdin.read()
        match = re.search(r"""ALTER ROLE "((?:""|[^"])*)" WITH PASSWORD '((?:''|[^'])*)'""", sql)
        if not match:
            sys.stderr.write("invalid SQL statement\\n")
            save_state()
            sys.exit(1)
        role = match.group(1).replace('""', '"')
        pw = match.group(2).replace("''", "'")
        updates = state.setdefault("serviceUpdates", {}).setdefault("postgres", [])
        if len(updates) >= 1 and state.get("failRollback"):
            sys.stderr.write("simulated postgres rollback failure\\n")
            save_state()
            sys.exit(1)
        updates.append(pw)
        state.setdefault("servicePasswords", {})["postgres"] = pw
        state.setdefault("serviceUsers", {})["postgres"] = role
        if state.get("commitThenFailServiceUpdate"):
            sys.stderr.write("simulated connection drop after postgres ALTER ROLE\\n")
            save_state()
            sys.exit(1)
        save_state()
        sys.exit(0)

    if cmd[:2] == ["rabbitmqctl", "change_password"]:
        pw = sys.stdin.read().rstrip("\\r\\n")
        user = cmd[2] if len(cmd) > 2 else ""
        updates = state.setdefault("serviceUpdates", {}).setdefault("rabbitmq", [])
        if len(updates) >= 1 and state.get("failRollback"):
            sys.stderr.write("simulated rabbitmq rollback failure\\n")
            save_state()
            sys.exit(1)
        updates.append(pw)
        state.setdefault("servicePasswords", {})["rabbitmq"] = pw
        state.setdefault("serviceUsers", {})["rabbitmq"] = user
        if state.get("commitThenFailServiceUpdate"):
            sys.stderr.write("simulated connection drop after rabbitmq change_password\\n")
            save_state()
            sys.exit(1)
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
  initBehavior?: "valid" | "fail_empty" | "invalid_json" | "missing_keys" | "emit_then_fail";
  initPayload?: { unseal_keys_b64: string[]; root_token: string };
  secrets?: Record<string, MockSecret>;
  servicePasswords?: Record<string, string>;
  serviceUsers?: Record<string, string>;
  serviceUpdates?: Record<string, string[]>;
  metadataError?:
    | "permission_denied"
    | "invalid_json"
    | "network_error"
    | Record<string, "permission_denied" | "invalid_json" | "network_error">;
  failKvPut?: boolean;
  commitThenFailKvPut?: boolean;
  failRereadAfterKvPut?: boolean;
  kvPutAttempted?: boolean;
  commitThenFailServiceUpdate?: boolean;
  simulateConcurrentWriteBeforeKvPut?: {
    subpath: string;
    data: Record<string, string>;
  };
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

  it("reconciles committed KV write after lost kv put response and completes rollout without rolling back", () => {
    const rootToken = "s.super-secret-root-token-reconcile";
    const oldPw = "OldPostgresReconcile1!";
    const newPw = "NewPostgresReconcile2!";
    const harness = createHarness({
      rootToken,
      commitThenFailKvPut: true,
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
    expect(state.serviceUpdates?.postgres).toEqual([newPw]);
    expect(state.servicePasswords?.postgres).toBe(newPw);
    expect(state.secrets?.["jobs/postgres"]?.version).toBe(2);
    expect(state.secrets?.["jobs/postgres"]?.data.password).toBe(newPw);
    expect(
      state.calls?.some(
        (call) =>
          call.includes("rollout") &&
          call.includes("restart") &&
          call.includes("deploy/api") &&
          call.includes("deploy/worker"),
      ),
    ).toBe(true);
    expect(existsSync(join(harness.openbaoDir, "recovery"))).toBe(false);
    expect(result.stderr).toContain("already committed version 2");
    assertNoSecretsLeaked(result, state, [rootToken, oldPw, newPw]);
  });

  it("leaves backing service untouched and saves recovery file when kv put and re-read both fail", () => {
    const rootToken = "s.super-secret-root-token-unreachable";
    const oldPw = "OldPostgresUnreach1!";
    const newPw = "NewPostgresUnreach2!";
    const harness = createHarness({
      rootToken,
      failKvPut: true,
      failRereadAfterKvPut: true,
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
    expect(state.serviceUpdates?.postgres).toEqual([newPw]);
    expect(state.servicePasswords?.postgres).toBe(newPw);
    expect(state.calls?.some((call) => call.includes("rollout"))).toBe(false);

    const recoveryDir = join(harness.openbaoDir, "recovery");
    expect(existsSync(recoveryDir)).toBe(true);
    const files = readdirSync(recoveryDir);
    expect(files).toHaveLength(1);
    const recoveryFile = join(recoveryDir, files[0]);
    expect(statSync(recoveryFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(recoveryFile, "utf8")).toBe(newPw);
    expect(result.stderr).toContain(recoveryFile);
    expect(result.stderr).toContain("UNTOUCHED");
    assertNoSecretsLeaked(result, state, [rootToken, oldPw, newPw]);
  });

  it("preserves whitespace in postgres database and username metadata during rotation", () => {
    const rootToken = "s.super-secret-root-token-ws";
    const oldPw = "OldWsPostgresPass123!";
    const newPw = "NewWsPostgresPass456!";
    const harness = createHarness({
      rootToken,
      secrets: {
        "jobs/postgres": {
          version: 1,
          data: {
            username: "jobs user",
            password: oldPw,
            database: "jobs db",
            extra_field: "keep me",
          },
        },
      },
      servicePasswords: { postgres: oldPw },
    });

    const result = harness.runScript("openbao-rotate.sh", ["postgres", "--password-stdin"], {
      stdin: `${newPw}\n`,
    });
    const state = harness.readState();

    expect(result.status).toBe(0);
    expect(state.serviceUsers?.postgres).toBe("jobs user");
    expect(state.servicePasswords?.postgres).toBe(newPw);
    expect(state.secrets?.["jobs/postgres"]).toEqual({
      version: 2,
      data: {
        username: "jobs user",
        password: newPw,
        database: "jobs db",
        extra_field: "keep me",
      },
      deletion_time: "",
      destroyed: false,
    });
    assertNoSecretsLeaked(result, state, [rootToken, oldPw, newPw]);
  });

  it("passes -cas=<PREV_VERSION> and aborts with recovery file on concurrent KV conflict", () => {
    const rootToken = "s.super-secret-root-token-cas-conflict";
    const oldPw = "OldCasPostgresPass123!";
    const concurrentPw = "ConcurrentPostgresPass999!";
    const newPw = "AttemptedCasPass456!";
    const harness = createHarness({
      rootToken,
      secrets: {
        "jobs/postgres": {
          version: 2,
          data: { username: "jobs_user", password: oldPw, database: "jobs_db" },
        },
      },
      servicePasswords: { postgres: oldPw },
      simulateConcurrentWriteBeforeKvPut: {
        subpath: "jobs/postgres",
        data: { username: "jobs_user", password: concurrentPw, database: "jobs_db" },
      },
    });

    const result = harness.runScript("openbao-rotate.sh", ["postgres", "--password-stdin"], {
      stdin: `${newPw}\n`,
    });
    const state = harness.readState();

    expect(result.status).not.toBe(0);
    expect(
      state.calls?.some(
        (call) => call.includes("kv") && call.includes("put") && call.includes("-cas=2"),
      ),
    ).toBe(true);
    expect(state.secrets?.["jobs/postgres"]?.version).toBe(3);
    expect(state.secrets?.["jobs/postgres"]?.data.password).toBe(concurrentPw);
    expect(state.serviceUpdates?.postgres).toEqual([newPw]);
    expect(state.calls?.some((call) => call.includes("rollout"))).toBe(false);

    const recoveryDir = join(harness.openbaoDir, "recovery");
    const files = readdirSync(recoveryDir);
    expect(files).toHaveLength(1);
    const recoveryFile = join(recoveryDir, files[0]);
    expect(statSync(recoveryFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(recoveryFile, "utf8")).toBe(newPw);
    expect(result.stderr).toContain("conflict");
    expect(result.stderr).toContain(recoveryFile);
    assertNoSecretsLeaked(result, state, [rootToken, oldPw, concurrentPw, newPw]);
  });

  it("preserves recovery file and skips OpenBao/rollout on ambiguous backing-service failure", () => {
    const rootToken = "s.super-secret-root-token-svc-ambig";
    const oldPw = "OldAmbigPostgres123!";
    const newPw = "NewAmbigPostgres456!";
    const harness = createHarness({
      rootToken,
      commitThenFailServiceUpdate: true,
      secrets: {
        "jobs/postgres": {
          version: 4,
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
    expect(state.secrets?.["jobs/postgres"]?.version).toBe(4);
    expect(state.secrets?.["jobs/postgres"]?.data.password).toBe(oldPw);
    expect(state.calls?.some((call) => call.includes("kv") && call.includes("put"))).toBe(false);
    expect(state.calls?.some((call) => call.includes("rollout"))).toBe(false);

    const recoveryDir = join(harness.openbaoDir, "recovery");
    const files = readdirSync(recoveryDir);
    expect(files).toHaveLength(1);
    const recoveryFile = join(recoveryDir, files[0]);
    expect(statSync(recoveryFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(recoveryFile, "utf8")).toBe(newPw);
    expect(result.stderr).toContain(recoveryFile);
    expect(result.stderr).toContain("uncertain");
    assertNoSecretsLeaked(result, state, [rootToken, oldPw, newPw]);
  });

  it("fails fast when per-service flock is already held", async () => {
    const rootToken = "s.super-secret-root-token-lock";
    const oldPw = "OldLockedPostgres123!";
    const newPw = "NewLockedPostgres456!";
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
    writeFileSync(
      harness.envFile,
      [
        "POSTGRES_USER=jobs_user",
        "POSTGRES_DB=jobs_db",
        `POSTGRES_PASSWORD=${newPw}`,
        "RABBITMQ_USER=jobs",
        "RABBITMQ_PASSWORD=SafeRabbitLockPass123",
      ].join("\n"),
      "utf8",
    );

    const lockDir = join(harness.openbaoDir, "locks");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const lockFile = join(lockDir, "jobs-postgres.lock");
    writeFileSync(lockFile, "", { mode: 0o600 });

    const holder = spawn("flock", ["-x", lockFile, "sh", "-c", "echo LOCKED; sleep 30"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      holder.stdout.once("data", () => resolveReady());
      holder.once("error", rejectReady);
      holder.once("exit", (code) => rejectReady(new Error(`flock holder exited early: ${code}`)));
    });

    try {
      const rotateRes = harness.runScript("openbao-rotate.sh", ["postgres", "--password-stdin"], {
        stdin: `${newPw}\n`,
      });
      const stateAfterRotate = harness.readState();
      expect(rotateRes.status).not.toBe(0);
      expect(rotateRes.stderr).toContain("already in progress");
      expect(stateAfterRotate.calls ?? []).toHaveLength(0);
      assertNoSecretsLeaked(rotateRes, stateAfterRotate, [rootToken, oldPw, newPw]);

      const putRes = harness.runScript("openbao-put-secrets.sh");
      const stateAfterPut = harness.readState();
      expect(putRes.status).not.toBe(0);
      expect(putRes.stderr).toContain("already in progress");
      expect(stateAfterPut.calls?.some((call) => call.includes("kv") && call.includes("put"))).toBe(
        false,
      );
      assertNoSecretsLeaked(putRes, stateAfterPut, [rootToken, oldPw, newPw]);
    } finally {
      holder.kill("SIGTERM");
    }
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
    expect(
      stateAfterFirst.calls?.some(
        (call) =>
          call.includes("kv") &&
          call.includes("put") &&
          call.includes("-cas=0") &&
          call.includes("jobs/rabbitmq"),
      ),
    ).toBe(true);
    assertNoSecretsLeaked(first, stateAfterFirst, [rootToken, rotatedPgPw, stalePgPw, rmqPw]);

    // 2. Deleted secret should be written again without --force using -cas=<current_version>.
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
    expect(
      stateAfterSecond.calls?.some(
        (call) =>
          call.includes("kv") &&
          call.includes("put") &&
          call.includes("-cas=1") &&
          call.includes("jobs/rabbitmq"),
      ),
    ).toBe(true);
    assertNoSecretsLeaked(second, stateAfterSecond, [rootToken, rotatedPgPw, stalePgPw, rmqPw]);

    // 3. --force overwrites even active secrets and omits -cas.
    harness.writeState({ ...stateAfterSecond, calls: [] });
    const third = harness.runScript("openbao-put-secrets.sh", ["--force"]);
    const stateAfterThird = harness.readState();

    expect(third.status).toBe(0);
    expect(third.stdout).toContain("secret/jobs/postgres: written (version 4)");
    expect(third.stdout).toContain("secret/jobs/rabbitmq: written (version 3)");
    expect(stateAfterThird.secrets?.["jobs/postgres"]?.data.password).toBe(stalePgPw);
    expect(
      stateAfterThird.calls?.some(
        (call) =>
          call.includes("kv") &&
          call.includes("put") &&
          call.some((arg) => arg.startsWith("-cas=")),
      ),
    ).toBe(false);
    assertNoSecretsLeaked(third, stateAfterThird, [rootToken, rotatedPgPw, stalePgPw, rmqPw]);
  });

  it("fails closed without overwriting on metadata permission, network, and JSON errors", () => {
    const rootToken = "s.super-secret-root-token-meta-err";
    const existingPgPw = "ExistingPgSecretKeep123!";
    const envPgPw = "EnvPgShouldNotWrite456!";
    const modes = ["permission_denied", "network_error", "invalid_json"] as const;

    for (const mode of modes) {
      const harness = createHarness({
        rootToken,
        metadataError: { "jobs/postgres": mode },
        secrets: {
          "jobs/postgres": {
            version: 2,
            data: { username: "jobs_user", password: existingPgPw, database: "jobs_db" },
          },
        },
      });
      writeFileSync(
        harness.envFile,
        [
          "POSTGRES_USER=jobs_user",
          "POSTGRES_DB=jobs_db",
          `POSTGRES_PASSWORD=${envPgPw}`,
          "RABBITMQ_USER=jobs",
          "RABBITMQ_PASSWORD=SafeRabbitEnvPass123",
        ].join("\n"),
        "utf8",
      );

      const result = harness.runScript("openbao-put-secrets.sh");
      const state = harness.readState();

      expect(result.status).not.toBe(0);
      expect(state.secrets?.["jobs/postgres"]?.version).toBe(2);
      expect(state.secrets?.["jobs/postgres"]?.data.password).toBe(existingPgPw);
      expect(state.calls?.some((call) => call.includes("kv") && call.includes("put"))).toBe(false);
      assertNoSecretsLeaked(result, state, [rootToken, existingPgPw, envPgPw]);
    }
  });

  it("fails on concurrent creation via -cas=0", () => {
    const rootToken = "s.super-secret-root-token-put-cas0";
    const concurrentPgPw = "ConcurrentCreatedPg123!";
    const envPgPw = "EnvCreatedPg456!";
    const harness = createHarness({
      rootToken,
      simulateConcurrentWriteBeforeKvPut: {
        subpath: "jobs/postgres",
        data: { username: "jobs_user", password: concurrentPgPw, database: "jobs_db" },
      },
    });
    writeFileSync(
      harness.envFile,
      [
        "POSTGRES_USER=jobs_user",
        "POSTGRES_DB=jobs_db",
        `POSTGRES_PASSWORD=${envPgPw}`,
        "RABBITMQ_USER=jobs",
        "RABBITMQ_PASSWORD=SafeRabbitCas0Pass123",
      ].join("\n"),
      "utf8",
    );

    const result = harness.runScript("openbao-put-secrets.sh");
    const state = harness.readState();

    expect(result.status).not.toBe(0);
    expect(state.secrets?.["jobs/postgres"]?.version).toBe(1);
    expect(state.secrets?.["jobs/postgres"]?.data.password).toBe(concurrentPgPw);
    expect(
      state.calls?.some(
        (call) =>
          call.includes("kv") &&
          call.includes("put") &&
          call.includes("-cas=0") &&
          call.includes("jobs/postgres"),
      ),
    ).toBe(true);
    assertNoSecretsLeaked(result, state, [rootToken, concurrentPgPw, envPgPw]);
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

  it("preserves non-empty init output with mode 0600 when kubectl exec exits nonzero", () => {
    const rootToken = "s.super-secret-root-token-init-drop";
    const initKey = "secret-unseal-share-emit-fail";
    const harness = createHarness(
      {
        rootToken,
        initialized: false,
        initBehavior: "emit_then_fail",
        initPayload: {
          unseal_keys_b64: [initKey],
          root_token: rootToken,
        },
      },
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
    expect(JSON.parse(readFileSync(preservedPath, "utf8"))).toEqual({
      unseal_keys_b64: [initKey],
      root_token: rootToken,
    });
    expect(result.stderr).toContain(preservedPath);
    expect(result.stderr).toContain("may have succeeded");
    expect(result.stderr).toContain("bao operator init -status");
    assertNoSecretsLeaked(result, state, [rootToken, initKey]);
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
