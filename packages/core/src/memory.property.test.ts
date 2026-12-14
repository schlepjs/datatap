import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import type { Row } from "./destination.ts";
import { memory } from "./memory.ts";
import type { MemoryDestination } from "./memory.ts";
import type { TableSchema } from "./schema/types.ts";

const table: TableSchema = {
  name: "rows",
  writeDisposition: "merge",
  columns: [
    { name: "id", type: "bigint", primaryKey: true },
    { name: "version", type: "bigint", primaryKey: false },
  ],
};

const Keys = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 }))).check(
  Schema.isMaxLength(3),
);

const Operation = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("insert"), keys: Keys }),
  Schema.Struct({ kind: Schema.Literal("upsert"), keys: Keys }),
  Schema.Struct({ kind: Schema.Literal("truncate") }),
]);

type Operation = typeof Operation.Type;

const Scenario = Schema.Struct({
  committed: Schema.Array(Operation).check(Schema.isMaxLength(6)),
  pending: Schema.Array(Operation).check(Schema.isMaxLength(8)),
  commit: Schema.Boolean,
});

const modelOf = (
  operations: ReadonlyArray<{ readonly operation: Operation; readonly version: number }>,
) => {
  const rows: Array<Row> = [];

  for (const { operation, version } of operations) {
    if (operation.kind === "truncate") {
      rows.splice(0);
      continue;
    }

    for (const id of operation.keys) {
      const position =
        operation.kind === "upsert" ? rows.findLastIndex((stored) => stored["id"] === id) : -1;

      if (position === -1) {
        rows.push({ id, version });
      } else {
        rows[position] = { id, version };
      }
    }
  }

  return rows;
};

const apply = async (
  destination: MemoryDestination,
  operations: ReadonlyArray<Operation>,
  firstVersion: number,
  setup: boolean,
) => {
  const transaction = await (await destination.connect()).begin();

  if (setup) {
    await transaction.applySchemaChanges([{ kind: "create-table", table }]);
  }

  for (const [index, operation] of operations.entries()) {
    const rows =
      operation.kind === "truncate"
        ? []
        : operation.keys.map((id) => ({ id, version: firstVersion + index }));

    await (operation.kind === "truncate"
      ? transaction.truncate(table)
      : transaction[operation.kind](table, rows));
  }

  return transaction;
};

describe("memory destination transactions", () => {
  it.effect.prop(
    "commit exactly the inserts, upserts and truncates of the transaction, in order, and a rollback keeps the committed rows",
    [Scenario],
    ([{ committed, pending, commit }]) =>
      Effect.promise(async () => {
        const destination = memory();
        const signal = new AbortController().signal;

        await (await apply(destination, committed, 0, true)).commit(signal);

        const open = await apply(destination, pending, committed.length, false);

        await (commit ? open.commit(signal) : open.rollback());

        const expected = modelOf([
          ...committed.map((operation, index) => ({ operation, version: index })),
          ...(commit ? pending : []).map((operation, index) => ({
            operation,
            version: committed.length + index,
          })),
        ]);

        expect(destination.rows("rows")).toStrictEqual(expected);
      }),
    { arbitrary: { runs: 500, size: 40 } },
  );
});

const ColumnName = Schema.Literals(["id", "name", "email", "age", "total"]);

const Names = Schema.Array(ColumnName).check(Schema.isMaxLength(5));

const tableOf = (names: ReadonlyArray<string>): TableSchema => ({
  name: "rows",
  writeDisposition: "append",
  columns: names.map((name) => ({ name, type: "text", primaryKey: false })),
});

describe("memory destination observation", () => {
  it.effect.prop(
    "reports exactly the expected columns the stored table lacks, in the expected order, and nothing for extra columns",
    [Names, Names],
    ([stored, expected]) =>
      Effect.promise(async () => {
        const destination = memory();
        const connection = await destination.connect();
        const transaction = await connection.begin();

        await transaction.applySchemaChanges([{ kind: "create-table", table: tableOf(stored) }]);
        await transaction.commit(new AbortController().signal);

        expect(
          await connection.observe(tableOf(expected), new AbortController().signal),
        ).toStrictEqual({
          kind: "present",
          drift: expected
            .filter((name) => !stored.includes(name))
            .map((column) => ({ kind: "missing", column })),
        });
      }),
  );

  it.effect.prop(
    "never reports a wrong type or in-state, whatever the stored column types",
    [Names, Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"])],
    ([names, type]) =>
      Effect.promise(async () => {
        const destination = memory();
        const connection = await destination.connect();
        const transaction = await connection.begin();
        const stored = {
          ...tableOf(names),
          columns: names.map((name) => ({ name, type, primaryKey: false })),
        };

        await transaction.applySchemaChanges([{ kind: "create-table", table: stored }]);
        await transaction.commit(new AbortController().signal);

        expect(
          await connection.observe(tableOf(names), new AbortController().signal),
        ).toStrictEqual({ kind: "present", drift: [] });
      }),
  );
});
