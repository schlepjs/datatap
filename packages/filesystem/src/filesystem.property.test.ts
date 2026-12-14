import type { Row } from "@datatap/core";
import { parseIsoTimestampMicros } from "@datatap/core/internal";
import { describeDestinationContract } from "@datatap/testing";
import { Predicate, Schema } from "effect";
import { parquetMetadataAsync, parquetReadObjects } from "hyparquet";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { filesystem } from "./filesystem.ts";
import { manifestOf } from "./filesystem.test-utils.ts";
import { localDirectory } from "./local-directory.ts";
import type { Storage } from "./storage.ts";

const CellValue = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.BigInt,
  Schema.Boolean,
  Schema.Null,
]);

const RawRow = Schema.Record(Schema.String, CellValue);

const StoredTableState = Schema.fromJsonString(
  Schema.Struct({
    schema: Schema.optional(
      Schema.Struct({
        columns: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            type: Schema.String,
          }),
        ),
      }),
    ),
  }),
);

const INTEGER_TEXT = /^-?\d+$/;

const toArrayBuffer = (bytes: Uint8Array) => {
  const buffer = new ArrayBuffer(bytes.length);
  new Uint8Array(buffer).set(bytes);

  return buffer;
};

const parseJsonLineExact = (line: string): Row => {
  const parsed: unknown = JSON.parse(line, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && context?.source !== undefined && INTEGER_TEXT.test(context.source)
      ? BigInt(context.source)
      : value,
  );

  return Schema.decodeUnknownSync(RawRow)(parsed);
};

const readJsonlRows = async (storage: Storage, table: string): Promise<ReadonlyArray<Row>> => {
  const manifest = await manifestOf(storage, table);

  if (manifest === undefined) {
    return [];
  }

  const decoder = new TextDecoder();
  const rows: Array<Row> = [];

  for (const key of manifest.files) {
    const file = await storage.read(key);

    if (file === undefined) {
      throw new Error(`${key} does not exist.`);
    }

    const lines = decoder
      .decode(file.body)
      .split("\n")
      .filter((line) => line !== "");

    for (const line of lines) {
      rows.push(parseJsonLineExact(line));
    }
  }

  return rows;
};

const readParquetRows = async (storage: Storage, table: string): Promise<ReadonlyArray<Row>> => {
  const manifest = await manifestOf(storage, table);

  if (manifest === undefined) {
    return [];
  }

  const rows: Array<Row> = [];

  for (const key of manifest.files) {
    const file = await storage.read(key);

    if (file === undefined) {
      throw new Error(`${key} does not exist.`);
    }

    const objects = await parquetReadObjects({ file: toArrayBuffer(file.body), utf8: true });

    for (const object of objects) {
      rows.push(
        Schema.decodeSync(RawRow)(
          Object.fromEntries(
            Object.entries(object).map(([name, value]) => [
              name,
              Predicate.isDate(value) ? value.toISOString() : value,
            ]),
          ),
        ),
      );
    }
  }

  return rows;
};

const sortById = (rows: ReadonlyArray<Row>) =>
  rows.toSorted((left, right) => {
    const leftId = left["id"];
    const rightId = right["id"];

    if (typeof leftId === "bigint" && typeof rightId === "bigint") {
      return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    }

    return 0;
  });

const readJsonlTimestampColumn = async (storage: Storage, table: string, column: string) => {
  const manifest = await manifestOf(storage, table);
  const columns =
    manifest === undefined
      ? []
      : (Schema.decodeSync(StoredTableState)(manifest.state).schema?.columns ?? []);
  const isTimestamp = columns.find(({ name }) => name === column)?.type === "timestamp";
  const rows = sortById(await readJsonlRows(storage, table));
  const values = rows.map((row) => {
    const value = row[column];

    if (value === null || value === undefined) {
      return null;
    }

    const text = String(value);

    if (!isTimestamp) {
      return text;
    }

    const micros = parseIsoTimestampMicros(text);

    return micros === undefined ? text : String(micros);
  });

  return { isTimestamp, values };
};

const readParquetTimestampColumn = async (storage: Storage, table: string, column: string) => {
  const manifest = await manifestOf(storage, table);
  const files = manifest?.files ?? [];
  let isTimestamp = false;
  const rows: Array<Row> = [];

  for (const key of files) {
    const file = await storage.read(key);

    if (file === undefined) {
      throw new Error(`${key} does not exist.`);
    }

    const buffer = toArrayBuffer(file.body);
    const metadata = await parquetMetadataAsync(buffer);
    const schemaElement = metadata.schema.find(({ name }) => name === column);

    if (schemaElement?.logical_type?.type === "TIMESTAMP") {
      isTimestamp =
        schemaElement.logical_type.isAdjustedToUTC && schemaElement.logical_type.unit === "MICROS";
    }

    const objects = await parquetReadObjects({
      file: buffer,
      utf8: true,
      parsers: {
        timestampFromMicroseconds: String,
      },
    });

    for (const object of objects) {
      rows.push(Schema.decodeSync(RawRow)(object));
    }
  }

  const values = sortById(rows).map((row) => {
    const value = row[column];

    return value === null || value === undefined ? null : String(value);
  });

  return { isTimestamp, values };
};

describeDestinationContract({
  name: "filesystem (jsonl)",
  supportsMerge: true,
  supportsDelete: true,
  runs: { differential: 13, text: 20, int64: 7, timestamp: 27 },
  create: async () => {
    const directory = mkdtempSync(join(tmpdir(), "datatap-fs-jsonl-contract-"));
    const storage = localDirectory(directory);

    return {
      destination: filesystem({ storage, format: "jsonl" }),
      readRows: (table) => readJsonlRows(storage, table),
      readTimestampColumn: (table, column) => readJsonlTimestampColumn(storage, table, column),
      close: async () => {
        rmSync(directory, { recursive: true, force: true });
      },
    };
  },
});

describeDestinationContract({
  name: "filesystem (parquet)",
  supportsMerge: true,
  supportsDelete: true,
  runs: { differential: 25, text: 40, int64: 16, timestamp: 35 },
  create: async () => {
    const directory = mkdtempSync(join(tmpdir(), "datatap-fs-parquet-contract-"));
    const storage = localDirectory(directory);

    return {
      destination: filesystem({ storage, format: "parquet" }),
      readRows: (table) => readParquetRows(storage, table),
      readTimestampColumn: (table, column) => readParquetTimestampColumn(storage, table, column),
      close: async () => {
        rmSync(directory, { recursive: true, force: true });
      },
    };
  },
});
