import { datatap, resource } from "@datatap/core";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import type { Pool } from "mysql2/promise";
import { inject } from "vite-plus/test";

import { statuses } from "./locks.test-utils.ts";
import { mysql } from "./mysql.ts";
import { freshName, quoted, readbackPool, select } from "./readback.test-utils.ts";

const mysqlUrl = inject("mysqlUrl");

let admin: Pool;

beforeAll(() => {
  admin = readbackPool(mysqlUrl);
});

afterAll(async () => {
  await admin.end();
});

const Columns = Schema.Array(Schema.Literals(["a", "b", "c"])).check(Schema.isMinLength(1));

const ExistingTable = Schema.Struct({
  key: Columns,
  index: Schema.Literals(["none", "PRIMARY KEY", "UNIQUE"]),
  indexed: Columns,
});

const sameColumns = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  [...new Set(left)].toSorted().join() === [...new Set(right)].toSorted().join();

describe("a merge into a MySQL table that already exists", () => {
  it.effect.prop(
    "updates rows only when the table has a PRIMARY KEY or UNIQUE index on exactly the merge key, and fails without writing otherwise",
    [ExistingTable],
    ([table]) =>
      Effect.promise(async () => {
        const database = freshName("existing");
        const key = [...new Set(table.key)];
        const indexed = [...new Set(table.indexed)].map(quoted).join(", ");
        const tap = datatap({ destination: mysql({ uri: mysqlUrl, database }) });
        const run = (note: string) =>
          statuses(
            tap.run(
              resource("items", {
                write: "merge",
                primaryKey: key,
                load: () => [{ a: 1, b: 2, c: 3, note }],
              }),
            ),
          );

        await admin.query(`CREATE DATABASE ${quoted(database)}`);

        try {
          await admin.query(
            `CREATE TABLE ${quoted(database)}.items (a BIGINT NOT NULL, b BIGINT NOT NULL, c BIGINT NOT NULL, note LONGTEXT${table.index === "none" ? "" : `, ${table.index} (${indexed})`})`,
          );

          const outcomes = [await run("x"), await run("y"), await run("z")];
          const notes = (await select(admin, `SELECT note FROM ${quoted(database)}.items`)).map(
            (row) => row["note"],
          );
          const keyed = table.index !== "none" && sameColumns(table.indexed, key);

          expect({
            loaded: outcomes.map((outcome) => outcome[0]?.[1]),
            hinted: outcomes.every((outcome) =>
              String(outcome[1] ?? "").includes(
                `ADD PRIMARY KEY (${key.toSorted().map(quoted).join(", ")})`,
              ),
            ),
            notes,
          }).toStrictEqual(
            keyed
              ? { loaded: ["loaded", "loaded", "loaded"], hinted: false, notes: ["z"] }
              : { loaded: ["failed", "failed", "failed"], hinted: true, notes: [] },
          );
        } finally {
          await admin.query(`DROP DATABASE ${quoted(database)}`);
        }
      }),
    { arbitrary: { runs: 12 } },
  );
});
