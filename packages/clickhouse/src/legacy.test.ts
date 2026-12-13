import { datatap, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { freshName, tableNames, useDatabase } from "./clickhouse.test-utils.ts";
import { createMarker } from "./marker.ts";
import { markerName } from "./names.ts";
import { readItems, settled, signal, tableOf } from "./transactions.test-utils.ts";

describe("a merge table created before it could hold deleted rows", () => {
  const database = useDatabase();

  it.effect(
    "still takes upserts, and refuses a delete with a data failure that names the fix and leaves the table alone",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("legacy"), "merge");

        await client.command({
          query: `CREATE TABLE \`${table.name}\` (id Int64, v Nullable(String)) ENGINE = ReplacingMergeTree ORDER BY (id)`,
        });
        await client.command({
          query: `INSERT INTO \`${table.name}\` VALUES (1, 'old'), (2, 'kept')`,
        });
        await client.command({
          query: createMarker(markerName(table.name, 1), { state: "seed" }),
        });

        const connection = await destination().connect();
        const upserting = await connection.begin();

        await upserting.claim(table.name, signal);
        await upserting.upsert(table, [{ id: 1, v: "new" }]);
        await upserting.writeState(table.name, "upserted");
        await upserting.commit(signal);

        expect(await readItems(client, table)).toStrictEqual([
          { id: 1, v: "new" },
          { id: 2, v: "kept" },
        ]);

        const deleting = await connection.begin();

        await deleting.claim(table.name, signal);

        const outcome = await settled(deleting.delete?.(table, [{ id: 2 }]) ?? Promise.resolve());

        await deleting.rollback();
        await connection.close();

        expect(outcome).toMatchObject({
          _tag: "DeleteNeedsVersionedTable",
          kind: "data",
          hint: expect.stringContaining("fullRefresh: true"),
        });
        expect(await readItems(client, table)).toStrictEqual([
          { id: 1, v: "new" },
          { id: 2, v: "kept" },
        ]);
        expect(
          (await tableNames(client)).filter((name) => name.startsWith("_datatap_stage__")),
        ).toStrictEqual([]);
      }),
  );

  it.effect(
    "refuses a delete when the stage that creates the table is versioned and the empty older table it adopts is not",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("adopted"), "merge");

        await client.command({
          query: `CREATE TABLE \`${table.name}\` (id Int64, v Nullable(String)) ENGINE = ReplacingMergeTree ORDER BY (id)`,
        });

        const connection = await destination().connect();
        const deleting = await connection.begin();

        await deleting.claim(table.name, signal);
        await deleting.applySchemaChanges([{ kind: "create-table", table }]);

        const outcome = await settled(deleting.delete?.(table, [{ id: 2 }]) ?? Promise.resolve());

        await deleting.rollback();
        await connection.close();

        expect(outcome).toMatchObject({ _tag: "DeleteNeedsVersionedTable", kind: "data" });
        expect(
          (await tableNames(client)).filter((name) => name.startsWith("_datatap_stage__")),
        ).toStrictEqual([]);
      }),
  );

  it.effect(
    "refuses a delete with a hint to run once with fullRefresh, and after that run deletes reach the table",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("rebuilt"), "merge");
        const tap = datatap({ destination: destination() });
        const items = (records: ReadonlyArray<{ id: number; v: string; gone: boolean }>) =>
          resource(table.name, {
            write: "merge",
            primaryKey: "id",
            deleted: (record: { readonly gone: boolean }) => record.gone,
            load: () => records,
          });

        await tap.run(
          items([
            { id: 1, v: "a", gone: false },
            { id: 2, v: "a", gone: false },
          ]),
        );
        await client.command({
          query: `CREATE OR REPLACE TABLE \`${table.name}\` ENGINE = ReplacingMergeTree ORDER BY (id) AS SELECT * EXCEPT (_datatap_version, _datatap_deleted) FROM \`${table.name}\``,
        });

        const refused = await tap.run(items([{ id: 2, v: "a", gone: true }])).then(
          () => undefined,
          (error: unknown) => error,
        );

        expect(refused).toMatchObject({
          kind: "data",
          hint: expect.stringContaining("fullRefresh: true"),
        });

        await tap.run(
          items([
            { id: 1, v: "b", gone: false },
            { id: 2, v: "b", gone: false },
            { id: 3, v: "b", gone: false },
            { id: 4, v: "b", gone: true },
          ]),
          { fullRefresh: true },
        );
        await tap.run(items([{ id: 2, v: "b", gone: true }]));

        expect(await readItems(client, table)).toStrictEqual([
          { id: 1, v: "b" },
          { id: 3, v: "b" },
        ]);
      }),
  );
});
