import { datatap, resource } from "@datatap/core";
import type { TableSchema } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { BACKENDS } from "./backends.test-utils.ts";
import { filesystem } from "./filesystem.ts";
import { manifestOf, readTable } from "./filesystem.test-utils.ts";
import { outcome, signalingClaim } from "./overlap.test-utils.ts";
import { listAll } from "./storage.test-utils.ts";
import type { Storage } from "./storage.ts";

const Item = Schema.Struct({
  id: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
  value: Schema.Literals(["a", "b", "c"]),
});

type Item = typeof Item.Type;

const Scenario = Schema.Struct({
  write: Schema.Literals(["append", "replace", "merge"]),
  seed: Schema.Array(Item),
  held: Schema.NonEmptyArray(Item),
  other: Schema.NonEmptyArray(Item),
});

type Scenario = typeof Scenario.Type;

const items = (
  write: TableSchema["writeDisposition"],
  load: () => AsyncIterable<Item> | ReadonlyArray<Item>,
) =>
  write === "merge"
    ? resource("items", { write, primaryKey: "id", load })
    : resource("items", { write, load });

const lastPerId = (rows: ReadonlyArray<Item>) => [
  ...new Map(rows.map((row) => [row.id, row])).values(),
];

const expectedRows = ({ write, seed, other }: Scenario) => {
  switch (write) {
    case "append":
      return [...seed, ...other];
    case "replace":
      return [...other];
    case "merge":
      return lastPerId([...seed, ...other]);
  }
};

type StoredRow = Readonly<Record<string, string | number | boolean | null>>;

const sorted = (rows: ReadonlyArray<StoredRow>) =>
  rows.toSorted(
    (left, right) =>
      Number(left["id"]) - Number(right["id"]) ||
      String(left["value"]).localeCompare(String(right["value"])),
  );

const tap = (target: Storage, batchSize?: number) =>
  datatap({ destination: filesystem({ storage: target, format: "jsonl" }), batchSize });

const runOverlap = async (storage: Storage, scenario: Scenario) => {
  await tap(storage).run(items(scenario.write, () => scenario.seed.map((row) => ({ ...row }))));

  const claimed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = outcome(
    tap(signalingClaim(storage, "items", claimed), 1).run(
      items(scenario.write, async function* () {
        yield* scenario.held.map((row) => ({ ...row }));
        await release.promise;
      }),
    ),
  );

  await claimed.promise;
  const second = await outcome(
    tap(storage).run(items(scenario.write, () => scenario.other.map((row) => ({ ...row })))),
  );
  release.resolve();

  return {
    first: (await first).split(":")[0],
    second,
    rows: sorted(await readTable(storage, "items", "jsonl")),
    files: (await listAll(storage.list("items/"))).map((object) => object.key).toSorted(),
    manifest: (await manifestOf(storage, "items"))?.files.toSorted() ?? [],
  };
};

describe.each(BACKENDS)("overlapping runs on $name", (backend) => {
  it.effect.prop(
    "commit only the run that commits first, and leave only the files its state lists",
    [Scenario],
    ([scenario]) =>
      Effect.gen(function* () {
        const storage = yield* backend.open;
        const { manifest, ...stored } = yield* Effect.promise(() => runOverlap(storage, scenario));

        expect(stored).toStrictEqual({
          first: "transient",
          second: "committed",
          rows: sorted(expectedRows(scenario).map(({ id, value }) => ({ id, value }))),
          files: manifest,
        });
      }).pipe(Effect.scoped),
    { arbitrary: { runs: backend.runs.overlap } },
  );
});

const Interleaving = Schema.Struct({
  write: Schema.Literals(["append", "replace", "merge"]),
  point: Schema.Literals(["before-write", "after-write", "ambiguous-write", "lost-write"]),
  seed: Schema.Array(Item),
  first: Schema.NonEmptyArray(Item),
  other: Schema.NonEmptyArray(Item),
});

type Interleaving = typeof Interleaving.Type;

const applied = (
  write: Interleaving["write"],
  rows: ReadonlyArray<Item>,
  batch: ReadonlyArray<Item>,
) => {
  switch (write) {
    case "append":
      return [...rows, ...batch];
    case "replace":
      return [...batch];
    case "merge":
      return lastPerId([...rows, ...batch]);
  }
};

