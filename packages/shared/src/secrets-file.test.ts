import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  JobsSecretsFileError,
  loadJobsSecrets,
  readJobsSecretsFile,
  resolveConnectionUrls,
} from "./secrets-file.js";

describe("secrets-file", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "secrets-file-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeTempFile(name: string, content: string): string {
    const filePath = join(tempDir, name);
    writeFileSync(filePath, content, "utf8");
    return filePath;
  }

  it("reads and validates a well-formed secrets JSON file", () => {
    const filePath = writeTempFile(
      "jobs.json",
      JSON.stringify({
        postgres: {
          username: "pg-user",
          password: "pg-secret-value",
          database: "jobs-db",
        },
        rabbitmq: {
          username: "rmq-user",
          password: "rmq-secret-value",
        },
      }),
    );

    expect(readJobsSecretsFile(filePath)).toEqual({
      postgres: {
        username: "pg-user",
        password: "pg-secret-value",
        database: "jobs-db",
      },
      rabbitmq: {
        username: "rmq-user",
        password: "rmq-secret-value",
      },
    });
  });

  it("throws a clear error when the file path is empty or whitespace", () => {
    expect(() => readJobsSecretsFile("")).toThrow(JobsSecretsFileError);
    expect(() => readJobsSecretsFile("   ")).toThrow(
      "JOBS_SECRETS_FILE must be a non-empty file path",
    );
  });

  it("throws a clear error with the path when the file is missing", () => {
    const missingPath = join(tempDir, "does-not-exist.json");

    expect(() => readJobsSecretsFile(missingPath)).toThrow(JobsSecretsFileError);
    expect(() => readJobsSecretsFile(missingPath)).toThrow(
      `Failed to read secrets file "${missingPath}" (ENOENT)`,
    );
  });

  it("throws a clear error when the path cannot be read as a file (e.g. directory)", () => {
    expect(() => readJobsSecretsFile(tempDir)).toThrow(JobsSecretsFileError);
    expect(() => readJobsSecretsFile(tempDir)).toThrow(
      `Failed to read secrets file "${tempDir}" (EISDIR)`,
    );
  });

  it("wraps invalid JSON errors without leaking any secret values from the file", () => {
    const secretToken = "SUPER_SECRET_PASSWORD_987654321";
    const filePath = writeTempFile("broken.json", `{"postgres":{"password":"${secretToken}"`);

    let caught: unknown;
    try {
      readJobsSecretsFile(filePath);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(JobsSecretsFileError);
    const message = (caught as Error).message;
    expect(message).toBe(`Secrets file "${filePath}" does not contain valid JSON`);
    expect(message).not.toContain(secretToken);
  });

  it("reports missing required fields without leaking other secret values", () => {
    const pgSecret = "PG_TOP_SECRET_111";
    const rmqSecret = "RMQ_TOP_SECRET_222";
    const filePath = writeTempFile(
      "missing-field.json",
      JSON.stringify({
        postgres: {
          username: "jobs",
          password: pgSecret,
        },
        rabbitmq: {
          username: "jobs",
          password: rmqSecret,
        },
      }),
    );

    let caught: unknown;
    try {
      readJobsSecretsFile(filePath);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(JobsSecretsFileError);
    const message = (caught as Error).message;
    expect(message).toContain(filePath);
    expect(message).toContain("postgres.database");
    expect(message).not.toContain(pgSecret);
    expect(message).not.toContain(rmqSecret);
  });

  it("rejects empty strings and wrong types without leaking secret values", () => {
    const secretValue = "LEAK_CHECK_SECRET_VALUE";
    const filePath = writeTempFile(
      "wrong-types.json",
      JSON.stringify({
        postgres: {
          username: "",
          password: secretValue,
          database: 12345,
        },
        rabbitmq: {
          username: "jobs",
          password: true,
        },
      }),
    );

    let caught: unknown;
    try {
      readJobsSecretsFile(filePath);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(JobsSecretsFileError);
    const message = (caught as Error).message;
    expect(message).toContain(filePath);
    expect(message).toContain("postgres.username");
    expect(message).toContain("postgres.database");
    expect(message).toContain("rabbitmq.password");
    expect(message).not.toContain(secretValue);
    expect(message).not.toContain("12345");
  });

  it("rejects non-object JSON roots without leaking values", () => {
    const secretValue = "ARRAY_SECRET_VALUE";
    const filePath = writeTempFile("array.json", JSON.stringify([secretValue]));

    let caught: unknown;
    try {
      readJobsSecretsFile(filePath);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(JobsSecretsFileError);
    const message = (caught as Error).message;
    expect(message).toContain(filePath);
    expect(message).toContain("root value must be a JSON object");
    expect(message).not.toContain(secretValue);
  });

  describe("loadJobsSecrets", () => {
    it("returns undefined when JOBS_SECRETS_FILE is unset", () => {
      expect(loadJobsSecrets({})).toBeUndefined();
    });

    it("throws when JOBS_SECRETS_FILE is set to an empty string", () => {
      expect(() => loadJobsSecrets({ JOBS_SECRETS_FILE: "" })).toThrow(JobsSecretsFileError);
    });
  });

  describe("resolveConnectionUrls", () => {
    it("uses JOBS_SECRETS_FILE credentials with env hosts/ports and overrides DATABASE_URL/RABBITMQ_URL", () => {
      const filePath = writeTempFile(
        "jobs.json",
        JSON.stringify({
          postgres: {
            username: "file user",
            password: "file/pg@pass",
            database: "file-db",
          },
          rabbitmq: {
            username: "file rmq",
            password: "file@rmq/pass",
          },
        }),
      );

      const resolved = resolveConnectionUrls({
        JOBS_SECRETS_FILE: filePath,
        POSTGRES_HOST: "postgres",
        POSTGRES_PORT: "5433",
        RABBITMQ_HOST: "rabbitmq",
        RABBITMQ_PORT: "5673",
        DATABASE_URL: "postgresql://env:env@ignored:5432/ignored",
        RABBITMQ_URL: "amqp://env:env@ignored:5672",
        POSTGRES_USER: "ignored",
        POSTGRES_PASSWORD: "ignored",
        POSTGRES_DB: "ignored",
        RABBITMQ_USER: "ignored",
        RABBITMQ_PASSWORD: "ignored",
      });

      expect(resolved).toEqual({
        databaseUrl: "postgresql://file%20user:file%2Fpg%40pass@postgres:5433/file-db",
        rabbitMqUrl: "amqp://file%20rmq:file%40rmq%2Fpass@rabbitmq:5673",
      });
    });

    it("does not silently fall back to env credentials when JOBS_SECRETS_FILE is set but broken", () => {
      const missingPath = join(tempDir, "missing.json");

      expect(() =>
        resolveConnectionUrls({
          JOBS_SECRETS_FILE: missingPath,
          DATABASE_URL: "postgresql://env:env@localhost:5432/jobs",
          RABBITMQ_URL: "amqp://env:env@localhost:5672",
        }),
      ).toThrow(JobsSecretsFileError);
    });

    it("preserves env fallback and DATABASE_URL/RABBITMQ_URL precedence when JOBS_SECRETS_FILE is unset", () => {
      expect(
        resolveConnectionUrls({
          DATABASE_URL: "postgresql://direct:pass@db:5432/jobs",
          POSTGRES_USER: "ignored",
          POSTGRES_PASSWORD: "ignored",
          POSTGRES_DB: "ignored",
          RABBITMQ_URL: "amqp://direct:pass@broker:5672",
          RABBITMQ_USER: "ignored",
          RABBITMQ_PASSWORD: "ignored",
        }),
      ).toEqual({
        databaseUrl: "postgresql://direct:pass@db:5432/jobs",
        rabbitMqUrl: "amqp://direct:pass@broker:5672",
      });

      expect(
        resolveConnectionUrls({
          POSTGRES_HOST: "pg",
          POSTGRES_PORT: "5432",
          POSTGRES_USER: "u",
          POSTGRES_PASSWORD: "p",
          POSTGRES_DB: "d",
          RABBITMQ_HOST: "rmq",
          RABBITMQ_PORT: "5672",
          RABBITMQ_USER: "ru",
          RABBITMQ_PASSWORD: "rp",
        }),
      ).toEqual({
        databaseUrl: "postgresql://u:p@pg:5432/d",
        rabbitMqUrl: "amqp://ru:rp@rmq:5672",
      });
    });
  });
});
