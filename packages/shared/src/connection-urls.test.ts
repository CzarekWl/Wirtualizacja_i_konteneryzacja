import { describe, expect, it } from "vitest";
import { buildDatabaseUrl, buildRabbitMqUrl } from "./connection-urls.js";

describe("buildDatabaseUrl", () => {
  it("returns undefined unless the user, password, and database are present", () => {
    expect(buildDatabaseUrl({})).toBeUndefined();
    expect(buildDatabaseUrl({ user: "jobs" })).toBeUndefined();
    expect(buildDatabaseUrl({ user: "jobs", password: "secret" })).toBeUndefined();
  });

  it("builds a local URL with percent-encoded credentials by default", () => {
    expect(
      buildDatabaseUrl({
        user: "jobs user",
        password: "p@ss/word",
        database: "jobs db",
      }),
    ).toBe("postgresql://jobs%20user:p%40ss%2Fword@localhost:5432/jobs%20db");
  });

  it("uses the configured host and port", () => {
    expect(
      buildDatabaseUrl({
        host: "postgres",
        port: "6543",
        user: "jobs",
        password: "secret",
        database: "jobs",
      }),
    ).toBe("postgresql://jobs:secret@postgres:6543/jobs");
  });
});

describe("buildRabbitMqUrl", () => {
  it("returns undefined unless the user and password are present", () => {
    expect(buildRabbitMqUrl({})).toBeUndefined();
    expect(buildRabbitMqUrl({ user: "jobs" })).toBeUndefined();
    expect(buildRabbitMqUrl({ password: "secret" })).toBeUndefined();
  });

  it("builds a local URL with percent-encoded credentials by default", () => {
    expect(
      buildRabbitMqUrl({
        user: "jobs user",
        password: "p@ss/word",
      }),
    ).toBe("amqp://jobs%20user:p%40ss%2Fword@localhost:5672");
  });

  it("uses the configured host and port", () => {
    expect(
      buildRabbitMqUrl({
        host: "rabbitmq",
        port: "5673",
        user: "jobs",
        password: "secret",
      }),
    ).toBe("amqp://jobs:secret@rabbitmq:5673");
  });
});
