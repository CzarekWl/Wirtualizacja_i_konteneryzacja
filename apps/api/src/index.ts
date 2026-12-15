import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import {
  buildDatabaseUrl,
  buildRabbitMqUrl,
  createMetricsServer,
  parseMetricsPort,
  SHARED_PACKAGE_NAME,
} from "@jobs/shared";
import { createApp } from "./app.js";
import { createPool } from "./database.js";
import { createApiMetrics } from "./metrics.js";
import { createRabbitPublisher } from "./rabbitmq.js";

export { SHARED_PACKAGE_NAME };
export const SERVICE_NAME = "@jobs/api";

export function startServer() {
  const connectionString =
    process.env.DATABASE_URL ||
    buildDatabaseUrl({
      host: process.env.POSTGRES_HOST,
      port: process.env.POSTGRES_PORT,
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
      database: process.env.POSTGRES_DB,
    });
  if (!connectionString) {
    throw new Error(
      "DATABASE_URL or POSTGRES_USER, POSTGRES_PASSWORD, and POSTGRES_DB environment variables are required",
    );
  }

  const metricsPort = parseMetricsPort(process.env.METRICS_PORT);
  const pool = createPool(connectionString);
  const rabbitMqUrl =
    process.env.RABBITMQ_URL ||
    buildRabbitMqUrl({
      host: process.env.RABBITMQ_HOST,
      port: process.env.RABBITMQ_PORT,
      user: process.env.RABBITMQ_USER,
      password: process.env.RABBITMQ_PASSWORD,
    });
  const publisher = createRabbitPublisher(rabbitMqUrl);
  const metrics = createApiMetrics();
  const app = createApp(pool, publisher, metrics);
  const port = Number(process.env.PORT ?? 3000);
  const server = app.listen(port, () => {
    console.info(`API listening on port ${port}`);
  });
  const metricsServer =
    metricsPort === undefined ? undefined : createMetricsServer(metrics.register);

  let isShuttingDown = false;
  let metricsServerFailed = false;
  const shutdown = () => {
    if (isShuttingDown) {
      return;
    }

    isShuttingDown = true;
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
    if (metricsServer && (!metricsServerFailed || metricsServer.listening)) {
      metricsServer.close((error) => {
        if (error) {
          console.error("Failed to close metrics server");
          process.exitCode = 1;
        }
      });
    }
    server.close((error) => {
      if (error) {
        console.error("Failed to close API server");
        process.exitCode = 1;
      }

      void pool.end().catch(() => {
        console.error("Failed to close database connection pool");
        process.exitCode = 1;
      });
      void publisher.close().catch(() => {
        console.error("Failed to close RabbitMQ connection");
        process.exitCode = 1;
      });
    });
  };

  if (metricsServer && metricsPort !== undefined) {
    metricsServer.on("error", (error) => {
      metricsServerFailed = true;
      console.error("Metrics server failed", { error });
      process.exitCode = 1;
      shutdown();
    });
    metricsServer.listen(metricsPort);
  }

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  return { server, metricsServer, pool, shutdown };
}

const isMainModule =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

let server: Server | undefined;
if (isMainModule) {
  server = startServer().server;
}

export { server };
