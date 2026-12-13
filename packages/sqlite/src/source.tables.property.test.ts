import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { DatabaseSync } from "node:sqlite";

import { sqliteSource } from "./source.ts";

const Scenario = Schema.Struct({
  columns: Schema.Array(
    Schema.Struct({
      type: Schema.Literals(["INTEGER", "TEXT"]),
      notNull: Schema.Boolean,
    }),
  ).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
  key: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))).check(
    Schema.isMaxLength(3),
  ),
  withoutRowid: Schema.Boolean,
});

type Scenario = typeof Scenario.Type;

const ddlOf = (scenario: Scenario, key: ReadonlyArray<string>) =>
  `CREATE TABLE t (${[
    ...scenario.columns.map(
      ({ type, notNull }, index) => `c${index} ${type}${notNull ? " NOT NULL" : ""}`,
    ),
    ...(key.length === 0 ? [] : [`PRIMARY KEY (${key.join(", ")})`]),
  ].join(", ")})${key.length > 0 && scenario.withoutRowid ? " WITHOUT ROWID" : ""}`;

const storesNull = (
  database: DatabaseSync,
  scenario: Scenario,
  column: number,
  attempt: number,
) => {
  const names = scenario.columns.map((_, index) => `c${index}`);

  try {
    database
      .prepare(`INSERT INTO t (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
      .run(
        ...scenario.columns.map(({ type }, index) =>
          index === column ? null : type === "INTEGER" ? attempt : `v${attempt}`,
        ),
      );
  } catch {
    return false;
  }

  const row = database.prepare(`SELECT count(*) AS n FROM t WHERE c${column} IS NULL`).get();

  return Number(row?.["n"]) > 0;
};

describe("sqliteSource.tables", () => {
  it.effect.prop(
    "reports a column nullable exactly when SQLite stores a NULL in it, and lists the primary key in order",
    [Scenario],
    ([scenario]) =>
      Effect.gen(function* () {
        const database = yield* Effect.acquireRelease(
          Effect.sync(() => new DatabaseSync(":memory:")),
          (opened) =>
            Effect.sync(() => {
              opened.close();
            }),
        );
        const key = [
          ...new Set(scenario.key.map((index) => `c${index % scenario.columns.length}`)),
        ];

        database.exec(ddlOf(scenario, key));

        const expected = scenario.columns.map((_, index) =>
          storesNull(database, scenario, index, index + 1),
        );

        database.exec("DELETE FROM t");

        const seen: Array<{ primaryKey: ReadonlyArray<string>; nullable: Array<boolean> }> = [];

        yield* Effect.promise(() =>
          sqliteSource({ database }).tables({
            configure: (table) => {
              seen.push({
                primaryKey: table.primaryKey,
                nullable: table.columns.map(({ nullable }) => nullable),
              });

              return false;
            },
          }),
        );

        expect(seen).toStrictEqual([{ primaryKey: key, nullable: expected }]);
      }).pipe(Effect.scoped),
    { arbitrary: { runs: 100, size: 30 } },
  );
});
