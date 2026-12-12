import { datatap, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import {
  freshName,
  intercepting,
  select,
  tableNames,
  useDatabase,
} from "./clickhouse.test-utils.ts";
import { clickhouse } from "./clickhouse.ts";
import { createMarker } from "./marker.ts";
import { markerName } from "./names.ts";
import { commitRound, readItems, signal, stageWrites, tableOf } from "./transactions.test-utils.ts";

const rows = [
  { id: 1, v: "a" },
  { id: 2, v: "b" },
];

const upstream = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: index + 1, v: `v${index + 1}` }));

const failureOf = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );

const mergeBy = (name: string, key: "id" | "v", records: ReadonlyArray<object> = rows) =>
  resource(name, { write: "merge", primaryKey: key, load: () => records });

const appendTo = (name: string, records: ReadonlyArray<object> = rows) =>
  resource(name, { write: "append", load: () => records });

describe("a ClickHouse table that changed under datatap", () => {
  const database = useDatabase();

  const markersOf = async (name: string) =>
    (await tableNames(database().client)).filter((table) =>
      table.startsWith(`_datatap_state__${name}__v`),
    );

  const dropMarkers = async (name: string) => {
    for (const marker of await markersOf(name)) {
      await database().client.command({ query: `DROP TABLE \`${marker}\`` });
    }
  };

  it.effect(
    "loads again after the table alone is dropped to change a merge primary key, with the marker tables kept",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("rekeyed"), "merge");
        const tap = datatap({ destination: destination() });

        await tap.run(mergeBy(table.name, "id"));

        expect(await failureOf(tap.run(mergeBy(table.name, "v")))).toMatchObject({
          kind: "data",
          cause: { _tag: "DataError", message: expect.stringContaining("cannot change to") },
        });
        expect(await markersOf(table.name)).toHaveLength(1);

        await client.command({ query: `DROP TABLE \`${table.name}\`` });

        const result = await tap.run(mergeBy(table.name, "v", [...rows, { id: 3, v: "c" }]));

        expect(result.resources[0]).toMatchObject({ status: "loaded", rowCount: 3 });
        expect(await readItems(client, table)).toStrictEqual([...rows, { id: 3, v: "c" }]);
      }),
  );

  it.effect(
    "refuses a table that holds rows once its marker tables are dropped, leaves the rows alone, and loads after the table is dropped",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("unclaimed"), "append");
        const tap = datatap({ destination: destination() });

        await tap.run(appendTo(table.name));
        await dropMarkers(table.name);

        const refused = await failureOf(tap.run(appendTo(table.name)));

        expect(refused).toMatchObject({
          kind: "data",
          retryable: false,
          cause: {
            _tag: "DataError",
            message: expect.stringContaining("datatap did not create it"),
            hint: expect.stringContaining("Drop the table"),
          },
        });
        expect(await readItems(client, table)).toStrictEqual(rows);
        expect(await markersOf(table.name)).toStrictEqual([]);
        expect(
          (await tableNames(client)).filter((name) =>
            name.startsWith(`_datatap_stage__${table.name}__`),
          ),
        ).toStrictEqual([]);

        await client.command({ query: `DROP TABLE \`${table.name}\`` });
        await tap.run(appendTo(table.name));

        expect(await readItems(client, table)).toStrictEqual(rows);
      }),
  );

  it.effect(
    "refuses a table of rows that datatap did not create the same way when the run replaces, merges or fully refreshes",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("foreign"), "append");
        const tap = datatap({ destination: destination() });

        await client.command({
          query: `CREATE TABLE \`${table.name}\` (id Nullable(Int64), v Nullable(String)) ENGINE = MergeTree ORDER BY tuple()`,
        });
        await client.command({
          query: `INSERT INTO \`${table.name}\` VALUES (1, 'a'), (2, 'b')`,
        });

        const runs = [
          () =>
            tap.run(resource(table.name, { write: "replace", load: () => [{ id: 9, v: "z" }] })),
          () => tap.run(mergeBy(table.name, "id", [{ id: 1, v: "z" }])),
          () => tap.run(appendTo(table.name, [{ id: 9, v: "z" }]), { fullRefresh: true }),
        ];

        for (const run of runs) {
          expect(await failureOf(run())).toMatchObject({
            kind: "data",
            cause: { _tag: "DataError", message: expect.stringContaining("datatap did not") },
          });
        }

        expect(await readItems(client, table)).toStrictEqual(rows);
        expect(await markersOf(table.name)).toStrictEqual([]);
      }),
  );

  it.effect("adopts an empty table that has no marker tables, and loads into it", () =>
    Effect.promise(async () => {
      const { client, destination } = database();
      const plain = tableOf(freshName("adopted"), "append");
      const tap = datatap({ destination: destination() });

      await client.command({
        query: `CREATE TABLE \`${plain.name}\` (id Nullable(Int64), v Nullable(String)) ENGINE = MergeTree ORDER BY tuple()`,
      });

      const result = await tap.run(appendTo(plain.name));

      expect(result.resources[0]).toMatchObject({ status: "loaded", rowCount: 2 });
      expect(await readItems(client, plain)).toStrictEqual(rows);
      expect(await markersOf(plain.name)).toHaveLength(1);
    }),
  );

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
    "creates a table and adds a column to it in one transaction, because it looks at what the transaction staged",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const name = freshName("grown");
        const tap = datatap({ destination: destination(), batchSize: 1 });
        const result = await tap.run(
          appendTo(name, [
            { id: 1, v: "a" },
            { id: 2, v: "b", extra: "x" },
            { id: 3, v: "c", extra: "y", more: 1 },
          ]),
        );

        expect(result.resources[0]).toMatchObject({ status: "loaded", rowCount: 3 });
        expect(
          result.resources[0]?.status === "loaded" &&
            result.resources[0].schemaChanges.map(({ kind }) => kind),
        ).toStrictEqual(["create-table", "add-columns", "add-columns"]);
        expect(
          (
            await select(
              client,
              `SELECT name FROM system.columns WHERE database = currentDatabase() AND table = '${name}' ORDER BY position`,
            )
          ).map((row) => row["name"]),
        ).toStrictEqual(expect.arrayContaining(["id", "v", "extra", "more"]));
        expect(
          (await select(client, `SELECT id, extra FROM \`${name}\` ORDER BY id`)).map(
            (row) => row["extra"],
          ),
        ).toStrictEqual([null, "x", "y"]);
        expect(
          (await tableNames(client)).filter((table) =>
            table.startsWith(`_datatap_stage__${name}__`),
          ),
        ).toStrictEqual([]);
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
    "fails and names a column that was dropped from the table, and adds it back when the run empties the table",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const name = freshName("lost");
        const tap = datatap({ destination: destination() });
        const records = [{ id: 1, v: "x", extra: "y" }];

        await tap.run(appendTo(name, records));
        await client.command({ query: `ALTER TABLE \`${name}\` DROP COLUMN extra` });

        expect(await failureOf(tap.run(appendTo(name, records)))).toMatchObject({
          kind: "data",
          cause: { _tag: "DataError", message: expect.stringContaining('"extra"') },
        });
        expect(await select(client, `SELECT count() AS n FROM \`${name}\``)).toStrictEqual([
          { n: "1" },
        ]);

        const result = await tap.run(appendTo(name, records), { fullRefresh: true });

        expect(result.resources[0]).toMatchObject({ status: "loaded" });
        expect(
          (await select(client, `SELECT extra FROM \`${name}\``)).map((row) => row["extra"]),
        ).toStrictEqual(["y"]);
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

  it.effect(
    "loads the whole table again after the table is dropped while an earlier commit is still recorded but not moved",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("dropped"), "append");
        const growing = (count: number) =>
          resource(table.name, {
            write: "append",
            cursor: { field: "id" },
            load: ({ lastValue }) =>
              upstream(count).filter(({ id }) => lastValue === undefined || id > Number(lastValue)),
          });
        const stuck = datatap({
          destination: clickhouse({
            client: intercepting(client, (query, run) =>
              /MOVE PARTITION/.test(query) ? Promise.reject(new Error("move failed")) : run(),
            ),
          }),
        });
        const tap = datatap({ destination: destination() });

        await tap.run(growing(2));
        await tap.run(growing(4));

        expect(await failureOf(stuck.run(growing(6)))).toMatchObject({ kind: "transient" });
        expect(await readItems(client, table)).toStrictEqual(upstream(4));
        expect(
          (await tableNames(client)).filter((name) =>
            name.startsWith(`_datatap_stage__${table.name}__v3__`),
          ),
        ).toHaveLength(1);

        await client.command({ query: `DROP TABLE \`${table.name}\`` });

        const result = await tap.run(growing(7));

        expect(result.resources[0]).toMatchObject({ status: "loaded", rowCount: 7 });
        expect(await readItems(client, table)).toStrictEqual(upstream(7));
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
