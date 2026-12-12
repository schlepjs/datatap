import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { shapedResource } from "./checkpoint.test-utils.ts";
import { datatap } from "./datatap.ts";
import { countingLooks } from "./drift.test-utils.ts";
import type { LookCounts } from "./drift.test-utils.ts";
import { memory } from "./memory.ts";
import { intBetween } from "./property.test-utils.ts";
import type { ResourceContext } from "./resource.ts";

const Scenario = Schema.Struct({
  write: Schema.Literals(["append", "merge", "replace"]),
  incremental: Schema.Boolean,
  ids: Schema.Array(intBetween(0, 7)).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  batchSize: intBetween(1, 4),
});

type Scenario = typeof Scenario.Type;

const resourceOf = (scenario: Scenario, rows: ReadonlyArray<number>) => {
  const incremental = scenario.incremental && scenario.write !== "replace";

  return shapedResource(
    {
      write: scenario.write === "merge" ? "merge" : "append",
      incremental: incremental ? "cursor" : "none",
      replace: scenario.write === "replace",
    },
    async function* (context: ResourceContext) {
      for (const id of rows) {
        if (context.lastValue === undefined || id >= Number(context.lastValue)) {
          yield { id, cursor: id };
        }
      }
    },
  );
};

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
      const ids = [...new Set(scenario.ids)];

      await tap.run(resourceOf(scenario, ids));

      counts.connectionObserves = 0;
      counts.transactionObserves = 0;
      counts.hasRows = 0;

      const incremental = scenario.incremental && scenario.write !== "replace";
      const second = await tap.run(resourceOf(scenario, incremental ? ids : []));

      expect(second.resources[0]).toMatchObject({ status: "loaded", schemaChanges: [] });
      expect(counts).toStrictEqual({ connectionObserves: 1, transactionObserves: 1, hasRows: 0 });
    }),
  { arbitrary: { runs: 100 } },
);
