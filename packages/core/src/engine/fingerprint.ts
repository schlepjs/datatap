import { Predicate } from "effect";

import type { Row } from "../destination.ts";
import { toUtcTimestamp } from "../schema/timestamp.ts";
import type { ColumnType, TableSchema } from "../schema/types.ts";

const FNV_OFFSET = 0xcb_f2_9c_e4_84_22_23_25n;
const FNV_PRIME = 0x1_00_00_00_01_b3n;
const UINT64_MASK = 0xff_ff_ff_ff_ff_ff_ff_ffn;

const byCodePoint = (left: string, right: string) => (left < right ? -1 : 1);

export const canonicalJson = (value: unknown): string => {
  if (Predicate.isDate(value)) {
    return JSON.stringify(value.toISOString());
  }

  if (Predicate.isBigInt(value)) {
    return `${value.toString()}n`;
  }

  if (Predicate.isMap(value)) {
    return canonicalJson(Object.fromEntries(value));
  }

  if (Array.isArray(value)) {
    return `[${value.map((item: unknown) => canonicalJson(item)).join(",")}]`;
  }

  if (Predicate.isObject(value)) {
    const entries = Object.entries(value)
      .filter(([, nested]) => nested !== undefined)
      .toSorted(([left], [right]) => byCodePoint(left, right))
      .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`);

    return `{${entries.join(",")}}`;
  }

  if (value === undefined || Predicate.isFunction(value) || Predicate.isSymbol(value)) {
    return "null";
  }

  return JSON.stringify(value);
};

export const fingerprint = (value: unknown) => {
  let hash = FNV_OFFSET;

  for (const character of canonicalJson(value)) {
    hash ^= BigInt(character.codePointAt(0) ?? 0);
    hash = (hash * FNV_PRIME) & UINT64_MASK;
  }

  return hash.toString(16).padStart(16, "0");
};

const keyValue = (type: ColumnType, value: Row[string] | undefined) =>
  type === "timestamp" && typeof value === "string" ? toUtcTimestamp(value) : value;

export const keyColumnsOf = (table: TableSchema) =>
  table.columns.filter((column) => column.primaryKey);

export const primaryKeyWith = (
  keyColumns: ReadonlyArray<TableSchema["columns"][number]>,
  row: Row,
) => canonicalJson(keyColumns.map(({ name, type }) => keyValue(type, row[name])));

export const primaryKeyOf = (table: TableSchema, row: Row) =>
  primaryKeyWith(keyColumnsOf(table), row);
