import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { failureOfResponse, nextSlot, retryAfterMillis } from "./timing.ts";

const RATE_LIMIT_HINT = "Lower requestsPerSecond, raise retry.maxRetries, or run less often.";
const SCOPES_HINT =
  "The credentials were accepted but lack access to this endpoint. Check their scopes.";

const HeaderValue = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9 ,:]{0,24}$/));
const NoiseHeaders = Schema.Struct({
  "x-request-id": Schema.optionalKey(HeaderValue),
  "x-ratelimit-limit": Schema.optionalKey(HeaderValue),
  "x-ratelimit-used": Schema.optionalKey(HeaderValue),
  "x-ratelimit-reset": Schema.optionalKey(HeaderValue),
  "x-ratelimit-resource": Schema.optionalKey(HeaderValue),
});
const RetryAfter = Schema.Union([
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9 ,:]*[A-Za-z0-9,:][A-Za-z0-9 ,:]*$/)),
  Schema.String.check(Schema.isPattern(/^\d{1,5}$/)),
  Schema.Literals(["Wed, 21 Oct 2015 07:28:00 GMT", "Thu, 01 Jan 2099 00:00:00 GMT"]),
]);
const RateLimitSignal = Schema.Union([
  Schema.Struct({ "retry-after": RetryAfter }),
  Schema.Struct({ "x-ratelimit-remaining": Schema.Literals(["0", " 0", "0 "]) }),
  Schema.Struct({
    "retry-after": RetryAfter,
    "x-ratelimit-remaining": Schema.Literals(["0", "1", "59"]),
  }),
]);
const RemainingNotExactlyZero = Schema.Struct({
  "x-ratelimit-remaining": Schema.optionalKey(
    Schema.Union([
      Schema.String.check(Schema.isPattern(/^[1-9]\d{0,3}$/)),
      Schema.Literals(["", "none", "00", "-1"]),
    ]),
  ),
});
const OtherErrorStatus = Schema.Int.check(Schema.isBetween({ minimum: 400, maximum: 599 })).check(
  Schema.makeFilter((status) => status !== 403),
);

describe("retryAfterMillis", () => {
  const now = Date.parse("2026-01-01T00:00:00.000Z");

  it("reads whole seconds", () => {
    expect(retryAfterMillis(" 3 ", now)).toBe(3000);
  });

  it("reads HTTP dates relative to now and never goes negative", () => {
    expect(retryAfterMillis("Thu, 01 Jan 2026 00:00:10 GMT", now)).toBe(10_000);
    expect(retryAfterMillis("Wed, 31 Dec 2025 23:59:00 GMT", now)).toBe(0);
  });

  it("ignores missing and unreadable values", () => {
    expect(retryAfterMillis(null, now)).toBeUndefined();
    expect(retryAfterMillis("soon", now)).toBeUndefined();
  });
});

describe("failureOfResponse", () => {
  const credentials = "Check the credentials in the auth option of rest().";

  it.each([
    [401, {}, "auth", credentials],
    [401, { "retry-after": "1" }, "auth", credentials],
    [403, {}, "auth", SCOPES_HINT],
    [403, { "x-ratelimit-remaining": "1" }, "auth", SCOPES_HINT],
    [403, { "x-ratelimit-remaining": "0" }, "rate-limit", RATE_LIMIT_HINT],
    [403, { "retry-after": "60" }, "rate-limit", RATE_LIMIT_HINT],
    [429, {}, "rate-limit", RATE_LIMIT_HINT],
    [408, {}, "transient", undefined],
    [500, { "retry-after": "1" }, "transient", undefined],
    [499, {}, "data", undefined],
    [400, { "x-ratelimit-remaining": "0" }, "data", undefined],
  ])("classifies %i with headers %o as %s", (status, headers, kind, hint) => {
    expect(failureOfResponse(status, new Headers(headers))).toStrictEqual({ kind, hint });
  });

  it.prop(
    "classifies 403 with rate-limit headers as rate-limit and without as auth",
    [RateLimitSignal, RemainingNotExactlyZero, NoiseHeaders],
    ([signal, remaining, noise]) => {
      expect(failureOfResponse(403, new Headers({ ...noise, ...signal }))).toStrictEqual({
        kind: "rate-limit",
        hint: RATE_LIMIT_HINT,
      });
      expect(failureOfResponse(403, new Headers({ ...noise, ...remaining }))).toStrictEqual({
        kind: "auth",
        hint: SCOPES_HINT,
      });
    },
  );

  it.prop(
    "ignores rate-limit headers on non-403 error statuses",
    [OtherErrorStatus, RateLimitSignal, NoiseHeaders],
    ([status, signal, noise]) => {
      expect(failureOfResponse(status, new Headers({ ...noise, ...signal }))).toStrictEqual(
        failureOfResponse(status, new Headers(noise)),
      );
    },
  );
});

describe("nextSlot", () => {
  it("lets the first request through and spaces the next ones", () => {
    expect(nextSlot(0, 1000, 250)).toStrictEqual({ wait: 0, nextAllowedAt: 1250 });
    expect(nextSlot(1250, 1100, 250)).toStrictEqual({ wait: 150, nextAllowedAt: 1500 });
  });
});
