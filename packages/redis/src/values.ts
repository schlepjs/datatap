import type { ColumnType, Row, TableSchema } from "@datatap/core";
import { toUtcTimestamp } from "@datatap/core/internal";
import { Schema } from "effect";

const CachedRowJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

export type CachedRow = typeof CachedRowJson.Type;

export const decodeRow = Schema.decodeUnknownSync(CachedRowJson);

export const decodeRowEffect = Schema.decodeUnknownEffect(CachedRowJson);

export const inUtc = (type: ColumnType, value: Row[string] | undefined) =>
  type === "timestamp" && typeof value === "string" ? toUtcTimestamp(value) : value;

const encodeValue = (type: ColumnType, value: Row[string] | undefined) => {
  if (typeof value === "bigint") {
    const digits = value.toString();

    return Number.isSafeInteger(Number(value)) ? digits : JSON.stringify(digits);
  }

  if (type === "json" && typeof value === "string") {
    return value;
  }

  return JSON.stringify(inUtc(type, value) ?? null);
};

export const encodeRow = (table: TableSchema, row: Row) =>
  `{${table.columns.map(({ name, type }) => `${JSON.stringify(name)}:${encodeValue(type, row[name])}`).join(",")}}`;
