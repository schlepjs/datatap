import type { ColumnSchema, ColumnType, ObservedTable, TableSchema } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { freshName, useDatabase } from "./clickhouse.test-utils.ts";
import { commitRound, signal } from "./transactions.test-utils.ts";
import type { Item, Write } from "./transactions.test-utils.ts";

const NAMES = ["a", "b", "c", "d"] as const;

const TYPES: ReadonlyArray<ColumnType> = ["text", "bigint", "double", "bool", "timestamp", "json"];

const Shape = Schema.Struct({
  write: Schema.Literals(["append", "merge", "replace"]),
  real: Schema.Array(Schema.Literals(NAMES)).check(Schema.isMaxLength(4)),
  expected: Schema.Array(Schema.Literals(NAMES)).check(Schema.isMaxLength(4)),
  loaded: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 }))).check(
    Schema.isMaxLength(3),
  ),
});

const tableWith = (name: string, write: Write, extras: ReadonlyArray<string>): TableSchema => ({
  name,
  writeDisposition: write,
  columns: [
    { name: "id", type: "bigint", primaryKey: write === "merge" },
    { name: "v", type: "text", primaryKey: false },
    ...[...new Set(extras)].map((extra, index): ColumnSchema => ({
      name: extra,
      type: TYPES[index % TYPES.length] ?? "text",
      primaryKey: false,
    })),
  ],
});

const missingFrom = (real: TableSchema, expected: TableSchema): ObservedTable => ({
  kind: "present",
  drift: expected.columns
    .filter(({ name }) => !real.columns.some((column) => column.name === name))
    .map(({ name }) => ({ kind: "missing", column: name })),
});

const missingColumns = (real: TableSchema, expected: TableSchema) =>
  expected.columns.filter(({ name }) => !real.columns.some((column) => column.name === name));

const itemsOf = (ids: ReadonlyArray<number>): ReadonlyArray<Item> =>
  [...new Set(ids)].map((id) => ({ id, v: `v${id}` }));

describe("what a ClickHouse destination says about its table", () => {
  const database = useDatabase();

  it.effect.prop(
    "lists the expected columns the real table lacks, once as the connection and once as a transaction, and hasRows follows the rows",
    [Shape],
    ([{ write, real, expected, loaded }]) =>
      Effect.promise(async () => {
        const { destination } = database();
        const name = freshName("observed");
        const table = tableWith(name, write, real);
        const wanted = tableWith(name, write, expected);
        const rows = itemsOf(loaded);
        const connection = await destination().connect();
        const beforeCommit = await connection.begin();

        expect(await connection.observe(wanted, signal)).toStrictEqual({ kind: "absent" });
        await beforeCommit.claim(name, signal);
        expect(await beforeCommit.observe(wanted)).toStrictEqual({ kind: "absent" });
        await beforeCommit.rollback();

        await commitRound(destination(), table, false, rows.length === 0 ? [] : [rows], "seed");

        const answer = missingFrom(table, wanted);

        expect(await connection.observe(wanted, signal)).toStrictEqual(answer);

        const transaction = await connection.begin();

        await transaction.claim(name, signal);
        expect(await transaction.observe(wanted)).toStrictEqual(answer);
        expect(await transaction.hasRows(name)).toBe(rows.length > 0);

        const lacking = missingColumns(table, wanted);

        if (lacking.length > 0) {
          await transaction.applySchemaChanges([
            { kind: "add-columns", table: wanted, columns: lacking },
          ]);
        }

        expect(await transaction.observe(wanted)).toStrictEqual({ kind: "present", drift: [] });
        expect(await connection.observe(wanted, signal)).toStrictEqual(answer);
        expect(await transaction.hasRows(name)).toBe(rows.length > 0);
        await transaction.rollback();
        await connection.close();
      }),
    { arbitrary: { runs: 8 } },
  );

  it.effect.prop(
    "counts a table its transaction has only staged as present, and the columns it staged as there",
    [Shape],
    ([{ write, real, expected }]) =>
      Effect.promise(async () => {
        const { destination } = database();
        const name = freshName("staged");
        const table = tableWith(name, write, real);
        const wanted = tableWith(name, write, expected);
        const connection = await destination().connect();
        const transaction = await connection.begin();

        await transaction.claim(name, signal);
        expect(await transaction.observe(wanted)).toStrictEqual({ kind: "absent" });

        await transaction.applySchemaChanges([{ kind: "create-table", table }]);

        expect(await transaction.observe(wanted)).toStrictEqual(missingFrom(table, wanted));
        expect(await connection.observe(wanted, signal)).toStrictEqual({ kind: "absent" });

        const lacking = missingColumns(table, wanted);

        if (lacking.length > 0) {
          await transaction.applySchemaChanges([
            { kind: "add-columns", table: wanted, columns: lacking },
          ]);
        }

        expect(await transaction.observe(wanted)).toStrictEqual({ kind: "present", drift: [] });
        await transaction.rollback();
        await connection.close();
      }),
    { arbitrary: { runs: 8 } },
  );
});
