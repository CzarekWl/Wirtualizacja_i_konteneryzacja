import { randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RabbitMQContainer, type StartedRabbitMQContainer } from "@testcontainers/rabbitmq";

// Keep in sync with docker-compose.yaml.
const POSTGRES_IMAGE = "postgres:16-alpine";
const RABBITMQ_IMAGE = "rabbitmq:3.13-management-alpine";
const RABBITMQ_AMQP_PORT = 5672;

export interface RabbitMqCredentials {
  username: string;
  password: string;
}

export function createRabbitMqCredentials(): RabbitMqCredentials {
  // Ephemeral per-run credentials avoid shipping a known broker login.
  return {
    username: `user_${randomUUID().replaceAll("-", "")}`,
    password: randomUUID().replaceAll("-", ""),
  };
}

export async function startPostgres(): Promise<StartedPostgreSqlContainer> {
  const id = randomUUID().replaceAll("-", "");
  return await new PostgreSqlContainer(POSTGRES_IMAGE)
    .withUsername(`user_${id}`)
    .withPassword(id)
    .withDatabase(`db_${id}`)
    .start();
}

export function rabbitMqUrlAt(
  credentials: RabbitMqCredentials,
  host: string,
  port: number,
): string {
  return `amqp://${encodeURIComponent(credentials.username)}:${encodeURIComponent(credentials.password)}@${host}:${port}`;
}

export function rabbitMqUrl(
  credentials: RabbitMqCredentials,
  container: StartedRabbitMQContainer,
): string {
  return rabbitMqUrlAt(
    credentials,
    container.getHost(),
    container.getMappedPort(RABBITMQ_AMQP_PORT),
  );
}

export async function startRabbitMq(
  credentials: RabbitMqCredentials,
  hostPort?: number,
): Promise<StartedRabbitMQContainer> {
  const container = new RabbitMQContainer(RABBITMQ_IMAGE).withEnvironment({
    RABBITMQ_DEFAULT_USER: credentials.username,
    RABBITMQ_DEFAULT_PASS: credentials.password,
  });
  if (hostPort !== undefined) {
    // Pin the port so a client can target the broker before it is running.
    container.withExposedPorts({ container: RABBITMQ_AMQP_PORT, host: hostPort });
  }
  return await container.start();
}

export async function startPostgresAndRabbitMq(
  credentials: RabbitMqCredentials,
): Promise<{ postgres: StartedPostgreSqlContainer; rabbitmq: StartedRabbitMQContainer }> {
  // If one container fails, stop the other instead of leaking it for the session.
  const results = await Promise.allSettled([startPostgres(), startRabbitMq(credentials)]);
  const postgres = results[0].status === "fulfilled" ? results[0].value : undefined;
  const rabbitmq = results[1].status === "fulfilled" ? results[1].value : undefined;
  if (!postgres || !rabbitmq) {
    await Promise.allSettled([postgres?.stop(), rabbitmq?.stop()]);
    const failure = results.find((result) => result.status === "rejected");
    throw new Error("Failed to start test containers", {
      cause: failure?.status === "rejected" ? failure.reason : undefined,
    });
  }
  return { postgres, rabbitmq };
}
