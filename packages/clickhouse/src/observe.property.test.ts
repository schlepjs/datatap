import type { ColumnDrift, ColumnSchema, ColumnType, TableSchema } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { freshName, useDatabase } from "./clickhouse.test-utils.ts";
import { commitRound, signal } from "./transactions.test-utils.ts";
import type { Item, Write } from "./transactions.test-utils.ts";

const NAMES = ["a", "b", "c", "d"] as const;

const CLICKHOUSE: Readonly<Record<ColumnType, string>> = {
  text: "String",
  bigint: "Int64",
  double: "Float64",
  bool: "Bool",
  timestamp: "String",
  json: "String",
};

const ColumnTypes = Schema.Array(
  Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"]),
).check(Schema.isMinLength(4), Schema.isMaxLength(4));

const Shape = Schema.Struct({
  write: Schema.Literals(["append", "merge", "replace"]),
  real: Schema.Array(Schema.Literals(NAMES)).check(Schema.isMaxLength(4)),
  expected: Schema.Array(Schema.Literals(NAMES)).check(Schema.isMaxLength(4)),
  realTypes: ColumnTypes,
  expectedTypes: ColumnTypes,
  loaded: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 }))).check(
    Schema.isMaxLength(3),
  ),
});

const tableWith = (
  name: string,
  write: Write,
  extras: ReadonlyArray<(typeof NAMES)[number]>,
  types: ReadonlyArray<ColumnType>,
): TableSchema => ({
  name,
  writeDisposition: write,
  columns: [
    { name: "id", type: "bigint", primaryKey: write === "merge" },
    { name: "v", type: "text", primaryKey: false },
    ...[...new Set(extras)].map((extra): ColumnSchema => ({
      name: extra,
      type: types[NAMES.indexOf(extra)] ?? "text",
      primaryKey: false,
    })),
  ],
});

const driftOf = (real: TableSchema, expected: TableSchema): ReadonlyArray<ColumnDrift> =>
  expected.columns.flatMap((column): ReadonlyArray<ColumnDrift> => {
    const stored = real.columns.find(({ name }) => name === column.name);

    if (stored === undefined) {
      return [{ kind: "missing", column: column.name }];
    }

    return CLICKHOUSE[stored.type] === CLICKHOUSE[column.type]
      ? []
      : [
          {
            kind: "wrong-type",
            column: column.name,
            found: `Nullable(${CLICKHOUSE[stored.type]})`,
            needed: `Nullable(${CLICKHOUSE[column.type]})`,
          },
        ];
  });

const lackedBy = (real: TableSchema, expected: TableSchema) =>
  expected.columns.filter(({ name }) => !real.columns.some((column) => column.name === name));

const itemsOf = (ids: ReadonlyArray<number>): ReadonlyArray<Item> =>
  [...new Set(ids)].map((id) => ({ id, v: `v${id}` }));

describe("what a ClickHouse destination says about its table", () => {
  const database = useDatabase();

  it.effect.prop(
    "lists the expected columns the real table lacks or holds with another type, once as the connection and once as a transaction, and hasRows follows the rows",
    [Shape],
    ([{ write, real, expected, realTypes, expectedTypes, loaded }]) =>
      Effect.promise(async () => {
        const { destination } = database();
        const name = freshName("observed");
        const table = tableWith(name, write, real, realTypes);
        const wanted = tableWith(name, write, expected, expectedTypes);
        const rows = itemsOf(loaded);
        const connection = await destination().connect();
        const beforeCommit = await connection.begin();

        expect(await connection.observe(wanted, signal)).toStrictEqual({ kind: "absent" });
        await beforeCommit.claim(name, signal);
        expect(await beforeCommit.observe(wanted)).toStrictEqual({ kind: "absent" });
        await beforeCommit.rollback();

        await commitRound(destination(), table, false, rows.length === 0 ? [] : [rows], "seed");

        const answer = { kind: "present", drift: driftOf(table, wanted) };

        expect(await connection.observe(wanted, signal)).toStrictEqual(answer);

        const transaction = await connection.begin();

        await transaction.claim(name, signal);
        expect(await transaction.observe(wanted)).toStrictEqual(answer);
        expect(await transaction.hasRows(name)).toBe(rows.length > 0);

        const lacking = lackedBy(table, wanted);

        if (lacking.length > 0) {
          await transaction.applySchemaChanges([
            { kind: "add-columns", table: wanted, columns: lacking },
          ]);
        }

        expect(await transaction.observe(wanted)).toStrictEqual({
          kind: "present",
          drift: answer.drift.filter(({ kind }) => kind === "wrong-type"),
        });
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
    ([{ write, real, expected, realTypes, expectedTypes }]) =>
      Effect.promise(async () => {
        const { destination } = database();
        const name = freshName("staged");
        const table = tableWith(name, write, real, realTypes);
        const wanted = tableWith(name, write, expected, expectedTypes);
        const connection = await destination().connect();
        const transaction = await connection.begin();

        await transaction.claim(name, signal);
        expect(await transaction.observe(wanted)).toStrictEqual({ kind: "absent" });

        await transaction.applySchemaChanges([{ kind: "create-table", table }]);

        expect(await transaction.observe(wanted)).toStrictEqual({
          kind: "present",
          drift: driftOf(table, wanted),
        });
        expect(await connection.observe(wanted, signal)).toStrictEqual({ kind: "absent" });

        const lacking = lackedBy(table, wanted);

        if (lacking.length > 0) {
          await transaction.applySchemaChanges([
            { kind: "add-columns", table: wanted, columns: lacking },
          ]);
        }

        expect(await transaction.observe(wanted)).toStrictEqual({
          kind: "present",
          drift: driftOf(table, wanted).filter(({ kind }) => kind === "wrong-type"),
        });
        await transaction.rollback();
        await connection.close();
      }),
    { arbitrary: { runs: 8 } },
  );
});
