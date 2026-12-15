import { Predicate } from "effect";

import type { Resource } from "../resource.ts";
import { parseIsoTimestampMicros } from "../schema/timestamp.ts";
import type { DataRecord, StoredCursor } from "../schema/types.ts";
import type { CursorValue } from "../writes.ts";
import { canonicalJson, fingerprint } from "./fingerprint.ts";

type Admission =
  | { readonly kind: "keep" }
  | { readonly kind: "skip" }
  | { readonly kind: "invalid"; readonly message: string };

interface CursorMark {
  readonly from: CursorValue | undefined;
  readonly to: CursorValue;
}

const marks = new WeakMap<DataRecord, CursorMark>();

export const cursorMark = (from: CursorValue | undefined, to: CursorValue) => {
  const mark = Object.freeze({});

  marks.set(mark, { from, to });

  return mark;
};

export const cursorMarkOf = (item: DataRecord) => marks.get(item);

export interface CursorTracker {
  readonly lastValue: CursorValue | undefined;
  readonly admit: (record: DataRecord) => Admission;
  readonly reach: (value: CursorValue) => void;
  readonly state: () => StoredCursor | undefined;
}

type StringCursor =
  | { readonly kind: "text"; readonly rank: 0; readonly text: string }
  | { readonly kind: "decimal"; readonly rank: 1; readonly match: RegExpExecArray }
  | { readonly kind: "timestamp"; readonly rank: 2; readonly micros: bigint };

type ParsedCursor =
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "string"; readonly value: string; readonly parsed: StringCursor };

interface Boundary {
  readonly value: CursorValue;
  readonly parsed: ParsedCursor;
  readonly keys: Set<string>;
}

const KEEP: Admission = { kind: "keep" };
const SKIP: Admission = { kind: "skip" };

const compilePath = (path: string) => {
  if (!path.includes(".")) {
    return (record: DataRecord) => (Predicate.isObject(record) ? record[path] : undefined);
  }

  const segments = path.split(".");

  return (record: DataRecord) => {
    let current: unknown = record;

    for (const segment of segments) {
      if (!Predicate.isObject(current)) {
        return undefined;
      }

      current = current[segment];
    }

    return current;
  };
};

const toCursorValue = (value: unknown): CursorValue | undefined => {
  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (Predicate.isDate(value) && !Number.isNaN(value.getTime())) {
    return value.toISOString();
  }

  return undefined;
};

type Order = -1 | 0 | 1;

const orderOf = <T extends string | number | bigint>(left: T, right: T): Order => {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
};

const CANONICAL_DECIMAL = /^(-?(?:0|[1-9]\d*))(?:\.(\d+))?$/;

