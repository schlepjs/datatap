import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";

import { accessToken, discardToken, expiryOf, makeTokenCache } from "./token-cache.ts";

const Seconds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 250 }));

const ExpiresIn = Schema.Union([Schema.Undefined, Schema.Literal(0), Seconds]);

const Step = Schema.Union([
  Schema.Struct({ op: Schema.Literal("access") }),
  Schema.Struct({ op: Schema.Literal("discard-current") }),
  Schema.Struct({ op: Schema.Literal("discard-stale") }),
  Schema.Struct({
    op: Schema.Literal("wait"),
    ms: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 250_000 })),
  }),
]);

const lifetimeOf = (expiresIn: number | undefined) =>
  expiresIn === undefined
    ? Number.POSITIVE_INFINITY
    : Math.max(expiresIn * 500, expiresIn * 1000 - 60_000);

const modelOf = (expiresIn: number | undefined, steps: ReadonlyArray<typeof Step.Type>) => {
  const tokens: Array<string> = [];
  let held: { readonly token: string; readonly fetchedAt: number } | undefined;
  let now = 0;
  let grants = 0;

  const access = () => {
    if (held === undefined || now - held.fetchedAt >= lifetimeOf(expiresIn)) {
      grants += 1;
      held = { token: `t${grants}`, fetchedAt: now };
    }

    return held.token;
  };

  for (const step of steps) {
    if (step.op === "wait") {
      now += step.ms;
    } else if (step.op === "access") {
      tokens.push(access());
    } else {
      access();

      if (step.op === "discard-current") {
        held = undefined;
      }
    }
  }

  return { tokens, grants };
};

describe("expiryOf", () => {
  it.prop(
    "expires half the lifetime after the fetch, or a minute before the end, whichever is later, and never without expires_in",
    [Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000_000 })), ExpiresIn],
    ([fetchedAt, expiresIn]) => {
      expect(expiryOf(fetchedAt, expiresIn)).toBe(fetchedAt + lifetimeOf(expiresIn));
    },
    { arbitrary: { runs: 300 } },
  );
});

describe("accessToken", () => {
  it.effect.prop(
    "reuses a token until it is within its skew of expiring, and fetches a new one after it is discarded",
    [ExpiresIn, Schema.Array(Step).check(Schema.isMaxLength(12))],
    ([expiresIn, steps]) =>
      Effect.gen(function* () {
        const cache = makeTokenCache<never>();
        const tokens: Array<string> = [];
        let grants = 0;
        const grant = Effect.sync(() => {
          grants += 1;

          return { token: `t${grants}`, expiresIn };
        });

        for (const step of steps) {
          if (step.op === "wait") {
            yield* TestClock.adjust(step.ms);
          } else if (step.op === "access") {
            tokens.push(yield* accessToken(cache, grant));
          } else {
            const current = yield* accessToken(cache, grant);

            yield* discardToken(cache, step.op === "discard-current" ? current : "stale");
          }
        }

        expect({ tokens, grants }).toStrictEqual(modelOf(expiresIn, steps));
      }),
    { arbitrary: { runs: 200 } },
  );

  it.effect.prop(
    "lets concurrent callers share one fetch",
    [Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 }))],
    ([callers]) =>
      Effect.gen(function* () {
        const cache = makeTokenCache<never>();
        let grants = 0;
        const grant = Effect.gen(function* () {
          grants += 1;
          yield* Effect.sleep(5);

          return { token: `t${grants}`, expiresIn: undefined };
        });
        const fiber = yield* Effect.forkChild(
          Effect.all(
            Array.from({ length: callers }, () => accessToken(cache, grant)),
            { concurrency: "unbounded" },
          ),
        );

        yield* TestClock.adjust(5);

        expect({ tokens: yield* Fiber.join(fiber), grants }).toStrictEqual({
          tokens: Array.from({ length: callers }, () => "t1"),
          grants: 1,
        });
      }),
  );

  it.effect.prop(
    "keeps nothing from a failed fetch",
    [Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))],
    ([failures]) =>
      Effect.gen(function* () {
        const cache = makeTokenCache<string>();
        let attempts = 0;
        const grant = Effect.suspend(() => {
          attempts += 1;

          return attempts <= failures
            ? Effect.fail("down")
            : Effect.succeed({ token: `t${attempts}`, expiresIn: undefined });
        });
        const exits: Array<Exit.Exit<string, string>> = [];

        for (let call = 0; call <= failures; call += 1) {
          exits.push(yield* Effect.exit(accessToken(cache, grant)));
        }

        expect(exits).toStrictEqual([
          ...Array.from({ length: failures }, () => Exit.fail("down")),
          Exit.succeed(`t${failures + 1}`),
        ]);
        expect(yield* accessToken(cache, grant)).toBe(`t${failures + 1}`);
      }),
  );
});
