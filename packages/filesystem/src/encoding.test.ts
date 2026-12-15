import type { Row, TableSchema } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { parquetReadObjects } from "hyparquet";

import { createEncoder } from "./encoding.ts";

const mixed: TableSchema = {
  name: "mixed",
  writeDisposition: "append",
  columns: [
    { name: "label", type: "text", primaryKey: false },
    { name: "amount", type: "double", primaryKey: false },
    { name: "count", type: "bigint", primaryKey: false },
    { name: "flag", type: "bool", primaryKey: false },
    { name: "at", type: "timestamp", primaryKey: false },
    { name: "tags", type: "json", primaryKey: false },
  ],
};

const encodeParquet = Effect.fnUntraced(function* (rows: ReadonlyArray<Row>) {
  const encoder = createEncoder("parquet", mixed, false);
  const body = yield* encoder.encode(mixed, rows);
  const footer = yield* encoder.finish;
  const buffer = new ArrayBuffer(body.length + footer.length);
  new Uint8Array(buffer).set(body);
  new Uint8Array(buffer).set(footer, body.length);

  return yield* Effect.promise(() => parquetReadObjects({ file: buffer, utf8: true }));
});

describe("parquet encoder", () => {
  it.effect("widens values to their column type and writes missing values as null", () =>
    Effect.gen(function* () {
      const read = yield* encodeParquet([
        { label: 7, amount: 3n, count: 4, flag: true, at: "2026-01-02 03:04:05Z", tags: "[1]" },
        { label: null, amount: null, count: null, flag: null, at: null, tags: null },
        {},
      ]);

      expect(read).toStrictEqual([
        {
          label: "7",
          amount: 3,
          count: 4n,
          flag: true,
          at: new Date("2026-01-02T03:04:05Z"),
          tags: [1],
        },
        { label: null, amount: null, count: null, flag: null, at: null, tags: null },
        { label: null, amount: null, count: null, flag: null, at: null, tags: null },
      ]);
    }),
  );

  it.effect("keeps JSON object keys that name an object's prototype", () =>
    Effect.gen(function* () {
      const object = '{"__proto__":{"admin":true},"list":[{"__proto__":1}]}';
      const array = '[[{"__proto__":2}]]';

      expect(yield* encodeParquet([{ tags: object }, { tags: array }])).toStrictEqual([
        { label: null, amount: null, count: null, flag: null, at: null, tags: JSON.parse(object) },
        { label: null, amount: null, count: null, flag: null, at: null, tags: JSON.parse(array) },
      ]);
    }),
  );

  for (const [label, row] of [
    ["a fraction in a bigint column", { count: 1.5 }],
    ["a string in a bigint column", { count: "4" }],
    ["a string in a double column", { amount: "3" }],
    ["a string in a bool column", { flag: "true" }],
    ["a number in a bool column", { flag: 1 }],
    ["a word in a timestamp column", { at: "yesterday" }],
    ["a number in a timestamp column", { at: 1_700_000_000 }],
    ["text that is not JSON in a json column", { tags: "{" }],
  ] as ReadonlyArray<readonly [string, Row]>) {
    it.effect(`refuses ${label}`, () =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(encodeParquet([row]));

        expect(failure.cause).toMatchObject({
          _tag: "UnwritableValue",
          table: "mixed",
          column: Object.keys(row)[0],
        });
      }),
    );
  }
});

describe("JSON Lines encoder", () => {
  it.effect("writes one line per row in column order with json columns embedded", () =>
    Effect.gen(function* () {
      const encoder = createEncoder("jsonl", mixed, false);
      const body = yield* encoder.encode(mixed, [
        { label: "a", amount: 1.5, count: 9_007_199_254_740_993n, tags: '["infra"]' },
        { label: null },
      ]);

      expect(new TextDecoder().decode(body)).toBe(
        [
          '{"label":"a","amount":1.5,"count":9007199254740993,"flag":null,"at":null,"tags":["infra"]}',
          '{"label":null,"amount":null,"count":null,"flag":null,"at":null,"tags":null}',
          "",
        ].join("\n"),
      );
      expect(yield* encoder.finish).toStrictEqual(new Uint8Array());
    }),
  );
});
