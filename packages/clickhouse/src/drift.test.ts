import { datatap, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { freshName, select, tableNames, useDatabase } from "./clickhouse.test-utils.ts";
import { createMarker } from "./marker.ts";
import { markerName } from "./names.ts";
import { commitRound, readItems, signal, stageWrites, tableOf } from "./transactions.test-utils.ts";

const rows = [
  { id: 1, v: "a" },
  { id: 2, v: "b" },
];

const failureOf = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );

const appendTo = (name: string, records: ReadonlyArray<object> = rows) =>
  resource(name, { write: "append", load: () => records });

describe("a ClickHouse table that changed under datatap", () => {
  const database = useDatabase();

  it.effect(
    "numbers the commits of an adopted empty merge table from its first row, so later runs overwrite and delete",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("adoptedmerge"), "merge");
        const tap = datatap({ destination: destination() });
        const merging = (records: ReadonlyArray<{ id: number; v: string; gone: boolean }>) =>
          resource(table.name, {
            write: "merge",
            primaryKey: "id",
            deleted: (record: { readonly gone: boolean }) => record.gone,
            load: () => records,
          });

        await client.command({
          query: `CREATE TABLE \`${table.name}\` (id Int64, v Nullable(String), _datatap_version UInt64, _datatap_deleted UInt8) ENGINE = ReplacingMergeTree(_datatap_version, _datatap_deleted) ORDER BY (id)`,
        });
        await tap.run(
          merging([
            { id: 1, v: "a", gone: false },
            { id: 2, v: "a", gone: false },
          ]),
        );
        await tap.run(
          merging([
            { id: 1, v: "b", gone: false },
            { id: 2, v: "b", gone: true },
          ]),
        );

        expect(await readItems(client, table)).toStrictEqual([{ id: 1, v: "b" }]);
        expect(
          (
            await select(client, `SELECT max(_datatap_version) AS version FROM \`${table.name}\``)
          )[0]?.["version"],
        ).toBe("2");
      }),
  );

  it.effect(
    "refuses a delete into an adopted empty table of the old engine, with a hint to drop it, and after the drop the run loads",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("adoptedold"), "merge");
        const tap = datatap({ destination: destination() });
        const merging = resource(table.name, {
          write: "merge",
          primaryKey: "id",
          deleted: (record: { readonly gone: boolean }) => record.gone,
          load: () => [
            { id: 1, v: "b", gone: false },
            { id: 2, v: "b", gone: true },
          ],
        });

        await client.command({
          query: `CREATE TABLE \`${table.name}\` (id Int64, v Nullable(String)) ENGINE = ReplacingMergeTree ORDER BY (id)`,
        });

        expect(await failureOf(tap.run(merging, { fullRefresh: true }))).toMatchObject({
          kind: "data",
          hint: expect.stringContaining("drop the table and run again"),
        });

        await client.command({ query: `DROP TABLE \`${table.name}\`` });
        await tap.run(merging, { fullRefresh: true });

        expect(await readItems(client, table)).toStrictEqual([{ id: 1, v: "b" }]);
      }),
  );

  it.effect(
    "fails and names a column whose type was changed, leaves the rows alone, and loads again once the type is back or only wrapped in LowCardinality",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("retyped"), "append");
        const tap = datatap({ destination: destination() });
        const alter = (type: string) =>
          client.command({ query: `ALTER TABLE \`${table.name}\` MODIFY COLUMN v ${type}` });
        const count = async () =>
          (await select(client, `SELECT count() AS n FROM \`${table.name}\``))[0]?.["n"];

        await tap.run(appendTo(table.name));
        await alter("String");

        expect(await failureOf(tap.run(appendTo(table.name)))).toMatchObject({
          kind: "data",
          cause: {
            _tag: "DataError",
            message: `Column "v" of table "${table.name}" has type String, but datatap needs Nullable(String).`,
            hint: expect.stringContaining("Change the column back"),
          },
        });
        expect(await count()).toBe("2");

        await alter("Nullable(String)");
        await tap.run(appendTo(table.name));
        await alter("LowCardinality(Nullable(String))");
        await tap.run(appendTo(table.name));

        expect(await count()).toBe("6");
      }),
  );

  it.effect(
    "refuses to add a column that the table holds with another type, rather than write into it",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("clash"), "append");
        const tap = datatap({ destination: destination() });

        await tap.run(appendTo(table.name));
        await client.command({
          query: `ALTER TABLE \`${table.name}\` ADD COLUMN extra Nullable(Int32)`,
        });

        expect(
          await failureOf(tap.run(appendTo(table.name, [{ id: 3, v: "c", extra: "x" }]))),
        ).toMatchObject({
          kind: "data",
          cause: {
            _tag: "DataError",
            message: `Column "extra" of table "${table.name}" has type Nullable(Int32), but datatap needs Nullable(String).`,
          },
        });
        expect(await readItems(client, table)).toStrictEqual(rows);
      }),
  );

  it.effect(
    "answers from the stage a recorded commit has yet to move, and settles to the same answer at a claim",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("pending"), "append");
        const wide = {
          ...table,
          columns: [...table.columns, { name: "w", type: "text" as const, primaryKey: false }],
        };
        const connection = await destination().connect();

        await stageWrites(connection, table, false, [rows], "first");

        const stage = (await tableNames(client)).find((name) =>
          name.startsWith(`_datatap_stage__${table.name}__v1__`),
        );

        expect(stage).toBeDefined();
        expect(await connection.observe(table, signal)).toStrictEqual({ kind: "absent" });

        await client.command({
          query: createMarker(markerName(table.name, 1), {
            state: "first",
            pending: { stage: stage ?? "", truncate: false },
          }),
        });

        expect(await tableNames(client)).not.toContain(table.name);
        expect(await connection.observe(table, signal)).toStrictEqual({
          kind: "present",
          drift: [],
        });
        expect(await connection.observe(wide, signal)).toStrictEqual({
          kind: "present",
          drift: [{ kind: "missing", column: "w" }],
        });

        const claiming = await connection.begin();

        expect(await claiming.claim(table.name, signal)).toBe("first");
        expect(await claiming.observe(table)).toStrictEqual({ kind: "present", drift: [] });
        expect(await claiming.observe(wide)).toStrictEqual({
          kind: "present",
          drift: [{ kind: "missing", column: "w" }],
        });
        await claiming.rollback();
        await connection.close();

        expect(await readItems(client, table)).toStrictEqual(rows);
      }),
  );

  it.effect("does not take a stage that no marker names for a table that does not exist", () =>
    Effect.promise(async () => {
      const { client, destination } = database();
      const table = tableOf(freshName("orphan"), "append");
      const connection = await destination().connect();

      await stageWrites(connection, table, false, [rows], "first");

      expect(
        (await tableNames(client)).some((name) =>
          name.startsWith(`_datatap_stage__${table.name}__v1__`),
        ),
      ).toBe(true);
      expect(await connection.observe(table, signal)).toStrictEqual({ kind: "absent" });
      await connection.close();
    }),
  );

  it.effect(
    "counts the columns a recorded commit has yet to add to an existing table as present",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("widening"), "append");
        const wide = {
          ...table,
          columns: [...table.columns, { name: "w", type: "text" as const, primaryKey: false }],
        };

        await commitRound(destination(), table, false, [rows], "seed");

        const connection = await destination().connect();
        const widening = await connection.begin();

        await widening.claim(table.name, signal);
        await widening.applySchemaChanges([
          {
            kind: "add-columns",
            table: wide,
            columns: [{ name: "w", type: "text", primaryKey: false }],
          },
        ]);
        await widening.insert(wide, [{ id: 3, v: "c", w: "x" }]);

        const stage = (await tableNames(client)).find((name) =>
          name.startsWith(`_datatap_stage__${table.name}__v2__`),
        );

        await client.command({
          query: createMarker(markerName(table.name, 2), {
            state: "wide",
            pending: { stage: stage ?? "", truncate: false },
          }),
        });

        expect(await connection.observe(wide, signal)).toStrictEqual({
          kind: "present",
          drift: [],
        });
        await connection.close();
      }),
  );
});
