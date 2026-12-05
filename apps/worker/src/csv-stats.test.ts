import { JobMessage } from "@jobs/shared";
import { describe, expect, it } from "vitest";
import { processCsvStatsJob } from "./csv-stats.js";

function job(csv: string): Extract<JobMessage, { type: "csv_stats" }> {
  return {
    version: 1,
    jobId: "8f798bb8-e68c-4c80-b6a4-fba706ecb4c8",
    attempt: 1,
    type: "csv_stats",
    payload: { csv },
  };
}

describe("processCsvStatsJob", () => {
  it("uses the value column from the header and aggregates several rows", () => {
    expect(processCsvStatsJob(job("label,value,extra\na,10,9\nb,20,8\nc,30,7\n"))).toEqual({
      count: 3,
      sum: 60,
      min: 10,
      max: 30,
      avg: 20,
    });
  });

  it.each(["value", "Value", "VALUE", "vAlUe", " \tVaLuE \t"])(
    "matches the value column for header %j",
    (header) => {
      expect(processCsvStatsJob(job(`label,${header},extra\na,2,9\nb,4,8`))).toEqual({
        count: 2,
        sum: 6,
        min: 2,
        max: 4,
        avg: 3,
      });
    },
  );

  it("handles negative decimals and scientific notation", () => {
    expect(processCsvStatsJob(job("value\n -4.5 \n+.5\n-2e0"))).toEqual({
      count: 3,
      sum: -6,
      min: -4.5,
      max: 0.5,
      avg: -2,
    });
  });

  it("handles a BOM, CRLF, escaped quotes, and quoted multiline fields", () => {
    const csv =
      '\uFEFF"label","value"\r\n"comma, emoji 😀","2"\r\n"two\r\nlines and ""quotes""",4\r\n';
    expect(JobMessage.safeParse(job(csv)).success).toBe(true);
    expect(processCsvStatsJob(job(csv))).toEqual({ count: 2, sum: 6, min: 2, max: 4, avg: 3 });
  });

  it("reports the CSV record number after an embedded newline", () => {
    const csv = 'label,value\r\n"first\r\nrecord",2\r\nsecond,nope';
    expect(() => processCsvStatsJob(job(csv))).toThrow(
      'CSV row 3: "value" must be a finite number',
    );
  });

  it("reports the record number of an unterminated quoted field", () => {
    const csv = 'label,value\r\n"first\r\nrecord",2\r\n"unterminated,3';
    expect(() => processCsvStatsJob(job(csv))).toThrow(
      /^CSV row 3: malformed field or missing separator$/,
    );
  });

  it("processes a quoted field at the shared CSV size limit", () => {
    const prefix = 'label,value\n"';
    const suffix = '",5';
    const csv = prefix + "x".repeat(200_000 - prefix.length - suffix.length) + suffix;
    expect(JobMessage.safeParse(job(csv)).success).toBe(true);
    expect(processCsvStatsJob(job(csv))).toEqual({ count: 1, sum: 5, min: 5, max: 5, avg: 5 });
  });

  it("preserves a small value when large values cancel", () => {
    expect(processCsvStatsJob(job("value\n1e16\n1\n-1e16"))).toEqual({
      count: 3,
      sum: 1,
      min: -1e16,
      max: 1e16,
      avg: 1 / 3,
    });
  });

  it("preserves integer digits beyond the safe integer range before cancellation", () => {
    expect(processCsvStatsJob(job("value\n9007199254740993\n-9007199254740992"))).toEqual({
      count: 2,
      sum: 1,
      min: -9007199254740992,
      max: 9007199254740992,
      avg: 0.5,
    });
  });

  it.each(["0.1\n0.2\n-0.3", "1e-1\n20e-2\n-3e-1"])(
    "cancels decimal fractions exactly for %j",
    (values) => {
      expect(processCsvStatsJob(job(`value\n${values}`))).toEqual({
        count: 3,
        sum: 0,
        min: -0.3,
        max: 0.2,
        avg: 0,
      });
    },
  );

  it("handles huge exponents without expanding them into decimal digits", () => {
    const exponent = "9".repeat(20_000);
    expect(() => processCsvStatsJob(job(`value\n1e${exponent}`))).toThrow(
      'CSV row 2: "value" must be a finite number',
    );
    expect(() => processCsvStatsJob(job(`value\n1e-${exponent}`))).toThrow(
      'CSV row 2: "value" exponent is below the supported range',
    );
    expect(processCsvStatsJob(job(`value\n0e${exponent}\n0e-${exponent}`))).toEqual({
      count: 2,
      sum: 0,
      min: 0,
      max: 0,
      avg: 0,
    });
  });

  it.each([
    ["1e-1076", 1.0000000000000002],
    ["-1e-1076", 1],
  ])("rounds the sum and average on the correct side of a midpoint for %s", (tiny, rounded) => {
    const sumMidpointPart = "0.00000000000000011102230246251565404236316680908203125";
    const averageMidpointPart = "0.00000000000000033306690738754696212708950042724609375";
    expect(processCsvStatsJob(job(`value\n1\n${sumMidpointPart}\n${tiny}`))).toMatchObject({
      count: 3,
      sum: rounded,
    });
    expect(processCsvStatsJob(job(`value\n3\n${averageMidpointPart}\n${tiny}`))).toMatchObject({
      count: 3,
      avg: rounded,
    });
  });

  it("rounds to even when tiny terms on opposite sides cancel exactly", () => {
    const midpointPart = "0.00000000000000011102230246251565404236316680908203125";
    expect(processCsvStatsJob(job(`value\n1\n1e-1076\n${midpointPart}\n-10e-1077`))).toMatchObject({
      count: 4,
      sum: 1,
      avg: 0.25,
    });
  });

  it.each(["", " "])("validates small values independently of trailing whitespace %j", (suffix) => {
    const zeroStats = {
      count: 1,
      sum: 0,
      min: 0,
      max: 0,
      avg: 0,
    };
    expect(processCsvStatsJob(job(`value\n1e-1089${suffix}`))).toEqual(zeroStats);
    expect(processCsvStatsJob(job(`value\n1e-201075${suffix}`))).toEqual(zeroStats);
    const midpointPart = "0.00000000000000011102230246251565404236316680908203125";
    expect(processCsvStatsJob(job(`value\n1\n${midpointPart}\n1e-201075${suffix}`)).sum).toBe(
      1.0000000000000002,
    );
    expect(() => processCsvStatsJob(job(`value\n1e-201076${suffix}`))).toThrow(
      'CSV row 2: "value" exponent is below the supported range',
    );
  });

  it.each(["1e308\n1e308\n-1e308", "1e308\n-1e308\n1e308"])(
    "returns finite statistics regardless of row order for %j",
    (values) => {
      expect(processCsvStatsJob(job(`value\n${values}`))).toEqual({
        count: 3,
        sum: 1e308,
        min: -1e308,
        max: 1e308,
        avg: 1e308 / 3,
      });
    },
  );

  it("retains a subnormal value when all larger values cancel", () => {
    expect(processCsvStatsJob(job("value\n1\n5e-324\n-1"))).toEqual({
      count: 3,
      sum: Number.MIN_VALUE,
      min: -1,
      max: 1,
      avg: 0,
    });
  });

  it.each([
    ["", "CSV input is empty"],
    [" \r\n\t", "CSV input is empty"],
    ["label,amount\nx,1", 'CSV header is missing the "value" column'],
    ["label, VaLuEs \nx,1", 'CSV header is missing the "value" column'],
    ["value,value\n1,2", 'CSV header has multiple "value" columns'],
    ["value,VALUE\n1,2", 'CSV header has multiple "value" columns'],
    [" Value , vAlUe \n1,2", 'CSV header has multiple "value" columns'],
    ["value\n", "CSV has no data rows"],
    ["label,value\nx", "CSV row 2: expected 2 columns, got 1"],
    ["value\n1,2", "CSV row 2: expected 1 columns, got 2"],
    ['label,value\n"unclosed,1', "CSV row 2: malformed field"],
    ['label,value\nx"y,1', "CSV row 2: malformed field"],
    ['label,value\n"x"y,1', "CSV row 2: malformed field"],
    ["value\n1\n\n2", 'CSV row 3: "value" must be a finite number'],
    ["label,value\nx,", 'CSV row 2: "value" must be a finite number'],
    ["value\nabc", 'CSV row 2: "value" must be a finite number'],
    ["value\n0x10", 'CSV row 2: "value" must be a finite number'],
    ["value\nNaN", 'CSV row 2: "value" must be a finite number'],
    ["value\nInfinity", 'CSV row 2: "value" must be a finite number'],
    ["value\n1e309", 'CSV row 2: "value" must be a finite number'],
    ["value\n1e308\n1e308", "CSV sum exceeds the finite numeric range"],
    ["value\n-1e308\n-1e308", "CSV sum exceeds the finite numeric range"],
  ])("rejects CSV %j with a readable error", (csv, error) => {
    expect(() => processCsvStatsJob(job(csv))).toThrow(error);
  });
});
