import type { ColumnSchema, ColumnType, Row, TableSchema } from "@datatap/core";
import {
  attempt,
  attemptPromise,
  formatUtcTimestampMicros,
  parseIsoTimestampMicros,
} from "@datatap/core/internal";
import type { DriverError } from "@datatap/core/internal";
import { Effect, Predicate, Schema } from "effect";
import { ByteWriter, ParquetWriter, schemaFromColumnData } from "hyparquet-writer";
import type { BasicType, SchemaElement } from "hyparquet-writer";

import { UnwritableValue } from "./errors.ts";

export type FileFormat = "jsonl" | "parquet";

export interface FileEncoder {
  readonly columns: number;
  readonly encode: (
    table: TableSchema,
    rows: ReadonlyArray<Row>,
  ) => Effect.Effect<Uint8Array, DriverError>;
  readonly finish: Effect.Effect<Uint8Array, DriverError>;
}

type Value = Row[string] | undefined;

const text = new TextEncoder();

const jsonValue = (table: TableSchema, column: ColumnSchema, value: Value) => {
  if (value === undefined) {
    return "null";
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (column.type === "timestamp") {
    const micros = parquetValue(table, column, value);

    return typeof micros === "bigint" ? `"${formatUtcTimestampMicros(micros)}"` : "null";
  }

  return column.type === "json" && typeof value === "string" ? value : JSON.stringify(value);
};

const jsonLines = (table: TableSchema): FileEncoder => ({
  columns: table.columns.length,
  encode: (current, rows) =>
    attempt(() => {
      const columns = current.columns;
      const keys = columns.map((column) => JSON.stringify(column.name));
      const lines = rows.map(
        (row) =>
          `{${columns.map((column, colIndex) => `${keys[colIndex]}:${jsonValue(current, column, row[column.name])}`).join(",")}}\n`,
      );

      return text.encode(lines.join(""));
    }),
  finish: Effect.succeed(new Uint8Array()),
});

const BASIC_TYPES: Readonly<Record<Exclude<ColumnType, "timestamp">, BasicType>> = {
  text: "STRING",
  bigint: "INT64",
  double: "DOUBLE",
  bool: "BOOLEAN",
  json: "JSON",
};

const timestampElement = (name: string): SchemaElement => ({
  name,
  type: "INT64",
  repetition_type: "OPTIONAL",
  logical_type: { type: "TIMESTAMP", isAdjustedToUTC: true, unit: "MICROS" },
});

const parquetSchema = (table: TableSchema) =>
  schemaFromColumnData({
    columnData: table.columns.map((column) =>
      column.type === "timestamp"
        ? { name: column.name, data: [] }
        : { name: column.name, data: [], type: BASIC_TYPES[column.type] },
    ),
    schemaOverrides: Object.fromEntries(
      table.columns
        .filter((column) => column.type === "timestamp")
        .map((column) => [column.name, timestampElement(column.name)]),
    ),
  });

const unwritable = (table: TableSchema, column: ColumnSchema, value: Value) =>
  new UnwritableValue({
    table: table.name,
    column: column.name,
    message: `Column ${column.name} of ${table.name} is ${column.type}, but a row holds ${String(value)}.`,
  });

const decodeJsonText = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

const dropPrototypes = (value: unknown) => {
  if (Predicate.isObject(value)) {
    Object.setPrototypeOf(value, null);
  }

  if (Predicate.isObjectOrArray(value)) {
    Object.values(value).forEach(dropPrototypes);
  }
};

const decodeJson = (table: TableSchema, column: ColumnSchema, value: string) => {
  try {
    const json = decodeJsonText(value);
    dropPrototypes(json);

    return json;
  } catch {
    throw unwritable(table, column, value);
  }
};

export const parquetValue = (table: TableSchema, column: ColumnSchema, value: Value) => {
  if (value === undefined || value === null) {
    return null;
  }

  switch (column.type) {
    case "text":
      return String(value);
    case "json":
      return typeof value === "string" ? decodeJson(table, column, value) : value;
    case "bigint":
      if (typeof value === "bigint") {
        return value;
      }
      if (typeof value === "number" && Number.isSafeInteger(value)) {
        return BigInt(value);
      }
      throw unwritable(table, column, value);
    case "double":
      if (typeof value === "number") {
        return value;
      }
      if (typeof value === "bigint") {
        return Number(value);
      }
      throw unwritable(table, column, value);
    case "bool":
      if (typeof value === "boolean") {
        return value;
      }
      throw unwritable(table, column, value);
    case "timestamp": {
      const micros = typeof value === "string" ? parseIsoTimestampMicros(value) : undefined;
      if (micros === undefined) {
        throw unwritable(table, column, value);
      }
      return micros;
    }
  }
};

const takeBytes = (writer: ByteWriter) => {
  const bytes = writer.getBytes().slice();
  writer.index = 0;

  return bytes;
};

const parquet = (table: TableSchema, bloomFilter: boolean): FileEncoder => {
  const writer = new ByteWriter();
  const parquetWriter = new ParquetWriter({
    writer,
    schema: parquetSchema(table),
  });

  return {
    columns: table.columns.length,
    encode: (current, rows) =>
      attempt(() =>
        table.columns.map((column) => ({
          name: column.name,
          data: rows.map((row) => parquetValue(current, column, row[column.name])),
          bloomFilter: bloomFilter && column.primaryKey,
        })),
      ).pipe(
        Effect.flatMap((columnData) =>
          attemptPromise(() =>
            Promise.resolve(parquetWriter.write({ columnData, rowGroupSize: rows.length })),
          ),
        ),
        Effect.map(() => takeBytes(writer)),
      ),
    finish: attemptPromise(() => Promise.resolve(parquetWriter.finish())).pipe(
      Effect.map(() => takeBytes(writer)),
    ),
  };
};

export const createEncoder = (
  format: FileFormat,
  table: TableSchema,
  bloomFilter: boolean,
): FileEncoder => (format === "parquet" ? parquet(table, bloomFilter) : jsonLines(table));
