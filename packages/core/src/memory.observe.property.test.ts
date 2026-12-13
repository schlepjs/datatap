import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { memory } from "./memory.ts";
import type { TableSchema } from "./schema/types.ts";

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
