import { datatap, resource, RunError } from "@datatap/core";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import type { Pool } from "mysql2/promise";
import { inject } from "vite-plus/test";

import { mysql } from "./mysql.ts";
import { freshName, quoted, readbackPool, readMysqlRows, select } from "./readback.test-utils.ts";

const mysqlUrl = inject("mysqlUrl");

let admin: Pool;

beforeAll(() => {
  admin = readbackPool(mysqlUrl);
});

afterAll(async () => {
  await admin.end();
});

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const LEFTOVER_COLUMNS = {
  _datatap_load_id: "LONGTEXT",
  id: "BIGINT",
  name: "LONGTEXT",
  score: "DOUBLE",
} as const;

const Leftover = Schema.Struct({
  kept: Schema.Array(Schema.Literals(["_datatap_load_id", "id", "name", "score"])).check(
    Schema.isMinLength(1),
  ),
  write: Schema.Literals(["append", "replace"]),
  ids: Schema.Array(intBetween(1, 9)).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  batchSize: intBetween(1, 3),
});

const KINDS = {
  text: { value: "x", stored: "longtext" },
  bigint: { value: 1, stored: "bigint" },
  double: { value: 1.5, stored: "double" },
  bool: { value: true, stored: "tinyint" },
  timestamp: { value: "2026-01-02T03:04:05Z", stored: "datetime" },
  json: { value: ["a"], stored: "json" },
} as const;

const REPLACEMENTS = [
  { definition: "VARCHAR(100)", stored: "varchar" },
  { definition: "INT", stored: "int" },
  { definition: "DECIMAL(10,2)", stored: "decimal" },
  { definition: "BLOB", stored: "blob" },
  { definition: "LONGTEXT", stored: "longtext" },
] as const;

const RETYPES = Object.values(KINDS).flatMap(({ value, stored }) =>
  REPLACEMENTS.flatMap((replacement) =>
    replacement.stored === stored ? [] : [{ value, needed: stored, replacement }],
  ),
);

const Retype = intBetween(0, RETYPES.length - 1);

const Growth = Schema.Struct({
  write: Schema.Literals(["append", "replace", "merge"]),
  columns: intBetween(1, 4),
});

const stateText = async (database: string, table: string) =>
  (
    await select(
      admin,
      `SELECT state FROM ${quoted(database)}.\`_datatap_state\` WHERE table_name = ?`,
      [table],
    )
  )[0]?.["state"];

const columnNames = async (database: string, table: string) =>
  (
    await select(
      admin,
      "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = ? AND table_name = ?",
      [database, table],
    )
  )
    .map((row) => String(row["name"]))
    .toSorted();

describe("a MySQL table that the state does not describe", () => {
  it.effect.prop(
    "adopts an empty table with some of the columns datatap needs, adds the rest and loads every row",
    [Leftover],
    ([leftover]) =>
      Effect.promise(async () => {
        const database = freshName("leftover");
        const kept = [...new Set(leftover.kept)];
        const ids = [...new Set(leftover.ids)].toSorted((left, right) => left - right);
        const tap = datatap({
          destination: mysql({ uri: mysqlUrl, database }),
          batchSize: leftover.batchSize,
        });

        await tap.run(resource("seed", { load: () => [{ id: 1 }] }));
        await admin.query(
          `CREATE TABLE ${quoted(database)}.items (${kept
            .map((column) => `${quoted(column)} ${LEFTOVER_COLUMNS[column]}`)
            .join(", ")})`,
        );
        await tap.run(
          resource("items", {
            write: leftover.write,
            load: () => ids.map((id) => ({ id, name: `n${String(id)}`, score: id + 0.5 })),
          }),
        );

        expect(
          (await readMysqlRows(admin, database, "items"))
            .map((row) => [Number(row["id"]), row["name"], row["score"]])
            .toSorted((left, right) => Number(left[0]) - Number(right[0])),
        ).toStrictEqual(ids.map((id) => [id, `n${String(id)}`, id + 0.5]));
        expect(await columnNames(database, "items")).toStrictEqual(
          [...new Set([...kept, ...Object.keys(LEFTOVER_COLUMNS)])].toSorted(),
        );
        expect(await stateText(database, "items")).toBeTypeOf("string");
      }),
    { arbitrary: { runs: 12 } },
  );

  it.effect.prop(
    "fails before it writes anything when a column of the table was given another type by hand",
    [Retype],
    ([index]) =>
      Effect.promise(async () => {
        const retype = RETYPES[index];

        if (retype === undefined) {
          throw new Error("No retype has this index.");
        }

        const database = freshName("retyped");
        const tap = datatap({ destination: mysql({ uri: mysqlUrl, database }) });
        const events = resource("events", {
          load: () => [{ field: retype.value, other: "o" }],
        });

        await tap.run(events);
        await admin.query(`DELETE FROM ${quoted(database)}.events`);
        await admin.query(
          `ALTER TABLE ${quoted(database)}.events MODIFY field ${retype.replacement.definition}`,
        );

        const before = await stateText(database, "events");
        const error = await tap.run(events).then(
          () => undefined,
          (error_: unknown) => error_,
        );

        expect(error).toBeInstanceOf(RunError);
        expect(error).toMatchObject({
          retryable: false,
          cause: {
            _tag: "DataError",
            resource: "events",
            message: `Column "field" of table "events" has type ${retype.replacement.stored}, but datatap needs ${retype.needed}.`,
          },
        });
        expect(await readMysqlRows(admin, database, "events")).toStrictEqual([]);
        expect(await stateText(database, "events")).toBe(before);
      }),
    { arbitrary: { runs: RETYPES.length } },
  );
});

describe("a MySQL run that creates its table and brings more columns in later batches", () => {
  it.effect.prop(
    "creates the table once and adds each later column, whatever the write mode",
    [Growth],
    ([growth]) =>
      Effect.promise(async () => {
        const database = freshName("growing");
        const rows = Array.from({ length: growth.columns }, (_, count) => ({
          id: count,
          ...Object.fromEntries(
            Array.from({ length: count }, (__, extra) => [
              `extra${String(extra)}`,
              `v${String(count)}`,
            ]),
          ),
        }));
        const options = { batchSize: 1, destination: mysql({ uri: mysqlUrl, database }) };
        const load = () => rows;
        const items =
          growth.write === "merge"
            ? resource("items", { write: "merge", primaryKey: "id", load })
            : resource("items", { write: growth.write, load });

        await datatap(options).run(items);

        expect(
          (await readMysqlRows(admin, database, "items"))
            .map((row) => Number(row["id"]))
            .toSorted((left, right) => left - right),
        ).toStrictEqual(rows.map(({ id }) => id));
        expect(await columnNames(database, "items")).toStrictEqual(
          [
            "_datatap_load_id",
            "id",
            ...Array.from({ length: growth.columns - 1 }, (_, extra) => `extra${String(extra)}`),
          ].toSorted(),
        );
      }),
    { arbitrary: { runs: 12 } },
  );
});
