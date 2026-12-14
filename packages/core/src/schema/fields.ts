import { Predicate } from "effect";

import type { Row } from "../destination.ts";
import { nestedIdentifier, normalizeIdentifier } from "./naming.ts";
import { isIsoTimestamp } from "./timestamp.ts";
import type { ColumnType, DataRecord } from "./types.ts";

export type FieldValue = Row[string];

export type Field =
  | { readonly kind: "value"; readonly type: ColumnType; readonly value: Exclude<FieldValue, null> }
  | { readonly kind: "null" }
  | { readonly kind: "unsupported"; readonly description: string };

const MAX_NESTING_DEPTH = 5;

const FIRST_MILLISECOND_OF_YEAR_1 = new Date(0).setUTCFullYear(1, 0, 1);
const FIRST_MILLISECOND_OF_YEAR_10000 = Date.UTC(10_000, 0, 1);

const NULL_FIELD: Field = { kind: "null" };

const bigintsAsText = (_key: string, nested: unknown) =>
  Predicate.isBigInt(nested) ? nested.toString() : nested;

const stringify = (value: unknown) => {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify(value, bigintsAsText);
  }
};

const toJson = (value: unknown): Field => {
  try {
    return { kind: "value", type: "json", value: stringify(value) };
  } catch {
    return { kind: "unsupported", description: "a value that cannot be serialized to JSON" };
  }
};

export const classifyValue = (value: unknown, skipTimestampCheck = false): Field => {
  if (value === null || value === undefined) {
    return NULL_FIELD;
  }

  if (typeof value === "string") {
    return !skipTimestampCheck && isIsoTimestamp(value)
      ? { kind: "value", type: "timestamp", value }
      : { kind: "value", type: "text", value };
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return NULL_FIELD;
    }

    return { kind: "value", type: Number.isSafeInteger(value) ? "bigint" : "double", value };
  }

  if (typeof value === "boolean") {
    return { kind: "value", type: "bool", value };
  }

  if (typeof value === "bigint") {
    return { kind: "value", type: "bigint", value };
  }

  if (Predicate.isDate(value)) {
    const ms = value.getTime();

    if (Number.isNaN(ms)) {
      return { kind: "unsupported", description: "an invalid Date" };
    }

    return {
      kind: "value",
      type:
        !skipTimestampCheck &&
        ms >= FIRST_MILLISECOND_OF_YEAR_1 &&
        ms < FIRST_MILLISECOND_OF_YEAR_10000
          ? "timestamp"
          : "text",
      value: value.toISOString(),
    };
  }

  if (Array.isArray(value) || Predicate.isObject(value)) {
    return toJson(value);
  }

  return { kind: "unsupported", description: `a value of type ${typeof value}` };
};

export interface FlatField {
  readonly column: string;
  readonly source: string;
  readonly field: Field;
}

const visitObject = (
  current: DataRecord,
  normalize: (identifier: string) => string,
  onField: (column: string, source: string, value: unknown) => boolean,
  prefixColumn: string | undefined,
  prefixSource: string | undefined,
  depth: number,
): boolean => {
  if (!Predicate.isObject(current)) {
    return true;
  }

  for (const key in current) {
    if (Object.hasOwn(current, key)) {
      const value = current[key];
      const column =
        prefixColumn === undefined
          ? normalize(key)
          : nestedIdentifier(prefixColumn, key, normalize);
      const source = prefixSource === undefined ? key : `${prefixSource}.${key}`;

      if (Predicate.isObject(value) && !Predicate.isDate(value) && depth < MAX_NESTING_DEPTH) {
        if (!visitObject(value, normalize, onField, column, source, depth + 1)) {
          return false;
        }
      } else if (!onField(column, source, value)) {
        return false;
      }
    }
  }

  return true;
};

export const visitRecordFields = (
  record: DataRecord,
  normalize: (identifier: string) => string,
  onField: (column: string, source: string, value: unknown) => boolean,
): boolean => visitObject(record, normalize, onField, undefined, undefined, 0);

export const flattenFields = (
  fields: Iterable<readonly [string, unknown]>,
  normalize: (identifier: string) => string = normalizeIdentifier,
): ReadonlyArray<FlatField> => {
  const flat: Array<FlatField> = [];
  const push = (column: string, source: string, value: unknown) => {
    flat.push({ column, source, field: classifyValue(value) });

    return true;
  };

  for (const [key, value] of fields) {
    const column = normalize(key);

    if (Predicate.isObject(value) && !Predicate.isDate(value)) {
      visitObject(value, normalize, push, column, key, 1);
    } else {
      push(column, key, value);
    }
  }

  return flat;
};
