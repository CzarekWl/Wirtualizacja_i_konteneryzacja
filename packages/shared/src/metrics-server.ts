import { createServer, type Server } from "node:http";

export interface MetricsRegistry {
  contentType: string;
  metrics(): Promise<string>;
}

export function parseMetricsPort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error("METRICS_PORT must be an integer between 1 and 65535");
  }
  const port = Number(raw);
  if (port < 1 || port > 65_535) {
    throw new Error("METRICS_PORT must be an integer between 1 and 65535");
  }
  return port;
}

export function createMetricsServer(register: MetricsRegistry): Server {
  return createServer((request, response) => {
    if (request.method === "GET" && request.url === "/metrics") {
      void register.metrics().then(
        (body) => {
          response.writeHead(200, { "content-type": register.contentType });
          response.end(body);
        },
        () => {
          response.writeHead(500);
          response.end("Failed to collect metrics");
        },
      );
      return;
    }

    response.writeHead(404);
    response.end("Not found");
  });
}

export async function startMetricsServer(
  port: number,
  register: MetricsRegistry,
  onError?: (error: Error) => void,
): Promise<Server> {
  const server = createMetricsServer(register);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, () => {
      server.removeListener("error", reject);
      server.on("error", (error) => {
        if (onError) {
          onError(error);
        } else {
          console.error("Metrics server error");
        }
      });
      resolve();
    });
  });

  return server;
}
