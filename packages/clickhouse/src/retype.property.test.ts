import type { TableSchema } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { freshName, select, useDatabase } from "./clickhouse.test-utils.ts";
import { settled, signal } from "./transactions.test-utils.ts";

const Retype = Schema.Struct({
  narrower: Schema.Literals([
    "Int64",
    "Nullable(Int8)",
    "Nullable(UInt8)",
    "Nullable(Int16)",
    "Nullable(Int32)",
  ]),
  value: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: -1e10, maximum: 1e10 }))),
});

const MOMENTS = ["before-observe", "after-observe", "after-write"] as const;

const tableOf = (name: string): TableSchema => ({
  name,
  writeDisposition: "append",
  columns: [
    { name: "id", type: "bigint", primaryKey: false },
    { name: "n", type: "bigint", primaryKey: false },
  ],
});

describe("a ClickHouse column retyped by someone else during a run", () => {
  const database = useDatabase();

  it.effect.prop(
    "is reported as drift when retyped before the observe, and otherwise rejects the commit, so the table only ever holds values that were written",
    [Retype],
    ([{ narrower, value }]) =>
      Effect.promise(async () => {
        const { client, destination } = database();

        await Promise.all(
          MOMENTS.map(async (moment) => {
            const table = tableOf(freshName("retype"));
            const connection = await destination().connect();
            const seeding = await connection.begin();
            const retype = () =>
              client.command({
                query: `ALTER TABLE \`${table.name}\` MODIFY COLUMN n ${narrower} SETTINGS mutations_sync = 1`,
              });

            await seeding.claim(table.name, signal);
            await seeding.applySchemaChanges([{ kind: "create-table", table }]);
            await seeding.insert(table, [{ id: 1, n: 1 }]);
            await seeding.writeState(table.name, "seed");
            await seeding.commit(signal);

            const transaction = await connection.begin();

            await transaction.claim(table.name, signal);

            if (moment === "before-observe") {
              await retype();
            }

            const observed = await transaction.observe(table);

            expect(observed).toStrictEqual({
              kind: "present",
              drift:
                moment === "before-observe"
                  ? [
                      {
                        kind: "wrong-type",
                        column: "n",
                        found: narrower,
                        needed: "Nullable(Int64)",
                      },
                    ]
                  : [],
            });

            const writeThrough = async () => {
              if (moment === "after-observe") {
                await retype();
              }

              await transaction.insert(table, [{ id: 2, n: value }]);

              if (moment === "after-write") {
                await retype();
              }

              await transaction.writeState(table.name, "retyped");

              return settled(transaction.commit(signal));
            };
            const outcome =
              moment === "before-observe"
                ? await transaction.rollback().then(() => "rolled back")
                : await writeThrough();

            expect(outcome).toStrictEqual(
              moment === "before-observe"
                ? "rolled back"
                : expect.objectContaining({
                    _tag: "CommitNotApplied",
                    hint: expect.stringContaining("put the columns back"),
                  }),
            );
            await connection.close();

            expect(
              await select(
                client,
                `SELECT id, toString(n) AS n FROM \`${table.name}\` ORDER BY id`,
              ),
            ).toStrictEqual([{ id: "1", n: "1" }]);
          }),
        );
      }),
    { arbitrary: { runs: 3 } },
  );
});
