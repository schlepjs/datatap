import { describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";

import { positional, shapedResource } from "../checkpoint.test-utils.ts";
import type { Source } from "../checkpoint.test-utils.ts";
import { datatap } from "../datatap.ts";
import { memory } from "../memory.ts";
import { position } from "../position.ts";
import { intBetween } from "../property.test-utils.ts";
import { resource } from "../resource.ts";
import { StateJson } from "../state.ts";
import { DestinationClient } from "./client.ts";
import { Progress } from "./progress.ts";
import { runResources } from "./run.ts";

const Resumable = Schema.Struct({
  completed: intBetween(0, 20),
  startedFrom: intBetween(0, 20),
  position: intBetween(0, 5),
  restart: Schema.Boolean,
});

const encodeState = Schema.encodeSync(StateJson);

describe("a run that resumes another run's progress", () => {
  it.effect.prop(
    "hands the source the lastValue and the position of the stored progress, and the completed cursor only after a restart",
    [Resumable],
    ([{ completed, startedFrom, position, restart }]) =>
      Effect.gen(function* () {
        const destination = memory();
        const connection = yield* Effect.promise(() => destination.connect());
        const signal = yield* Effect.abortSignal;

        yield* Effect.promise(async () => {
          const transaction = await connection.begin();

          await transaction.claim("items", signal);
          await transaction.writeState(
            "items",
            encodeState({
              version: 2,
              cursor: { field: "cursor", value: completed, boundary: [] },
              progress: {
                loadId: "earlier",
                position: String(position),
                startedFrom,
                high: undefined,
              },
            }),
          );
          await transaction.commit(signal);
          await connection.close();
        });

        const seen: NonNullable<Source["seen"]> = [];
        const source = shapedResource(
          { write: "append", incremental: "cursor" },
          positional([], { seen }),
        );

        yield* Clock.currentTimeMillis;
        yield* runResources(
          {
            loadId: "mine",
            batchSize: 1,
            fullRefresh: false,
            restart,
            deadlineAt: undefined,
            signal,
          },
          [source],
        ).pipe(Effect.provide([DestinationClient.layer(destination), Progress.layer(undefined)]));

        expect(seen).toStrictEqual([
          restart
            ? { lastValue: completed, resumeFrom: undefined }
            : { lastValue: startedFrom, resumeFrom: String(position) },
        ]);
      }),
    { arbitrary: { runs: 100 } },
  );

  it.effect.prop(
    "keeps records above the saved start when cursor.start increases before a first load resumes",
    [
      Schema.Struct({
        firstStart: Schema.Union([intBetween(0, 40), Schema.Undefined]),
        bump: intBetween(1, 40),
        betweenCount: intBetween(1, 4),
        afterCount: intBetween(0, 3),
      }),
    ],
    ([{ firstStart, bump, betweenCount, afterCount }]) =>
      Effect.promise(async () => {
        const base = firstStart ?? 0;
        const nextStart = base + bump;
        const firstBatch = [{ id: 1, cursor: base }];
        const below = firstStart === undefined ? [] : [{ id: 0, cursor: firstStart - 1 }];
        const remaining = [
          ...Array.from({ length: betweenCount }, (_, index) => ({
            id: 2 + index,
            cursor: base + Math.min(index, bump - 1),
          })),
          ...Array.from({ length: afterCount }, (_, index) => ({
            id: 100 + index,
            cursor: nextStart + index,
          })),
        ];
        const destination = memory();
        const tap = datatap({ destination, batchSize: 1 });
        let crashed = false;

        const make = (start: number | undefined) =>
          resource("items", {
            cursor: start === undefined ? { field: "cursor" } : { field: "cursor", start },
            async *load({ resumeFrom }) {
              if (resumeFrom === undefined) {
                yield firstBatch;
                yield position("after-first");
              }

              if (!crashed) {
                crashed = true;
                throw new Error("boom");
              }

              yield [...below, ...remaining];
            },
          });

        await expect(tap.run(make(firstStart))).rejects.toThrow(/boom/);

        const resumed = await tap.run(make(nextStart));

        expect(resumed.resources[0]?.status).toBe("loaded");
        expect(destination.rows("items").map((row) => row["id"])).toStrictEqual([
          1,
          ...remaining.map((row) => row.id),
        ]);
      }),
    { arbitrary: { runs: 100 } },
  );
});
