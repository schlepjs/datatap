import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { checkDiscovery } from "./discovery.ts";
import { checkFull, checkIncremental, checkKeys, checkSaved, checkTypes } from "./checks.ts";
import type { SourceContract, SourceHarness } from "./harness.ts";
import { checkResume } from "./resume.ts";
import {
  DiscoveryScenario,
  FullScenario,
  IncrementalScenario,
  KeyScenario,
  ResumeScenario,
  TypeScenario,
} from "./scenarios.ts";

const withHarness = Effect.fnUntraced(function* <A>(
  create: () => Promise<SourceHarness>,
  work: (harness: SourceHarness) => Promise<A>,
) {
  const harness = yield* Effect.acquireRelease(Effect.promise(create), (opened) =>
    Effect.promise(async () => {
      await opened.close?.();
    }),
  );

  return yield* Effect.promise(() => work(harness));
}, Effect.scoped);

export const describeSourceContract = (contract: SourceContract) => {
  const runs = contract.runs;

  describe(`${contract.name} source contract`, () => {
    it.effect.prop(
      "stores every row exactly once for any page size, paged or not",
      [FullScenario],
      ([scenario]) =>
        withHarness(contract.create, async (harness) => {
          const { actual, expected } = await checkFull(harness, scenario);

          expect(actual).toStrictEqual(expected);
        }),
      { arbitrary: { runs: runs?.full ?? 40, size: 30 } },
    );

    it.effect("reads a table that datatap loaded, with the load id of the run that reads it", () =>
      withHarness(contract.create, async (harness) => {
        const { actual, expected } = await checkSaved(harness);

        expect(actual).toStrictEqual(expected);
      }),
    );

    it.effect.prop(
      "loads exactly the new and changed rows on an incremental run",
      [IncrementalScenario],
      ([scenario]) =>
        withHarness(contract.create, async (harness) => {
          const { actual, expected } = await checkIncremental(harness, scenario);

          expect(actual).toStrictEqual(expected);
        }),
      { arbitrary: { runs: runs?.incremental ?? 40, size: 30 } },
    );

    it.effect.prop(
      "ends in the state of one uninterrupted run after a crash, resuming after the stored position",
      [ResumeScenario],
      ([scenario]) =>
        withHarness(contract.create, async (harness) => {
          const { actual, expected } = await checkResume(harness, scenario);

          expect(actual).toStrictEqual(expected);
        }),
      { arbitrary: { runs: runs?.resume ?? 40, size: 30 } },
    );

    it.effect.prop(
      "round-trips order keys: integers past 2^53, microsecond cursors, composite and adversarial text keys",
      [KeyScenario],
      ([scenario]) =>
        withHarness(contract.create, async (harness) => {
          const { actual, expected } = await checkKeys(harness, scenario);

          expect(actual).toStrictEqual(expected);
        }),
      { arbitrary: { runs: runs?.keys ?? 60, size: 30 } },
    );

    it.effect.prop(
      "discovers every table with its key and nullability, applies configure, and rejects a bad cursor",
      [DiscoveryScenario],
      ([scenario]) =>
        withHarness(contract.create, async (harness) => {
          const { actual, expected } = await checkDiscovery(harness, scenario);

          expect(actual).toStrictEqual(expected);
        }),
      { arbitrary: { runs: runs?.discovery ?? 20, size: 30 } },
    );

    it.effect.prop(
      "lands each value type as its domain type, NULL as NULL",
      [TypeScenario],
      ([scenario]) =>
        withHarness(contract.create, async (harness) => {
          const { actual, expected } = await checkTypes(harness, contract.types, scenario);

          expect(actual).toStrictEqual(expected);
        }),
      { arbitrary: { runs: runs?.types ?? 40, size: 30 } },
    );
  });
};