const interleaved = (
  inner: Storage,
  point: Interleaving["point"],
  other: () => Promise<void>,
): Storage => {
  let pending = true;
  const once = async () => {
    if (pending) {
      pending = false;
      await other();
    }
  };

  switch (point) {
    case "before-write":
      return {
        ...inner,
        write: async (key, body, condition) => {
          await once();
          await inner.write(key, body, condition);
        },
      };
    case "after-write":
      return {
        ...inner,
        async *list(prefix) {
          await once();
          yield* inner.list(prefix);
        },
      };
    case "ambiguous-write":
      return {
        ...inner,
        write: async (key, body, condition) => {
          await inner.write(key, body, condition);
          await once();
          throw new Error("connection reset after the state was written");
        },
      };
    case "lost-write":
      return {
        ...inner,
        write: async () => {
          await once();
          throw new Error("connection reset before the state was written");
        },
      };
  }
};

const idsOf = (rows: ReadonlyArray<Item>) => new Set(rows.map((row) => row.id));

const untouchedBy = (kept: ReadonlySet<number>, other: ReadonlySet<number>) =>
  kept.size > 0 && [...kept].every((id) => !other.has(id));

const firstFileSurvives = ({ write, seed, first, other }: Interleaving) => {
  if (write !== "merge") {
    return write === "append";
  }

  const firstIds = idsOf(first);
  const otherIds = idsOf(other);
  const seedIds = idsOf(seed);
  const rewrittenSeed = new Set([...seedIds].filter((id) => !firstIds.has(id)));

  return (
    untouchedBy(firstIds, otherIds) ||
    (rewrittenSeed.size < seedIds.size && untouchedBy(rewrittenSeed, otherIds))
  );
};

const reportedFirst = (scenario: Interleaving) => {
  switch (scenario.point) {
    case "before-write":
      return "transient";
    case "after-write":
      return "committed";
    case "lost-write":
      return "unknown";
    case "ambiguous-write":
      return firstFileSurvives(scenario) ? "committed" : "unknown";
  }
};

const expectedInterleaving = (scenario: Interleaving) => {
  const { write, point, seed, first, other } = scenario;
  const firstCommits = point === "after-write" || point === "ambiguous-write";
  const base = firstCommits ? applied(write, seed, first) : seed;

  return {
    first: reportedFirst(scenario),
    second: "committed",
    rows: sorted(applied(write, base, other).map(({ id, value }) => ({ id, value }))),
  };
};

const cleaningTap = (target: Storage) =>
  datatap({
    destination: filesystem({ storage: target, format: "jsonl", orphanCleanup: { minAgeMs: 0 } }),
  });

const runInterleaving = async (storage: Storage, scenario: Interleaving) => {
  const load = (rows: ReadonlyArray<Item>) =>
    items(scenario.write, () => rows.map((row) => ({ ...row })));
  await cleaningTap(storage).run(load(scenario.seed));

  let second = "not run";
  const first = await outcome(
    cleaningTap(
      interleaved(storage, scenario.point, async () => {
        second = await outcome(cleaningTap(storage).run(load(scenario.other)));
      }),
    ).run(load(scenario.first)),
  );

  return {
    first: first.split(":")[0],
    second,
    rows: sorted(await readTable(storage, "items", "jsonl")),
    files: (await listAll(storage.list("items/"))).map((object) => object.key).toSorted(),
    manifest: (await manifestOf(storage, "items"))?.files.toSorted() ?? [],
  };
};

describe.each(BACKENDS)("a run that commits inside another run's commit on $name", (backend) => {
  it.effect.prop(
    "keeps every file the final state lists, and only those, with each run's rows",
    [Interleaving],
    ([scenario]) =>
      Effect.gen(function* () {
        const storage = yield* backend.open;
        const { manifest, ...stored } = yield* Effect.promise(() =>
          runInterleaving(storage, scenario),
        );

        expect(stored).toStrictEqual({ ...expectedInterleaving(scenario), files: manifest });
      }).pipe(Effect.scoped),
    { arbitrary: { runs: backend.runs.overlap } },
  );
});
