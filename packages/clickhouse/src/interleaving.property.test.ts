import type { CommandResult } from "@clickhouse/client";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { freshName, intercepting, tableNames, useDatabase, when } from "./clickhouse.test-utils.ts";
import { clickhouse } from "./clickhouse.ts";
import { markerName } from "./names.ts";
import {
  Batches,
  commitRound,
  folded,
  readItems,
  settled,
  signal,
  sorted,
  stageWrites,
  tableOf,
} from "./transactions.test-utils.ts";
import type { Item, Write } from "./transactions.test-utils.ts";

const WriteMode = Schema.Literals(["append", "merge", "replace"]);

const casOf = (table: string) => new RegExp(`^CREATE TABLE .${markerName(table, 2)}.`);

const stagesOf = async (client: Parameters<typeof tableNames>[0], table: string) =>
  (await tableNames(client)).filter((name) => name.startsWith(`_datatap_stage__${table}__`));

const hasStage = (write: Write, batches: ReadonlyArray<unknown>) =>
  write === "replace" || batches.length > 0;

const Interleaving = Schema.Struct({
  write: WriteMode,
  seed: Batches,
  first: Batches,
  second: Batches,
  point: Schema.Literals(["after-marker", "before-apply"]),
});

describe("a run that commits inside another run's commit", () => {
  const database = useDatabase();

  it.effect.prop(
    "fails as transient once a later commit exists, and otherwise finishes the commit that was already applied",
    [Interleaving],
    ([{ write, seed, first, second, point }]) =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("inter"), write);
        const other = async () => commitRound(destination(), table, true, second, "second");
        const interleave =
          point === "after-marker"
            ? when(casOf(table.name), async (run) => {
                const result = await run();

                await other();

                return result;
              })
            : when(/PARTITION/, async (run) => {
                await other();

                return run();
              });

        await commitRound(destination(), table, false, seed, "seed");

        const connection = await clickhouse({ client: intercepting(client, interleave) }).connect();
        const staged = await stageWrites(connection, table, true, first, "first");
        const outcome = await settled(staged.transaction.commit(signal));
        const interleaved = point === "after-marker" || hasStage(write, first);
        const afterFirst = folded(write, folded(write, [], seed), first);

        expect(outcome).toStrictEqual(
          point === "after-marker"
            ? expect.objectContaining({ _tag: "StateConflict", kind: "transient" })
            : "committed",
        );
        expect(await connection.readState(table.name, signal)).toBe(
          interleaved ? "second" : "first",
        );
        expect(await readItems(client, table)).toStrictEqual(
          sorted(interleaved ? folded(write, afterFirst, second) : afterFirst),
        );
        expect(await stagesOf(client, table.name)).toStrictEqual([]);
        await connection.close();
      }),
    { arbitrary: { runs: 8 } },
  );
});

const Fault = Schema.Struct({ write: WriteMode, seed: Batches, first: Batches });

const moves = /PARTITION/;

const failure = () => new Error("move failed");

interface MoveFault {
  readonly name: string;
  readonly inject: (attempt: number, run: () => Promise<CommandResult>) => Promise<CommandResult>;
  readonly fails: (write: Write, rows: number) => boolean;
  readonly visible: (
    fails: boolean,
    before: ReadonlyArray<Item>,
    after: ReadonlyArray<Item>,
  ) => ReadonlyArray<Item>;
}

const MOVE_FAULTS: ReadonlyArray<MoveFault> = [
  {
    name: "that always fails",
    inject: () => Promise.reject(failure()),
    fails: (write, rows) => write === "replace" || rows > 0,
    visible: (fails, before, after) => (fails ? before : after),
  },
  {
    name: "that lands and then reports a failure",
    inject: async (_, run) => {
      await run();

      throw failure();
    },
    fails: (write) => write === "replace",
    visible: (_, __, after) => after,
  },
  {
    name: "that fails twice before it works",
    inject: (attempt, run) => (attempt <= 2 ? Promise.reject(failure()) : run()),
    fails: () => false,
    visible: (_, __, after) => after,
  },
];