const compareDecimals = (left: RegExpExecArray, right: RegExpExecArray): Order => {
  const [, leftInteger = "", leftFraction = ""] = left;
  const [, rightInteger = "", rightFraction = ""] = right;
  const scale = Math.max(leftFraction.length, rightFraction.length);
  const scaled = (integer: string, fraction: string) =>
    BigInt(integer + fraction.padEnd(scale, "0"));

  return orderOf(scaled(leftInteger, leftFraction), scaled(rightInteger, rightFraction));
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const ZONELESS_ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/i;

const instantMicrosReadingUtc = (value: string) => {
  if (ISO_DATE.test(value)) {
    return parseIsoTimestampMicros(`${value}T00:00:00Z`);
  }

  return parseIsoTimestampMicros(ZONELESS_ISO_DATE_TIME.test(value) ? `${value}Z` : value);
};

const classify = (value: string): StringCursor => {
  const micros = instantMicrosReadingUtc(value);

  if (micros !== undefined) {
    return { kind: "timestamp", rank: 2, micros };
  }

  const match = CANONICAL_DECIMAL.exec(value);

  return match === null
    ? { kind: "text", rank: 0, text: value }
    : { kind: "decimal", rank: 1, match };
};

const parseCursor = (value: CursorValue): ParsedCursor =>
  typeof value === "number"
    ? { kind: "number", value }
    : { kind: "string", value, parsed: classify(value) };

const compareClassifiedStrings = (left: StringCursor, right: StringCursor): Order => {
  if (left.kind === "decimal" && right.kind === "decimal") {
    return compareDecimals(left.match, right.match);
  }

  if (left.kind === "timestamp" && right.kind === "timestamp") {
    return orderOf(left.micros, right.micros);
  }

  if (left.kind === "text" && right.kind === "text") {
    return orderOf(left.text, right.text);
  }

  return orderOf(left.rank, right.rank);
};

const compareParsed = (left: ParsedCursor, right: ParsedCursor): Order | undefined => {
  if (left.kind === "number" && right.kind === "number") {
    return orderOf(left.value, right.value);
  }

  if (left.kind === "string" && right.kind === "string") {
    return compareClassifiedStrings(left.parsed, right.parsed);
  }

  return undefined;
};

export const compare = (left: CursorValue, right: CursorValue): Order | undefined => {
  if (typeof left === "number" && typeof right === "number") {
    return orderOf(left, right);
  }

  if (typeof left === "string" && typeof right === "string") {
    return compareClassifiedStrings(classify(left), classify(right));
  }

  return undefined;
};

const boundaryOf = (
  cursor: NonNullable<Resource["cursor"]>,
  stored: StoredCursor | undefined,
): Boundary | undefined =>
  stored?.field === cursor.field
    ? { value: stored.value, parsed: parseCursor(stored.value), keys: new Set(stored.boundary) }
    : undefined;

const startingBoundary = (
  cursor: NonNullable<Resource["cursor"]>,
  stored: StoredCursor | undefined,
  resumed?: { readonly startedFrom?: CursorValue | undefined },
): Boundary | undefined => {
  const saved = boundaryOf(cursor, stored);

  if (saved !== undefined) {
    return saved;
  }

  const value = resumed === undefined ? cursor.start : resumed.startedFrom;

  return value === undefined ? undefined : { value, parsed: parseCursor(value), keys: new Set() };
};

export const makeCursorTracker = (
  resource: Resource,
  stored: StoredCursor | undefined,
  resumed?: {
    readonly startedFrom?: CursorValue | undefined;
    readonly high?: StoredCursor | undefined;
  },
): CursorTracker | undefined => {
  const { cursor } = resource;

  if (cursor === undefined) {
    return undefined;
  }

  const readCursor = compilePath(cursor.field);
  const keyReaders = resource.primaryKey.map(compilePath);
  const start = startingBoundary(cursor, stored, resumed);
  let high =
    boundaryOf(cursor, resumed?.high) ??
    (start === undefined
      ? undefined
      : { value: start.value, parsed: start.parsed, keys: new Set(start.keys) });

  const keyOf = (record: DataRecord) =>
    keyReaders.length > 0
      ? canonicalJson(keyReaders.map((read) => read(record)))
      : fingerprint(record);

  const mismatch = (value: CursorValue, other: CursorValue): Admission => ({
    kind: "invalid",
    message: `Cursor field "${cursor.field}" mixes ${typeof value} and ${typeof other} values.`,
  });

  const admit = (record: DataRecord): Admission => {
    const value = toCursorValue(readCursor(record));

    if (value === undefined) {
      return {
        kind: "invalid",
        message: `A record has no usable value in cursor field "${cursor.field}". It must be a string, a finite number or a valid Date.`,
      };
    }

    const parsed = parseCursor(value);
    let key: string | undefined;

    if (start !== undefined) {
      const order = compareParsed(parsed, start.parsed);

      if (order !== undefined && order < 0) {
        return SKIP;
      }

      if (order === 0) {
        key = keyOf(record);

        if (start.keys.has(key)) {
          return SKIP;
        }
      }
    }

    if (high === undefined) {
      high = { value, parsed, keys: new Set([key ?? keyOf(record)]) };

      return KEEP;
    }

    const order = compareParsed(parsed, high.parsed);

    if (order === undefined) {
      return mismatch(value, high.value);
    }

    if (order > 0) {
      high = { value, parsed, keys: new Set([key ?? keyOf(record)]) };
    } else if (order === 0) {
      high.keys.add(key ?? keyOf(record));
    }

    return KEEP;
  };

  const reach = (value: CursorValue) => {
    const parsed = parseCursor(value);

    if (high === undefined || compareParsed(parsed, high.parsed) === 1) {
      high = { value, parsed, keys: new Set() };
    }
  };

  return {
    lastValue: start?.value,
    admit,
    reach,
    state: () =>
      high === undefined
        ? undefined
        : { field: cursor.field, value: high.value, boundary: [...high.keys] },
  };
};
