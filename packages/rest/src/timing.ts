import { Schema } from "effect";

const WHOLE_SECONDS = /^\d+$/;

export const retryAfterMillis = (header: string | null, now: number) => {
  if (header === null) {
    return undefined;
  }

  const value = header.trim();

  if (WHOLE_SECONDS.test(value)) {
    return Number(value) * 1000;
  }

  const date = Date.parse(value);

  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
};

export const HttpFailureKind = Schema.Literals(["auth", "rate-limit", "transient", "data"]);

export interface HttpFailure {
  readonly kind: typeof HttpFailureKind.Type;
  readonly hint: string | undefined;
}

const RATE_LIMITED: HttpFailure = {
  kind: "rate-limit",
  hint: "Lower requestsPerSecond, raise retry.maxRetries, or run less often.",
};

export const signalsRateLimit = (headers: Headers) =>
  headers.has("retry-after") || headers.get("x-ratelimit-remaining") === "0";

const HTTP_FAILURES: ReadonlyArray<
  readonly [matches: (status: number, headers: Headers) => boolean, failure: HttpFailure]
> = [
  [(status) => status === 429, RATE_LIMITED],
  [(status, headers) => status === 403 && signalsRateLimit(headers), RATE_LIMITED],
  [
    (status) => status === 401,
    { kind: "auth", hint: "Check the credentials in the auth option of rest()." },
  ],
  [
    (status) => status === 403,
    {
      kind: "auth",
      hint: "The credentials were accepted but lack access to this endpoint. Check their scopes.",
    },
  ],
  [(status) => status === 408 || status >= 500, { kind: "transient", hint: undefined }],
];

const DATA_FAILURE: HttpFailure = { kind: "data", hint: undefined };

export const failureOfResponse = (status: number, headers: Headers) =>
  HTTP_FAILURES.find(([matches]) => matches(status, headers))?.[1] ?? DATA_FAILURE;

export const nextSlot = (nextAllowedAt: number, now: number, interval: number) => {
  const start = Math.max(nextAllowedAt, now);

  return { wait: start - now, nextAllowedAt: start + interval };
};
