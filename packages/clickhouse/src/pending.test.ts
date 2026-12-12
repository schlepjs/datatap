import type { CommandParams, QueryParams } from "@clickhouse/client";
import { datatap, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { freshName, intercepting, tableNames, useDatabase, when } from "./clickhouse.test-utils.ts";
import { clickhouse } from "./clickhouse.ts";
import { createMarker } from "./marker.ts";
import { markerName } from "./names.ts";
import { commitRound, readItems, signal, stageWrites, tableOf } from "./transactions.test-utils.ts";

const upstream = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: index + 1, v: `v${index + 1}` }));

const growing = (name: string, count: number) =>
  resource(name, {
    write: "append",
    cursor: { field: "id" },
    load: ({ lastValue }) =>
      upstream(count).filter(({ id }) => lastValue === undefined || id > Number(lastValue)),
  });

const failureOf = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );

const casOf = (table: string, version: number) =>
  new RegExp(`^CREATE TABLE .${markerName(table, version)}.`);

describe("a table that is dropped while a recorded commit has not been moved", () => {
  const database = useDatabase();

  const objectsOf = async (name: string) =>
    (await tableNames(database().client)).filter(
      (table) =>
        table.startsWith(`_datatap_state__${name}__v`) ||
        table.startsWith(`_datatap_stage__${name}__v`),
    );

  const dropTable = (name: string) =>
    database().client.command({ query: `DROP TABLE \`${name}\`` });

  const stuckAt = (name: string, version: number) => {
    const { client } = database();

    return datatap({
      destination: clickhouse({
        client: intercepting(client, (query, run) =>
          /MOVE PARTITION/.test(query) && query.includes(`__v${version}__`)
            ? Promise.reject(new Error("move failed"))
            : run(),
        ),
      }),
    }).run(growing(name, 6));
  };

  const recordCommit = async (name: string, version: number, truncate: boolean, state: string) => {
    const { client, destination } = database();
    const connection = await destination().connect();
    const table = tableOf(name, truncate ? "replace" : "append");
    await stageWrites(connection, table, true, [[{ id: 2, v: "b" }]], state);

    const stage = (await tableNames(client)).find((candidate) =>
      candidate.startsWith(`_datatap_stage__${name}__v${version}__`),
    );

    await connection.close();

    return stage ?? "";
  };

  it.effect(
    "loads the whole table again after the drop, with the commit still recorded but not moved",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("dropped"), "append");
        const tap = datatap({ destination: destination() });

        await tap.run(growing(table.name, 2));
        await tap.run(growing(table.name, 4));

        expect(await failureOf(stuckAt(table.name, 3))).toMatchObject({ kind: "transient" });
        expect(await readItems(client, table)).toStrictEqual(upstream(4));
        expect(
          (await objectsOf(table.name)).filter((name) => name.includes("_datatap_stage__")),
        ).toHaveLength(1);

        await dropTable(table.name);

        const result = await tap.run(growing(table.name, 7));

        expect(result.resources[0]).toMatchObject({ status: "loaded", rowCount: 7 });
        expect(await readItems(client, table)).toStrictEqual(upstream(7));
        expect(
          (await objectsOf(table.name)).filter((name) => name.includes("_datatap_stage__")),
        ).toStrictEqual([]);
      }),
  );

  it.effect(
    "stops with a transient error when the drop lands between the run's look at the table and its claim, and the next run loads everything",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("raced"), "append");
        const tap = datatap({ destination: destination() });
        let listings = 0;
        const racing = {
          command: (params: CommandParams) => client.command(params),
          query: async (params: QueryParams) => {
            if (params.query.includes("startsWith(name, {marker:String})")) {
              listings += 1;

              if (listings === 3) {
                await dropTable(table.name);
              }
            }

            return client.query(params);
          },
        };

        await tap.run(growing(table.name, 2));
        await tap.run(growing(table.name, 4));
        await failureOf(stuckAt(table.name, 3));

        const failure = await failureOf(
          datatap({ destination: clickhouse({ client: racing }) }).run(growing(table.name, 7)),
        );

        expect(failure).toMatchObject({ kind: "transient", retryable: true });
        expect(await tableNames(client)).not.toContain(table.name);

        const result = await tap.run(growing(table.name, 7));

        expect(result.resources[0]).toMatchObject({ status: "loaded", rowCount: 7 });
        expect(await readItems(client, table)).toStrictEqual(upstream(7));
      }),
  );

  it.effect(
    "does not create an empty table from a first commit that was already moved and whose stage was left behind",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("moved"), "append");
        const tap = datatap({ destination: destination() });
        const leftBehind = when(
          new RegExp(`^DROP TABLE IF EXISTS ._datatap_stage__${table.name}__v1__`),
          () => Promise.reject(new Error("drop failed")),
        );

        const first = await datatap({
          destination: clickhouse({ client: intercepting(client, leftBehind) }),
        }).run(growing(table.name, 2));

        expect(first.resources[0]).toMatchObject({ status: "loaded", rowCount: 2 });
        expect(
          (await objectsOf(table.name)).filter((name) => name.includes("_datatap_stage__")),
        ).toHaveLength(1);

        await dropTable(table.name);

        const result = await tap.run(growing(table.name, 4));

        expect(result.resources[0]).toMatchObject({ status: "loaded", rowCount: 4 });
        expect(await readItems(client, table)).toStrictEqual(upstream(4));
      }),
  );

  it.effect(
    "fails a commit whose table was dropped after its stage was copied from it, and the next run loads the whole table",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("vanished"), "append");
        const tap = datatap({ destination: destination() });
        const dropsAtMarker = intercepting(
          client,
          when(casOf(table.name, 3), async (run) => {
            await dropTable(table.name);

            return run();
          }),
        );

        await tap.run(growing(table.name, 2));
        await tap.run(growing(table.name, 4));

        const failure = await failureOf(
          datatap({ destination: clickhouse({ client: dropsAtMarker }) }).run(
            growing(table.name, 6),
          ),
        );

        expect(failure).toMatchObject({ kind: "transient" });
        expect(await tableNames(client)).not.toContain(table.name);

        const result = await tap.run(growing(table.name, 7));

        expect(result.resources[0]).toMatchObject({ status: "loaded", rowCount: 7 });
        expect(await readItems(client, table)).toStrictEqual(upstream(7));
      }),
  );

  it.effect(
    "finishes a replace whose table was dropped before its commit, because its stage holds the whole table",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("swapped"), "replace");
        const replacing = (rows: ReadonlyArray<{ id: number; v: string }>) =>
          resource(table.name, { write: "replace", load: () => rows });
        const dropsAtMarker = intercepting(
          client,
          when(casOf(table.name, 2), async (run) => {
            await dropTable(table.name);

            return run();
          }),
        );

        await datatap({ destination: destination() }).run(replacing([{ id: 1, v: "a" }]));

        const result = await datatap({ destination: clickhouse({ client: dropsAtMarker }) }).run(
          replacing([{ id: 2, v: "b" }]),
        );

        expect(result.resources[0]).toMatchObject({ status: "loaded", rowCount: 1 });
        expect(await readItems(client, table)).toStrictEqual([{ id: 2, v: "b" }]);
      }),
  );

  it.effect(
    "applies a recorded replace to a table that was dropped, and drops a recorded append, keeping the newest marker and the state",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const appended = tableOf(freshName("appended"), "append");
        const replaced = tableOf(freshName("replaced"), "replace");

        for (const [table, truncate] of [
          [appended, false],
          [replaced, true],
        ] as const) {
          await commitRound(destination(), table, false, [[{ id: 1, v: "a" }]], "first");

          const stage = await recordCommit(table.name, 2, truncate, "second");

          await client.command({
            query: createMarker(markerName(table.name, 2), {
              state: "second",
              pending: { stage, truncate },
            }),
          });
          await dropTable(table.name);

          const connection = await destination().connect();
          const claiming = await connection.begin();

          expect(await claiming.claim(table.name, signal)).toBe("second");
          await claiming.rollback();
          await connection.close();
        }

        expect(await objectsOf(appended.name)).toStrictEqual([markerName(appended.name, 2)]);
        expect(await tableNames(client)).not.toContain(appended.name);
        expect(await objectsOf(replaced.name)).toStrictEqual([markerName(replaced.name, 2)]);
        expect(await readItems(client, replaced)).toStrictEqual([{ id: 2, v: "b" }]);
      }),
  );

  it.effect(
    "applies a recorded commit while the stages of other runs are listed as well, and drops all of them",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("crowded"), "append");

        await commitRound(destination(), table, false, [[{ id: 1, v: "a" }]], "first");

        const connection = await destination().connect();

        await stageWrites(connection, table, true, [[{ id: 2, v: "b" }]], "second");
        await stageWrites(connection, table, true, [[{ id: 3, v: "c" }]], "other");

        const stages = (await tableNames(client)).filter((name) =>
          name.startsWith(`_datatap_stage__${table.name}__v2__`),
        );

        expect(stages).toHaveLength(2);

        const [recorded = ""] = stages;

        await client.command({
          query: createMarker(markerName(table.name, 2), {
            state: "second",
            pending: { stage: recorded, truncate: false },
          }),
        });

        const claiming = await connection.begin();

        expect(await claiming.claim(table.name, signal)).toBe("second");
        await claiming.rollback();
        await connection.close();

        const stored = await readItems(client, table);

        expect(stored).toHaveLength(2);
        expect(stored[0]).toStrictEqual({ id: 1, v: "a" });
        expect(await objectsOf(table.name)).toStrictEqual([markerName(table.name, 2)]);
      }),
  );

  it.effect(
    "keeps every older marker while it cannot drop the stage it skipped, so a later claim still sees that the commit is not the first",
    () =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("sticky"), "append");

        await commitRound(destination(), table, false, [[{ id: 1, v: "a" }]], "first");

        const stage = await recordCommit(table.name, 2, false, "second");

        await client.command({
          query: createMarker(markerName(table.name, 2), {
            state: "second",
            pending: { stage, truncate: false },
          }),
        });
        await dropTable(table.name);

        const refusing = await clickhouse({
          client: intercepting(client, (query, run) =>
            query.startsWith("DROP TABLE") && query.includes(stage)
              ? Promise.reject(new Error("drop failed"))
              : run(),
          ),
        }).connect();
        const stuck = await refusing.begin();

        expect(await failureOf(stuck.claim(table.name, signal))).toMatchObject({
          message: "drop failed",
        });
        await refusing.close();

        expect(await objectsOf(table.name)).toStrictEqual(
          [markerName(table.name, 1), markerName(table.name, 2), stage].toSorted(),
        );

        const connection = await destination().connect();
        const claiming = await connection.begin();

        expect(await claiming.claim(table.name, signal)).toBe("second");
        await claiming.rollback();
        await connection.close();

        expect(await objectsOf(table.name)).toStrictEqual([markerName(table.name, 2)]);
        expect(await tableNames(client)).not.toContain(table.name);
      }),
  );
});
