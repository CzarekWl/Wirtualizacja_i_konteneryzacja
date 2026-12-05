import { MAX_CSV_LENGTH, type JobMessage } from "@jobs/shared";

export interface CsvStatsResult {
  count: number;
  sum: number;
  min: number;
  max: number;
  avg: number;
}

const DECIMAL_NUMBER = /^([+-]?)(\d+(?:\.\d*)?|\.\d+)(?:[eE]([+-]?\d+))?$/;
// Binary64 rounds to infinity at this magnitude, halfway above MAX_VALUE.
const OVERFLOW_DIGITS = (((1n << 54n) - 1n) << 970n).toString();
const ROUNDING_SCALE = 1075;
// Preserve the full range previously available to a maximum-length CSV
// while bounding exponent expansion independently of each file's formatting.
const MINIMUM_ORDER = -ROUNDING_SCALE - MAX_CSV_LENGTH;

interface Decimal {
  negative: boolean;
  digits: string;
  exponent: number;
  order: number;
}

function readDecimal(raw: string, rowNumber: number): Decimal {
  const match = DECIMAL_NUMBER.exec(raw);
  const mantissa = match?.[2];
  const invalidMessage = `CSV row ${rowNumber}: "value" must be a finite number`;
  if (mantissa === undefined) {
    throw new Error(invalidMessage);
  }
  const negative = match?.[1] === "-";
  const point = mantissa.indexOf(".");
  const fractionLength = point === -1 ? 0 : mantissa.length - point - 1;
  const significant = mantissa.replace(".", "").replace(/^0+/, "");
  if (significant === "") {
    return { negative, digits: "0", exponent: 0, order: -Infinity };
  }

  const digits = significant.replace(/(?<=[1-9])0+$/, "");
  const exponent = Number(match?.[3] ?? "0") - fractionLength + significant.length - digits.length;
  const order = exponent + digits.length - 1;
  if (order > 308 || (order === 308 && digits >= OVERFLOW_DIGITS)) {
    throw new Error(invalidMessage);
  }
  if (!Number.isSafeInteger(exponent) || order < MINIMUM_ORDER) {
    throw new Error(`CSV row ${rowNumber}: "value" exponent is below the supported range`);
  }
  return { negative, digits, exponent, order };
}

function compareDecimals(left: Decimal, right: Decimal): number {
  if (left.negative !== right.negative) {
    return left.negative ? -1 : 1;
  }
  const magnitude =
    left.order === right.order
      ? Number(left.digits > right.digits) - Number(left.digits < right.digits)
      : left.order < right.order
        ? -1
        : 1;
  return left.negative ? -magnitude : magnitude;
}

function roundDecimal(coefficient: bigint, exponent: number, divisor: bigint): number {
  if (coefficient === 0n) {
    return 0;
  }
  const magnitude = coefficient < 0n ? -coefficient : coefficient;
  const shift = exponent + ROUNDING_SCALE;
  const scaled = shift > 0 ? magnitude * 10n ** BigInt(shift) : magnitude;
  const denominator = shift < 0 ? divisor * 10n ** BigInt(-shift) : divisor;
  // Keep the side of any binary64 rounding midpoint, even when division
  // leaves a remainder beyond the decimal grid containing all midpoints.
  const remainderDigit = scaled % denominator === 0n ? 0 : 1;
  return Number(
    `${coefficient < 0n ? "-" : ""}${scaled / denominator}${remainderDigit}e-${ROUNDING_SCALE + 1}`,
  );
}

function mergeSubtotals(sorted: [number, bigint][], start: number, end: number): [number, bigint] {
  if (end - start <= 1) {
    return sorted[start] ?? [0, 0n];
  }
  // Merge nearby scales first to avoid shifting a large running total once
  // per distinct exponent.
  const middle = Math.floor((start + end) / 2);
  const [upperScale, upper] = mergeSubtotals(sorted, start, middle);
  const [lowerScale, lower] = mergeSubtotals(sorted, middle, end);
  if (upper === 0n) {
    return [lowerScale, lower];
  }
  if (lower === 0n) {
    return [upperScale, upper];
  }
  return [lowerScale, upper * 10n ** BigInt(upperScale - lowerScale) + lower];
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
  const subtotals = new Map<number, bigint>();
  let min: Decimal | undefined;
  let max: Decimal | undefined;

  for (const row of readCsvRows(csv)) {
    rowNumber += 1;
    if (rowNumber === 1) {
      const header = row.map((column) => column.trim().toLowerCase());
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
    const value = readDecimal(row[valueIndex]?.trim() ?? "", rowNumber);
    if (value.digits !== "0") {
      const coefficient = BigInt(value.digits) * (value.negative ? -1n : 1n);
      subtotals.set(value.exponent, (subtotals.get(value.exponent) ?? 0n) + coefficient);
    }
    count += 1;
    if (!min || compareDecimals(value, min) < 0) {
      min = value;
    }
    if (!max || compareDecimals(value, max) > 0) {
      max = value;
    }
  }

  if (!min || !max) {
    throw new Error("CSV has no data rows");
  }
  const sorted = [...subtotals].sort(([a], [b]) => b - a);
  const [exponent, coefficient] = mergeSubtotals(sorted, 0, sorted.length);
  const sum = roundDecimal(coefficient, exponent, 1n);
  if (!Number.isFinite(sum)) {
    throw new Error("CSV sum exceeds the finite numeric range");
  }
  return {
    count,
    sum,
    min: Number(`${min.negative ? "-" : ""}${min.digits}e${min.exponent}`),
    max: Number(`${max.negative ? "-" : ""}${max.digits}e${max.exponent}`),
    avg: roundDecimal(coefficient, exponent, BigInt(count)),
  };
}
