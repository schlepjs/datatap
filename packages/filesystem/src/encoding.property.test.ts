import type { Row, TableSchema } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { parquetReadObjects } from "hyparquet";

import { createEncoder } from "./encoding.ts";
import type { FileFormat } from "./encoding.ts";

const table: TableSchema = {
  name: "typed",
  writeDisposition: "append",
  columns: [
    { name: "label", type: "text", primaryKey: false },
    { name: "amount", type: "double", primaryKey: false },
    { name: "count", type: "bigint", primaryKey: false },
    { name: "flag", type: "bool", primaryKey: false },
    { name: "tags", type: "json", primaryKey: false },
  ],
};

const WellFormedText = Schema.String.check(
  Schema.makeFilter((text: string) => text.isWellFormed()),
);

const SafeBigInt = Schema.BigInt.check(
  Schema.isBetweenBigInt({
    minimum: BigInt(Number.MIN_SAFE_INTEGER),
    maximum: BigInt(Number.MAX_SAFE_INTEGER),
  }),
);

const GeneratedRow = Schema.Struct({
  label: Schema.optionalKey(Schema.NullOr(WellFormedText)),
  amount: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  count: Schema.optionalKey(Schema.NullOr(SafeBigInt)),
  flag: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  tags: Schema.optionalKey(Schema.NullOr(Schema.Json)),
});

type GeneratedRow = typeof GeneratedRow.Type;

const engineRow = ({ tags, ...row }: GeneratedRow): Row =>
  tags === undefined || tags === null ? row : { ...row, tags: JSON.stringify(tags) };

const encoded = Effect.fnUntraced(function* (format: FileFormat, rows: ReadonlyArray<Row>) {
  const encoder = createEncoder(format, table, false);
  const body = yield* encoder.encode(table, rows);
  const footer = yield* encoder.finish;
  const file = new Uint8Array(body.length + footer.length);
  file.set(body);
  file.set(footer, body.length);

  return file;
});

const readParquet = async (file: Uint8Array) =>
  parquetReadObjects({ file: file.slice().buffer, utf8: true });

const JsonText = Schema.fromJsonString(Schema.Json);

const readJsonLines = (file: Uint8Array) =>
  new TextDecoder()
    .decode(file)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => Schema.decodeSync(JsonText)(line));

const jsonText = (tags: GeneratedRow["tags"]) =>
  tags === undefined || tags === null ? null : Schema.decodeSync(JsonText)(JSON.stringify(tags));

const expectedParquet = (row: GeneratedRow) => ({
  label: row.label ?? null,
  amount: row.amount ?? null,
  count: row.count ?? null,
  flag: row.flag ?? null,
  tags: jsonText(row.tags),
});

const expectedJsonLine = (row: GeneratedRow) => ({
  ...expectedParquet(row),
  amount: row.amount === undefined || row.amount === null ? null : row.amount + 0,
  count: row.count === undefined || row.count === null ? null : Number(row.count),
});

const Rows = Schema.Array(GeneratedRow);

describe("file encoders", () => {
  it.effect.prop(
    "write every typed row so that a Parquet reader reads the same values back",
    [Rows],
    ([rows]) =>
      Effect.gen(function* () {
        const file = yield* encoded("parquet", rows.map(engineRow));
        const read = yield* Effect.promise(() => readParquet(file));

        expect(read).toStrictEqual(rows.map(expectedParquet));
      }),
  );

  it.effect.prop(
    "write every typed row as one JSON line that parses back to the same values",
    [Rows],
    ([rows]) =>
      Effect.gen(function* () {
        const file = yield* encoded("jsonl", rows.map(engineRow));

        expect(readJsonLines(file)).toStrictEqual(rows.map(expectedJsonLine));
      }),
  );
});
