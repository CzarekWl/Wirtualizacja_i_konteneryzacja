import type { JobMessage } from "@jobs/shared";

export interface CsvStatsResult {
  count: number;
  sum: number;
  min: number;
  max: number;
  avg: number;
}

const DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

// Every finite binary64 value is an integer multiple of 2^-1074.
function toSumUnits(value: number, bits: DataView): bigint {
  bits.setFloat64(0, value);
  const encoded = bits.getBigUint64(0);
  const exponent = (encoded >> 52n) & 0x7ffn;
  const fraction = encoded & ((1n << 52n) - 1n);
  const units = exponent === 0n ? fraction : ((1n << 52n) | fraction) << (exponent - 1n);
  return value < 0 ? -units : units;
}

const SUM_UNITS_TO_DECIMAL = 10n * 5n ** 1074n;

function fromSumUnits(units: bigint, divisor: bigint): number {
  const magnitude = units < 0n ? -units : units;
  const scaled = magnitude * SUM_UNITS_TO_DECIMAL;
  // All binary64 rounding midpoints lie on the 10^-1075 grid. An extra
  // nonzero digit keeps a fractional remainder on its side of a midpoint.
  const remainderDigit = scaled % divisor === 0n ? 0 : 1;
  return Number(`${units < 0n ? "-" : ""}${scaled / divisor}${remainderDigit}e-1076`);
}

function* readCsvRows(csv: string): Generator<string[]> {
  // Match a quoted or unquoted field starting exactly at the current position.
  const field = /"((?:[^"]|"")*)"|([^",\r\n]*)/y;
  let position = csv.startsWith("\uFEFF") ? 1 : 0;
  let rowNumber = 1;
  let row: string[] = [];

  while (position <= csv.length) {
    field.lastIndex = position;
    const match = field.exec(csv);
    if (!match) {
      throw new Error(`CSV row ${rowNumber}: malformed field`);
    }

    row.push(match[1]?.replaceAll('""', '"') ?? match[2] ?? "");
    position = field.lastIndex;
    const separator = csv[position];
    if (separator === ",") {
      position += 1;
      continue;
    }
    if (separator !== undefined && separator !== "\n" && separator !== "\r") {
      throw new Error(`CSV row ${rowNumber}: malformed field or missing separator`);
    }

    yield row;
    position += csv.startsWith("\r\n", position) ? 2 : 1;
    if (position >= csv.length) {
      return;
    }
    rowNumber += 1;
    row = [];
  }
}

export function processCsvStatsJob(
  job: Extract<JobMessage, { type: "csv_stats" }>,
): CsvStatsResult {
  const { csv } = job.payload;
  if (csv.trim() === "") {
    throw new Error("CSV input is empty");
  }

  let rowNumber = 0;
  let columnCount = 0;
  let valueIndex = -1;
  let count = 0;
  let sumUnits = 0n;
  const bits = new DataView(new ArrayBuffer(8));
  let min = Infinity;
  let max = -Infinity;

  for (const row of readCsvRows(csv)) {
    rowNumber += 1;
    if (rowNumber === 1) {
      const header = row.map((column) => column.trim());
      columnCount = header.length;
      valueIndex = header.indexOf("value");
      if (valueIndex === -1) {
        throw new Error('CSV header is missing the "value" column');
      }
      if (valueIndex !== header.lastIndexOf("value")) {
        throw new Error('CSV header has multiple "value" columns');
      }
      continue;
    }

    if (row.length !== columnCount) {
      throw new Error(`CSV row ${rowNumber}: expected ${columnCount} columns, got ${row.length}`);
    }
    const raw = row[valueIndex]?.trim() ?? "";
    const value = Number(raw);
    if (!DECIMAL_NUMBER.test(raw) || !Number.isFinite(value)) {
      throw new Error(`CSV row ${rowNumber}: "value" must be a finite number`);
    }

    sumUnits += toSumUnits(value, bits);
    count += 1;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }

  if (count === 0) {
    throw new Error("CSV has no data rows");
  }
  const sum = fromSumUnits(sumUnits, 1n);
  if (!Number.isFinite(sum)) {
    throw new Error("CSV sum exceeds the finite numeric range");
  }
  return { count, sum, min, max, avg: fromSumUnits(sumUnits, BigInt(count)) };
}
