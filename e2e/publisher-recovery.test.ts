import { QUEUES, type JobRequest } from "@jobs/shared";
import { connect } from "amqplib";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createApp } from "../apps/api/src/app.js";
import { createRabbitPublisher } from "../apps/api/src/rabbitmq.js";
import { availablePort, postJob, startApi, type RunningApi } from "./support/api.js";
import { createRabbitMqCredentials, rabbitMqUrlAt, startRabbitMq } from "./support/containers.js";

const jobRequest = {
  type: "sum",
  payload: { numbers: [1, 2] },
} satisfies JobRequest;

it("recovers in the running API after RabbitMQ becomes available", async () => {
  const credentials = createRabbitMqCredentials();
  const port = await availablePort();
  const url = rabbitMqUrlAt(credentials, "127.0.0.1", port);
  // Only the two inserts need IDs the API's failure update is covered by its unit tests.
  const ids = [randomUUID(), randomUUID()];
  let insertCount = 0;
  const query = vi.fn((statement: string) => {
    if (statement.startsWith("INSERT INTO jobs")) {
      return Promise.resolve({ rows: [{ id: ids[insertCount++], status: "pending" }] });
    }
    return Promise.resolve({ rows: [] });
  });
  const publisher = createRabbitPublisher(url);
  const logError = vi.spyOn(console, "error").mockImplementation(() => {});
  let api: RunningApi | undefined;
  let rabbitmq: Awaited<ReturnType<typeof startRabbitMq>> | undefined;

  try {
    api = await startApi(createApp({ connect: vi.fn(), query }, publisher));

    const initialResponse = await postJob(api.baseUrl, jobRequest);
    // The API is already running but the broker port is not listening yet.
    expect(initialResponse.status).toBe(500);

    // Start the broker on the port the publisher was created with.
    rabbitmq = await startRabbitMq(credentials, port);

    const recoveredResponse = await postJob(api.baseUrl, jobRequest);
    expect(recoveredResponse.status).toBe(202);
    expect(await recoveredResponse.json()).toEqual({ id: ids[1], status: "pending" });

    const verificationConnection = await connect(url);
    try {
      const verificationChannel = await verificationConnection.createChannel();
      const message = await verificationChannel.get(QUEUES.JOBS, { noAck: true });
      if (message === false) {
        throw new Error("Recovered message was not present in the jobs queue");
      }
      expect(JSON.parse(message.content.toString())).toEqual({
        version: 1,
        jobId: ids[1],
        attempt: 1,
        ...jobRequest,
      });
      await verificationChannel.close();
    } finally {
      await verificationConnection.close();
    }
  } finally {
    logError.mockRestore();
    await Promise.allSettled([api?.close(), publisher.close()]);
    await rabbitmq?.stop();
  }
});
