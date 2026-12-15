import type { ColumnSchema, Row, TableSchema } from "@datatap/core";
import { attempt, attemptPromise } from "@datatap/core/internal";
import { Effect, Predicate, Schema } from "effect";
import { parquetMetadataAsync, parquetQuery, parquetReadObjects, rowIndex } from "hyparquet";
import type { AsyncBuffer, ParquetQueryFilter } from "hyparquet";
import { ByteWriter, ParquetWriter } from "hyparquet-writer";

import { parquetValue } from "./encoding.ts";
import { asyncBuffer, exactIntegers } from "./bytes.ts";
import type { ExactJson } from "./bytes.ts";
import type { Storage } from "./storage.ts";

type StoredValue = ExactJson;

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

const parsedValue = (value: unknown): StoredValue =>
  Predicate.isBigInt(value) ? value : decodeJson(value ?? null);

interface Occurrence {
  readonly file: string;
  readonly row: number;
}

export interface StoredFile {
  readonly key: string;
  readonly size: number;
}

const keyPart = (value: StoredValue) =>
  typeof value === "bigint" ? `${value.toString()}n` : JSON.stringify(value);

const parsers = { timestampFromMicroseconds: (micros: bigint) => micros };

const text = new TextEncoder();

const bufferOf = (storage: Storage, file: StoredFile) =>
  asyncBuffer(file.size, (start, end) => storage.readRange(file.key, start, end));

const storedValue = (value: unknown): Row[string] =>
  Predicate.isString(value) ||
  Predicate.isNumber(value) ||
  Predicate.isBigInt(value) ||
  Predicate.isBoolean(value)
    ? value
    : null;

const jsonLines = (body: Uint8Array) =>
  new TextDecoder()
    .decode(body)
    .split("\n")
    .filter((line) => line !== "");

const rewriteJsonLines = (body: Uint8Array, losers: ReadonlySet<number>) => {
  const kept = jsonLines(body).filter((_line, row) => !losers.has(row));

  return kept.length === 0 ? undefined : text.encode(kept.map((line) => `${line}\n`).join(""));
};

export const keyIndex = (table: TableSchema, bloomFilter: boolean) => {
  const columns = table.columns.filter((column) => column.primaryKey);
  const names = new Set(columns.map((column) => column.name));
  const latest = new Map<string, Occurrence | undefined>();
  const seen = columns.map((column) => ({ column, values: new Set<StoredValue>() }));
  const lost = new Map<string, Set<number>>();

  const lostIn = (file: string) => {
    const existing = lost.get(file);

    if (existing !== undefined) {
      return existing;
    }

    const created = new Set<number>();
    lost.set(file, created);

    return created;
  };

  const keyOf = (valueOf: (column: ColumnSchema) => StoredValue) =>
    columns.map((column) => keyPart(valueOf(column))).join(",");

  const parquetLosers = Effect.fnUntraced(function* (file: AsyncBuffer) {
    const metadata = yield* attemptPromise(() => parquetMetadataAsync(file, { parsers }));
    const filter: ParquetQueryFilter = {
      $and: seen.map(({ column, values }) => ({ [column.name]: { $in: [...values] } })),
    };
    const matches = yield* attemptPromise(() =>
      parquetQuery({
        file,
        metadata,
        parsers,
        filter,
        columns: [...names],
        includeRowIndex: true,
        useBloomFilters: true,
      }),
    );

    return yield* attempt(
      () =>
        new Set(
          matches.flatMap((match) => {
            const row = match[rowIndex];

            return row !== undefined &&
              latest.has(keyOf((column) => parsedValue(match[column.name])))
              ? [row]
              : [];
          }),
        ),
    );
  });

  const jsonLinesLosers = (body: Uint8Array) =>
    new Set(
      jsonLines(body).flatMap((line, row) => {
        const parsed: unknown = JSON.parse(line, exactIntegers);
        const stored = keyOf((column) =>
          parquetValue(
            table,
            column,
            storedValue(Predicate.hasProperty(parsed, column.name) ? parsed[column.name] : null),
          ),
        );

        return latest.has(stored) ? [row] : [];
      }),
    );

  const rewriteParquet = Effect.fnUntraced(function* (
    file: AsyncBuffer,
    losers: ReadonlySet<number>,
  ) {
    const metadata = yield* attemptPromise(() => parquetMetadataAsync(file, { parsers }));
    const rows = yield* attemptPromise(() => parquetReadObjects({ file, metadata, parsers }));
    const kept = rows.filter((_row, position) => !losers.has(position));

    if (kept.length === 0) {
      return undefined;
    }

    const writer = new ByteWriter();
    const parquet = new ParquetWriter({ writer, schema: metadata.schema });
    const columnData = yield* attempt(() =>
      metadata.schema.slice(1).map((element) => ({
        name: element.name,
        data: kept.map((row) => parsedValue(row[element.name])),
        bloomFilter: bloomFilter && names.has(element.name),
      })),
    );

    yield* attemptPromise(() => Promise.resolve(parquet.write({ columnData })));
    yield* attemptPromise(() => Promise.resolve(parquet.finish()));

    return writer.getBytes().slice();
  });

  const record = (
    rows: ReadonlyArray<Row>,
    occurrenceOf: (offset: number) => Occurrence | undefined,
  ) => {
    rows.forEach((row, offset) => {
      const parts = seen.map(({ column, values }) => {
        const part = parquetValue(table, column, row[column.name]);
        values.add(part);

        return part;
      });
      const key = parts.map(keyPart).join(",");
      const previous = latest.get(key);

      if (previous !== undefined) {
        lostIn(previous.file).add(previous.row);
      }

      latest.set(key, occurrenceOf(offset));
    });
  };

  return {
    add: (file: string, firstRow: number, rows: ReadonlyArray<Row>) =>
      record(rows, (offset) => ({ file, row: firstRow + offset })),
    remove: (keys: ReadonlyArray<Row>) => record(keys, () => undefined),
    lostRows: (file: string): ReadonlySet<number> => lost.get(file) ?? new Set(),
    losers: (storage: Storage, file: StoredFile) =>
      file.key.endsWith(".parquet")
        ? parquetLosers(bufferOf(storage, file))
        : attemptPromise(() => storage.readRange(file.key, 0, file.size)).pipe(
            Effect.flatMap((body) => attempt(() => jsonLinesLosers(body))),
          ),
    rewrite: (storage: Storage, file: StoredFile, losers: ReadonlySet<number>) =>
      file.key.endsWith(".parquet")
        ? rewriteParquet(bufferOf(storage, file), losers)
        : attemptPromise(() => storage.readRange(file.key, 0, file.size)).pipe(
            Effect.flatMap((body) => attempt(() => rewriteJsonLines(body, losers))),
          ),
  };
};

export type KeyIndex = ReturnType<typeof keyIndex>;
