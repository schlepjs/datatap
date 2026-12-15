import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { fromEffect, hasNoRows, observeInState } from "./internal.ts";
import { intBetween } from "./property.test-utils.ts";

const Scenario = Schema.Struct({
  interruptible: Schema.Array(Schema.Boolean).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  signalAt: Schema.UndefinedOr(intBetween(0, 3)),
});

type Scenario = typeof Scenario.Type;

const CANCELLED = "Cancelled while waiting to commit.";

const expected = ({ interruptible, signalAt }: Scenario) => {
  const all = interruptible.map((_, index) => index);
  const stop =
    signalAt === undefined
      ? -1
      : interruptible.findIndex((marked, index) => marked && index >= signalAt);

  return stop === -1
    ? { outcome: "committed", finished: all }
    : { outcome: CANCELLED, finished: all.slice(0, stop) };
};

const commitWithSignal = async ({ interruptible, signalAt }: Scenario) => {
  const controller = new AbortController();
  const finished: Array<number> = [];
  const stages = interruptible.map((marked) => ({
    marked,
    started: Promise.withResolvers<void>(),
    gate: Promise.withResolvers<void>(),
  }));
  const commit = Effect.forEach(
    stages,
    (stage, index) => {
      const wait = Effect.promise(() => stage.gate.promise);

      return Effect.sync(() => stage.started.resolve()).pipe(
        Effect.andThen(stage.marked ? Effect.interruptible(wait) : wait),
        Effect.andThen(
          Effect.sync(() => {
            finished.push(index);
          }),
        ),
      );
    },
    { concurrency: 1, discard: true },
  );
  const connection = await fromEffect(
    "driver",
    Effect.succeed({
      readState: () => Effect.undefined,
      observe: observeInState,
      begin: Effect.succeed({
        claim: () => Effect.undefined,
        observe: observeInState,
        hasRows: hasNoRows,
        applySchemaChanges: () => Effect.void,
        truncate: () => Effect.void,
        insert: () => Effect.void,
        upsert: () => Effect.void,
        writeState: () => Effect.void,
        commit,
        rollback: Effect.void,
      }),
    }),
  ).connect();
  const transaction = await connection.begin();
  const committing = transaction.commit(controller.signal).then(
    () => "committed",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  const settled = committing.then(() => "settled");

  for (const [index, stage] of stages.entries()) {
    if (
      (await Promise.race([stage.started.promise.then(() => "started"), settled])) === "settled"
    ) {
      break;
    }

    if (index === signalAt) {
      controller.abort(new Error("run cancelled"));
    }

    stage.gate.resolve();
  }

  return { outcome: await committing, finished };
};

describe("a fromEffect commit", () => {
  it.effect.prop(
    "finishes every step the signal fires during or after, up to the first step it marks interruptible",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        expect(await commitWithSignal(scenario)).toStrictEqual(expected(scenario));
      }),
    { arbitrary: { runs: 200, size: 30 } },
  );
});
