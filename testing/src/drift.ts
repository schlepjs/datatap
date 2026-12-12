import { datatap, resource, RunError } from "@datatap/core";
import type { ResourceContext } from "@datatap/core";
import { expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { withHarness } from "./harness.ts";
import type { DestinationContract, DestinationHarness } from "./harness.ts";

type Write = "append" | "replace" | "merge";

const Scenario = Schema.Struct({
  write: Schema.Literals(["append", "replace", "merge"]),
  incremental: Schema.Boolean,
  ids: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 9 }))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(5),
  ),
});

type Scenario = typeof Scenario.Type;

interface Source {
  readonly rows: ReadonlyArray<{ readonly id: number; readonly v: number }>;
  readonly before?: () => Promise<void>;
}

const rowsOf = (ids: ReadonlyArray<number>) =>
  [...new Set(ids)].toSorted((left, right) => left - right).map((id) => ({ id, v: id * 10 }));

const itemsResource = (write: Write, incremental: boolean, key: "id" | "v", source: Source) => {
  const options = {
    cursor: incremental && write !== "replace" ? { field: "id" as const } : undefined,
    async *load({ lastValue }: ResourceContext) {
      await source.before?.();

      for (const row of source.rows) {
        if (lastValue === undefined || row.id >= Number(lastValue)) {
          yield { ...row };
        }
      }
    },
  };

  switch (write) {
    case "merge":
      return resource("items", { ...options, write, primaryKey: key });
    case "replace":
      return resource("items", { ...options, write });
    case "append":
      return resource("items", { ...options, write });
  }
};

const stored = async (harness: DestinationHarness) =>
  (await harness.readRows("items"))
    .map((row) => ({ id: Number(row["id"]), v: Number(row["v"]) }))
    .toSorted((left, right) => left.id - right.id);

const failureOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error_: unknown) => error_,
  );

  if (!(error instanceof RunError)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return error;
};

const hooksOf = (harness: DestinationHarness) => {
  const { dropTable, dropState } = harness;

  if (dropTable === undefined || dropState === undefined) {
    throw new Error(
      "A destination that supports drift must give its harness dropTable and dropState.",
    );
  }

  return { dropTable, dropState };
};

export const describeDriftCases = (contract: DestinationContract, runs: number) => {
  const writeOf = (scenario: Scenario): Write =>
    scenario.write === "merge" && !contract.supportsMerge ? "append" : scenario.write;
  const cursorWriteOf = (scenario: Scenario): Write =>
    writeOf(scenario) === "replace" ? "append" : writeOf(scenario);

  it.effect.prop(
    "loads everything again from the beginning after the table was dropped, and lets a merge table change its primary key",
    [Scenario],
    ([scenario]) =>
      withHarness(contract.create, async (harness) => {
        const { dropTable } = hooksOf(harness);
        const write = writeOf(scenario);
        const rows = rowsOf(scenario.ids);
        const tap = datatap({ destination: harness.destination });

        await tap.run(itemsResource(write, scenario.incremental, "id", { rows }));
        await dropTable("items");
        await tap.run(itemsResource(write, scenario.incremental, "v", { rows }));

        expect(await stored(harness)).toStrictEqual(rows);
      }),
    { arbitrary: { runs } },
  );

  it.effect.prop(
    "refuses to write over rows it holds no state for",
    [Scenario],
    ([scenario]) =>
      withHarness(contract.create, async (harness) => {
        const { dropState } = hooksOf(harness);
        const write = writeOf(scenario);
        const rows = rowsOf(scenario.ids);
        const tap = datatap({ destination: harness.destination });
        const items = itemsResource(write, scenario.incremental, "id", { rows });

        await tap.run(items);
        await dropState("items");

        const error = await failureOf(tap.run(items));

        expect(error.cause).toMatchObject({ _tag: "DataError", resource: "items" });
        expect(error.retryable).toBe(false);
        expect(await stored(harness)).toStrictEqual(rows);
      }),
    { arbitrary: { runs } },
  );

  it.effect.prop(
    "adopts an existing empty table that has no state",
    [Scenario],
    ([scenario]) =>
      withHarness(contract.create, async (harness) => {
        const { dropState } = hooksOf(harness);
        const write = writeOf(scenario) === "replace" ? "replace" : "append";
        const rows = rowsOf(scenario.ids);
        const tap = datatap({ destination: harness.destination });

        await tap.run(itemsResource("replace", false, "id", { rows }));
        await tap.run(itemsResource("replace", false, "id", { rows: [] }));
        await dropState("items");
        await tap.run(itemsResource(write, false, "id", { rows }));

        expect(await stored(harness)).toStrictEqual(rows);
      }),
    { arbitrary: { runs } },
  );

  it.effect.prop(
    "stops with a retryable error and writes nothing when the table vanishes between the hint and the claim of a run that resumes from its cursor",
    [Scenario],
    ([scenario]) =>
      withHarness(contract.create, async (harness) => {
        const { dropTable } = hooksOf(harness);
        const write = cursorWriteOf(scenario);
        const rows = rowsOf(scenario.ids);
        const tap = datatap({ destination: harness.destination });
        const plain = itemsResource(write, true, "id", { rows });

        await tap.run(plain);

        const error = await failureOf(
          tap.run(
            itemsResource(write, true, "id", {
              rows,
              before: async () => {
                await dropTable("items");
              },
            }),
          ),
        );

        expect(error.retryable).toBe(true);
        expect(error.kind).toBe("transient");
        await expect(harness.readRows("items")).rejects.toThrow();

        await tap.run(plain);

        expect(await stored(harness)).toStrictEqual(rows);
      }),
    { arbitrary: { runs } },
  );
};