describe.each(MOVE_FAULTS)("a commit whose move into the table $name", (moveFault) => {
  const database = useDatabase();

  it.effect.prop(
    "retries the move, records the commit, and leaves the next run to finish what the move did not",
    [Fault],
    ([{ write, seed, first }]) =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("move"), write);
        let attempts = 0;

        await commitRound(destination(), table, false, seed, "seed");

        const connection = await clickhouse({
          client: intercepting(client, (query, run) => {
            if (!moves.test(query)) {
              return run();
            }

            attempts += 1;

            return moveFault.inject(attempts, run);
          }),
        }).connect();
        const staged = await stageWrites(connection, table, true, first, "first");
        const outcome = await settled(staged.transaction.commit(signal));
        const fails = moveFault.fails(write, first.flat().length);
        const before = folded(write, [], seed);
        const after = folded(write, before, first);

        expect(outcome).toStrictEqual(
          fails
            ? expect.objectContaining({ _tag: "CommitNotApplied", kind: "transient" })
            : "committed",
        );
        expect(await connection.readState(table.name, signal)).toBe("first");
        expect(await readItems(client, table)).toStrictEqual(
          sorted(moveFault.visible(fails, before, after)),
        );

        const next = await destination().connect();
        const settler = await next.begin();

        await settler.claim(table.name, signal);
        await settler.rollback();
        await next.close();
        await connection.close();

        expect(await readItems(client, table)).toStrictEqual(sorted(after));
        expect(await stagesOf(client, table.name)).toStrictEqual([]);
      }),
    { arbitrary: { runs: 6 } },
  );
});

describe("a commit whose stage drop fails after its move", () => {
  const database = useDatabase();

  it.effect.prop(
    "still reports the commit, and the next run drops the stage it left",
    [Fault],
    ([{ write, seed, first }]) =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("drop"), write);
        const dropFails = when(
          new RegExp(`^DROP TABLE IF EXISTS ._datatap_stage__${table.name}__v`),
          () => Promise.reject(new Error("drop failed")),
        );
        let moved = false;

        await commitRound(destination(), table, false, seed, "seed");

        const connection = await clickhouse({
          client: intercepting(client, (query, run) => {
            moved ||= moves.test(query);

            return moved ? dropFails(query, run) : run();
          }),
        }).connect();
        const staged = await stageWrites(connection, table, true, first, "first");
        const outcome = await settled(staged.transaction.commit(signal));
        const after = folded(write, folded(write, [], seed), first);

        expect(outcome).toBe("committed");
        expect(await connection.readState(table.name, signal)).toBe("first");
        expect(await readItems(client, table)).toStrictEqual(sorted(after));
        expect((await stagesOf(client, table.name)).length).toBe(hasStage(write, first) ? 1 : 0);

        const next = await destination().connect();
        const settler = await next.begin();

        await settler.claim(table.name, signal);
        await settler.rollback();
        await next.close();
        await connection.close();

        expect(await readItems(client, table)).toStrictEqual(sorted(after));
        expect(await stagesOf(client, table.name)).toStrictEqual([]);
      }),
    { arbitrary: { runs: 6 } },
  );
});

const Ambiguity = Schema.Struct({
  write: WriteMode,
  seed: Batches,
  first: Batches,
  lands: Schema.Boolean,
});

describe("a commit whose state write gets no answer", () => {
  const database = useDatabase();

  it.effect.prop(
    "keeps its stage, so the next run applies the commit if it landed and the stage is dropped later if it did not",
    [Ambiguity],
    ([{ write, seed, first, lands }]) =>
      Effect.promise(async () => {
        const { client, destination } = database();
        const table = tableOf(freshName("ambiguous"), write);
        const plain = destination();

        await commitRound(plain, table, false, seed, "seed");

        const connection = await clickhouse({
          client: intercepting(
            client,
            when(casOf(table.name), async (run) => {
              if (lands) {
                await run();
              }

              throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
            }),
          ),
        }).connect();
        const staged = await stageWrites(connection, table, true, first, "first");
        const outcome = await settled(staged.transaction.commit(signal));
        const before = folded(write, [], seed);
        const after = folded(write, before, first);

        await staged.transaction.rollback();

        expect(outcome).toMatchObject({ message: "connection reset" });
        expect((await stagesOf(client, table.name)).length).toBe(hasStage(write, first) ? 1 : 0);
        expect(await readItems(client, table)).toStrictEqual(sorted(before));

        await commitRound(plain, table, true, [], "after");
        await commitRound(plain, table, true, [], "last");
        await connection.close();

        expect(await stagesOf(client, table.name)).toStrictEqual([]);
        expect(await readItems(client, table)).toStrictEqual(
          sorted(write === "replace" ? [] : lands ? after : before),
        );
      }),
    { arbitrary: { runs: 8 } },
  );
});
