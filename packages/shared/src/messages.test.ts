import { describe, it, expect } from "vitest";
import { JobMessage } from "./messages.js";

describe("JobMessage validation", () => {
  const validSumMessage = {
    version: 1,
    jobId: "550e8400-e29b-41d4-a716-446655440000",
    type: "sum",
    payload: { numbers: [10, 20, 30] },
    attempt: 1,
  };
  const validCsvStatsMessage = {
    version: 1,
    jobId: "8f798bb8-e68c-4c80-b6a4-fba706ecb4c8",
    type: "csv_stats",
    payload: { csv: "value\n10" },
    attempt: 1,
  };

  it("accepts a valid job message", () => {
    expect(JobMessage.safeParse(validSumMessage).success).toBe(true);
    expect(JobMessage.safeParse(validCsvStatsMessage).success).toBe(true);
  });

  it.each([
    ["sum payload without numbers", { ...validSumMessage, payload: {} }],
    ["sum payload with an empty array", { ...validSumMessage, payload: { numbers: [] } }],
    [
      "sum payload with a non-numeric value",
      { ...validSumMessage, payload: { numbers: [1, "2"] } },
    ],
    ["sum payload with the wrong type", { ...validSumMessage, payload: { numbers: "1,2" } }],
    ["csv_stats payload without csv", { ...validCsvStatsMessage, payload: {} }],
    ["csv_stats payload with empty csv", { ...validCsvStatsMessage, payload: { csv: "" } }],
    ["csv_stats payload with the wrong type", { ...validCsvStatsMessage, payload: { csv: 123 } }],
    [
      "job message without payload",
      Object.fromEntries(Object.entries(validSumMessage).filter(([key]) => key !== "payload")),
    ],
    [
      "job message without job type",
      Object.fromEntries(Object.entries(validSumMessage).filter(([key]) => key !== "type")),
    ],
    ["job message with unsupported type", { ...validSumMessage, type: "unknown" }],
    [
      "job message without jobId",
      Object.fromEntries(Object.entries(validSumMessage).filter(([key]) => key !== "jobId")),
    ],
    ["job message with invalid jobId", { ...validSumMessage, jobId: "not-a-uuid" }],
    ["job message with invalid version", { ...validSumMessage, version: 2 }],
    ["job message with invalid attempt", { ...validSumMessage, attempt: 0 }],
  ])("rejects %s", (_description, message) => {
    expect(JobMessage.safeParse(message).success).toBe(false);
  });
});
