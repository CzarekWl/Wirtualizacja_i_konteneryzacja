interface DatabaseUrlOptions {
  host?: string;
  port?: string;
  user?: string;
  password?: string;
  database?: string;
}

interface RabbitMqUrlOptions {
  host?: string;
  port?: string;
  user?: string;
  password?: string;
}

/** Builds a PostgreSQL URL, or undefined when the credentials are incomplete. */
export function buildDatabaseUrl({
  host,
  port,
  user,
  password,
  database,
}: DatabaseUrlOptions): string | undefined {
  if (!user || !password || !database) {
    return undefined;
  }

  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host || "localhost"}:${port || "5432"}/${encodeURIComponent(database)}`;
}

/** Builds an AMQP URL, or undefined when the credentials are incomplete. */
export function buildRabbitMqUrl({
  host,
  port,
  user,
  password,
}: RabbitMqUrlOptions): string | undefined {
  if (!user || !password) {
    return undefined;
  }

  return `amqp://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host || "localhost"}:${port || "5672"}`;
}
