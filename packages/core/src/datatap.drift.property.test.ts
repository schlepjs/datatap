import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { shapedResource } from "./checkpoint.test-utils.ts";
import { datatap } from "./datatap.ts";
import { countingLooks, failureOf, storedState, tableRows } from "./drift.test-utils.ts";
import type { LookCounts } from "./drift.test-utils.ts";
import { memory } from "./memory.ts";
import { intBetween } from "./property.test-utils.ts";
import type { ResourceContext } from "./resource.ts";

const Record = Schema.Struct({ id: intBetween(0, 7), cursor: intBetween(0, 12) });

const Scenario = Schema.Struct({
  write: Schema.Literals(["append", "merge", "replace"]),
  incremental: Schema.Boolean,
  records: Schema.Array(Record).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  batchSize: intBetween(1, 4),
});

type Scenario = typeof Scenario.Type;

const orderedByJson = (records: ReadonlyArray<{ readonly id: number; readonly cursor: number }>) =>
  records
    .map(({ id, cursor }) => ({ id, cursor }))
    .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));

const sourceOf = (
  scenario: Scenario,
  hooks: {
    readonly seen?: Array<Pick<ResourceContext, "lastValue" | "resumeFrom">>;
    readonly before?: () => void;
  } = {},
) => {
  const records = scenario.write === "merge" ? lastPerId(scenario.records) : scenario.records;

  return async function* (context: ResourceContext) {
    hooks.seen?.push({ lastValue: context.lastValue, resumeFrom: context.resumeFrom });
    hooks.before?.();

    for (const record of records) {
      if (context.lastValue === undefined || record.cursor >= Number(context.lastValue)) {
        yield { ...record };
      }
    }
  };
};

const lastPerId = (records: Scenario["records"]) => [
  ...new Map(records.map((record) => [record.id, record])).values(),
];

const resourceOf = (scenario: Scenario, load: ReturnType<typeof sourceOf>) =>
  shapedResource(
    {
      write: scenario.write === "merge" ? "merge" : "append",
      incremental: scenario.incremental && scenario.write !== "replace" ? "cursor" : "none",
      replace: scenario.write === "replace",
    },
    load,
  );

const expectedRows = (scenario: Scenario) =>
  orderedByJson(scenario.write === "merge" ? lastPerId(scenario.records) : scenario.records);

describe("a table that changed behind datatap's back", () => {
  it.effect.prop(
    "loads the whole source again, from the beginning, after the table was dropped",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const destination = memory();
        const seen: Array<Pick<ResourceContext, "lastValue" | "resumeFrom">> = [];
        const tap = datatap({ destination, batchSize: scenario.batchSize });
        const items = resourceOf(scenario, sourceOf(scenario, { seen }));

        await tap.run(items);
        destination.dropTable("items");

        const result = await tap.run(items);

        expect(seen[1]).toStrictEqual({ lastValue: undefined, resumeFrom: undefined });
        expect(result.resources[0]).toMatchObject({
          status: "loaded",
          rowCount: expectedRows(scenario).length,
          schemaChanges: [{ kind: "create-table" }],
        });
        expect(tableRows(destination, "items")).toStrictEqual(expectedRows(scenario));
      }),
    { arbitrary: { runs: 100 } },
  );

  it.effect.prop(
    "refuses to write over rows it holds no state for, and leaves the rows and the missing state as they were",
    [Scenario, Schema.Boolean],
    ([scenario, fullRefresh]) =>
      Effect.promise(async () => {
        const destination = memory();
        const tap = datatap({ destination, batchSize: scenario.batchSize });
        const items = resourceOf(scenario, sourceOf(scenario));

        await tap.run(items);

        const before = tableRows(destination, "items");

        destination.dropState("items");

        const error = await failureOf(tap.run(items, { fullRefresh }));

        expect(error.cause).toMatchObject({
          _tag: "DataError",
          resource: "items",
          message: expect.stringContaining("did not create it"),
        });
        expect(error.retryable).toBe(false);
        expect(error.hint).toContain("Drop the table");
        expect(await storedState(destination, "items")).toBeUndefined();
        expect(tableRows(destination, "items")).toStrictEqual(before);
      }),
    { arbitrary: { runs: 100 } },
  );

  it.effect.prop(
    "stops a run with a retryable error and writes nothing when the table vanishes between the hint and the claim of a run that resumes from its cursor, and the next run loads everything",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const destination = memory();
        const tap = datatap({ destination, batchSize: scenario.batchSize });
        const quiet = resourceOf(
          {
            ...scenario,
            write: scenario.write === "merge" ? "merge" : "append",
            incremental: true,
          },
          sourceOf(scenario),
        );
        const dropping = resourceOf(
          {
            ...scenario,
            write: scenario.write === "merge" ? "merge" : "append",
            incremental: true,
          },
          sourceOf(scenario, { before: () => destination.dropTable("items") }),
        );

        await tap.run(quiet);

        const before = await storedState(destination, "items");
        const error = await failureOf(tap.run(dropping));

        expect(error.kind).toBe("transient");
        expect(error.retryable).toBe(true);
        expect(error.cause).toMatchObject({ _tag: "DestinationError" });
        expect(destination.tables()).toStrictEqual([]);
        expect(await storedState(destination, "items")).toStrictEqual(before);

        await tap.run(quiet);

        expect(tableRows(destination, "items")).toStrictEqual(
          expectedRows({ ...scenario, write: scenario.write === "merge" ? "merge" : "append" }),
        );
      }),
    { arbitrary: { runs: 100 } },
  );

  it.effect.prop(
    "loads a run that does not resume from anything when the table vanishes between the hint and the claim",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const destination = memory();
        const tap = datatap({ destination, batchSize: scenario.batchSize });
        const plain = { ...scenario, incremental: false };

        await tap.run(resourceOf(plain, sourceOf(plain)));

        const result = await tap.run(
          resourceOf(plain, sourceOf(plain, { before: () => destination.dropTable("items") })),
        );

        expect(result.resources[0]).toMatchObject({ status: "loaded" });
        expect(tableRows(destination, "items")).toStrictEqual(expectedRows(plain));
      }),
    { arbitrary: { runs: 100 } },
  );

  it.effect.prop(
    "observes the table once on the connection and once at the claim, and never asks for rows, when an unchanged resource runs again",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const counts: LookCounts = { connectionObserves: 0, transactionObserves: 0, hasRows: 0 };
        const tap = datatap({
          destination: countingLooks(memory(), counts),
          batchSize: scenario.batchSize,
        });
        const incremental = scenario.incremental && scenario.write !== "replace";

        await tap.run(resourceOf(scenario, sourceOf(scenario)));

        counts.connectionObserves = 0;
        counts.transactionObserves = 0;
        counts.hasRows = 0;

        const second = await tap.run(
          resourceOf(scenario, sourceOf(incremental ? scenario : { ...scenario, records: [] })),
        );

        expect(second.resources[0]).toMatchObject({ status: "loaded", schemaChanges: [] });
        expect(counts).toStrictEqual({ connectionObserves: 1, transactionObserves: 1, hasRows: 0 });
      }),
    { arbitrary: { runs: 100 } },
  );
});
