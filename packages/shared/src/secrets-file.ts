import { readFileSync } from "node:fs";
import { z } from "zod";
import { buildDatabaseUrl, buildRabbitMqUrl } from "./connection-urls.js";

const NonEmptySecretString = z.string().min(1);

const JobsSecretsSchema = z.object({
  postgres: z.object({
    username: NonEmptySecretString,
    password: NonEmptySecretString,
    database: NonEmptySecretString,
  }),
  rabbitmq: z.object({
    username: NonEmptySecretString,
    password: NonEmptySecretString,
  }),
});

export type JobsSecrets = z.infer<typeof JobsSecretsSchema>;

export interface ResolvedConnectionUrls {
  databaseUrl: string | undefined;
  rabbitMqUrl: string | undefined;
}

/** Error thrown when JOBS_SECRETS_FILE cannot be read, parsed, or validated. */
export class JobsSecretsFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobsSecretsFileError";
  }
}

function describeValidationIssues(issues: readonly z.core.$ZodIssue[]): string {
  const fields = new Set<string>();
  for (const issue of issues) {
    const path = issue.path.map(String).join(".");
    fields.add(path || "<root>");
  }
  const sorted = [...fields].sort();
  if (sorted.length === 1) {
    return sorted[0] === "<root>"
      ? "root value must be a JSON object with postgres and rabbitmq credentials"
      : `field "${sorted[0]}" is missing or must be a non-empty string`;
  }
  return `fields ${sorted.map((field) => `"${field}"`).join(", ")} are missing or invalid`;
}

/** Reads, parses, and validates a JSON credentials file without leaking secret values in errors. */
export function readJobsSecretsFile(filePath: string): JobsSecrets {
  if (filePath.trim().length === 0) {
    throw new JobsSecretsFileError("JOBS_SECRETS_FILE must be a non-empty file path");
  }

  let rawContent: string;
  try {
    rawContent = readFileSync(filePath, "utf8");
  } catch (error) {
    const code =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string"
        ? error.code
        : undefined;
    throw new JobsSecretsFileError(
      `Failed to read secrets file "${filePath}"${code ? ` (${code})` : ""}`,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawContent);
  } catch {
    // Intentionally omit JSON.parse's SyntaxError message because it can echo raw file snippets.
    throw new JobsSecretsFileError(`Secrets file "${filePath}" does not contain valid JSON`);
  }

  const result = JobsSecretsSchema.safeParse(parsedJson);
  if (!result.success) {
    throw new JobsSecretsFileError(
      `Invalid secrets file "${filePath}": ${describeValidationIssues(result.error.issues)}`,
    );
  }

  return result.data;
}

/**
 * Loads credentials from JOBS_SECRETS_FILE when configured, or returns undefined when unset.
 * Never falls back silently when JOBS_SECRETS_FILE is set but unreadable or invalid.
 */
export function loadJobsSecrets(env: NodeJS.ProcessEnv = process.env): JobsSecrets | undefined {
  if (env.JOBS_SECRETS_FILE === undefined) {
    return undefined;
  }
  return readJobsSecretsFile(env.JOBS_SECRETS_FILE);
}

/**
 * Resolves PostgreSQL and RabbitMQ connection URLs.
 * When JOBS_SECRETS_FILE is set, credentials come exclusively from that file combined with
 * POSTGRES_HOST/PORT and RABBITMQ_HOST/PORT (no silent fallback to env credentials).
 * When JOBS_SECRETS_FILE is unset, preserves existing DATABASE_URL/RABBITMQ_URL and env part precedence.
 */
export function resolveConnectionUrls(
  env: NodeJS.ProcessEnv = process.env,
): ResolvedConnectionUrls {
  const fileSecrets = loadJobsSecrets(env);
  if (fileSecrets !== undefined) {
    return {
      databaseUrl: buildDatabaseUrl({
        host: env.POSTGRES_HOST,
        port: env.POSTGRES_PORT,
        user: fileSecrets.postgres.username,
        password: fileSecrets.postgres.password,
        database: fileSecrets.postgres.database,
      }),
      rabbitMqUrl: buildRabbitMqUrl({
        host: env.RABBITMQ_HOST,
        port: env.RABBITMQ_PORT,
        user: fileSecrets.rabbitmq.username,
        password: fileSecrets.rabbitmq.password,
      }),
    };
  }

  return {
    databaseUrl:
      env.DATABASE_URL ||
      buildDatabaseUrl({
        host: env.POSTGRES_HOST,
        port: env.POSTGRES_PORT,
        user: env.POSTGRES_USER,
        password: env.POSTGRES_PASSWORD,
        database: env.POSTGRES_DB,
      }),
    rabbitMqUrl:
      env.RABBITMQ_URL ||
      buildRabbitMqUrl({
        host: env.RABBITMQ_HOST,
        port: env.RABBITMQ_PORT,
        user: env.RABBITMQ_USER,
        password: env.RABBITMQ_PASSWORD,
      }),
  };
}
