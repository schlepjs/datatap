import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Option, Schema, Stream } from "effect";

import { resource } from "../resource.ts";
import { extractItems } from "./extract.ts";

const SetupFailure = Schema.Struct({
  stage: Schema.Literals(["load", "iterator", "sync-iterator"]),
  detail: Schema.String.check(Schema.isMinLength(1)),
});

describe("extractItems setup failure cleanup", () => {
  it.effect.prop(
    "aborts the resource signal when load or iterator creation throws synchronously",
    [SetupFailure],
    ([{ stage, detail }]) =>
      Effect.gen(function* () {
        let captured: AbortSignal | undefined;
        const broken = resource("broken", {
          load({ signal }) {
            captured = signal;

            if (stage === "load") {
              throw new Error(detail);
            }

            if (stage === "sync-iterator") {
              return {
                [Symbol.iterator]() {
                  throw new Error(detail);
                },
              };
            }

            return {
              [Symbol.asyncIterator]() {
                throw new Error(detail);
              },
            };
          },
        });

        const exit = yield* Stream.runDrain(
          extractItems(broken, {
            lastValue: undefined,
            resumeFrom: undefined,
            setEstimatedTotal: () => undefined,
          }),
        ).pipe(Effect.exit);

        const failureTag =
          exit._tag === "Failure"
            ? Option.getOrUndefined(
                Option.map(Cause.findErrorOption(exit.cause), (error) => error._tag),
              )
            : undefined;

        expect(exit._tag).toBe("Failure");
        expect(failureTag).toBe(stage === "iterator" ? undefined : "ExtractError");
        expect(captured?.aborted).toBe(true);
      }),
    { arbitrary: { runs: 50 } },
  );

  it.effect("closes a synchronous generator when extraction stops early", () =>
    Effect.gen(function* () {
      let closed = false;
      const syncGenerator = resource("sync-generator", {
        *load() {
          try {
            yield { id: 1 };
            yield { id: 2 };
          } finally {
            closed = true;
          }
        },
      });
      const collected = yield* Stream.runCollect(
        extractItems(syncGenerator, {
          lastValue: undefined,
          resumeFrom: undefined,
          setEstimatedTotal: () => undefined,
        }).pipe(Stream.take(1)),
      );

      expect(collected).toStrictEqual([{ id: 1 }]);
      expect(closed).toBe(true);
    }),
  );

  it.effect("stops early on a synchronous iterable whose iterator has no return method", () =>
    Effect.gen(function* () {
      let index = 0;
      const bareIterable = resource("bare-iterable", {
        load: () => ({
          [Symbol.iterator]: () => ({
            next: () => {
              index += 1;

              return { value: { id: index }, done: false };
            },
          }),
        }),
      });
      const collected = yield* Stream.runCollect(
        extractItems(bareIterable, {
          lastValue: undefined,
          resumeFrom: undefined,
          setEstimatedTotal: () => undefined,
        }).pipe(Stream.take(1)),
      );

      expect(collected).toStrictEqual([{ id: 1 }]);
    }),
  );

  it.effect("does not call return on a synchronous iterator that finishes normally", () =>
    Effect.gen(function* () {
      let returned = false;
      let done = false;
      const finite = resource("finite-sync", {
        load: () => ({
          [Symbol.iterator]: () => ({
            next: () => {
              if (done) {
                return { value: undefined, done: true as const };
              }
              done = true;

              return { value: { id: 1 }, done: false as const };
            },
            return: () => {
              returned = true;

              return { value: undefined, done: true as const };
            },
          }),
        }),
      });
      const collected = yield* Stream.runCollect(
        extractItems(finite, {
          lastValue: undefined,
          resumeFrom: undefined,
          setEstimatedTotal: () => undefined,
        }),
      );

      expect(collected).toStrictEqual([{ id: 1 }]);
      expect(returned).toBe(false);
    }),
  );
});
