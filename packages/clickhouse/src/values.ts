import type { ColumnType, Row, TableSchema } from "@datatap/core";
import { formatUtcTimestampMicros, parseIsoTimestampMicros } from "@datatap/core/internal";

export type EncodedRow = Readonly<Record<string, string | number | boolean | null>>;

const toUtc = (value: string) => {
  const micros = parseIsoTimestampMicros(value);

  return micros === undefined ? value : formatUtcTimestampMicros(micros);
};

export const encodeValue = (type: ColumnType, value: Row[string] | undefined) => {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (type === "double") {
    return String(value);
  }

  return type === "timestamp" && typeof value === "string" ? toUtc(value) : value;
};

export const encodeRows = (
  table: TableSchema,
  rows: ReadonlyArray<Row>,
): ReadonlyArray<EncodedRow> =>
  rows.map((row) =>
    Object.fromEntries(table.columns.map(({ name, type }) => [name, encodeValue(type, row[name])])),
  );
