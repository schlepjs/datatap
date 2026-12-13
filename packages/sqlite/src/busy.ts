import { integerAtLeast, requireNumber } from "@datatap/core/internal";
import type { DriverError } from "@datatap/core/internal";
import { Cause, Duration, Effect, Schedule } from "effect";

import { isBusy } from "./failures.ts";

const FIRST_DELAY_MS = 5;

const LONGEST_DELAY_MS = 100;

const waitingFor = (timeoutMs: number) =>
  Schedule.fromStepWithMetadata(
    Effect.succeed(({ attempt, elapsed }: Schedule.InputMetadata<unknown>) => {
      if (elapsed >= timeoutMs) {
        return Cause.done(elapsed);
      }

      const backoff = FIRST_DELAY_MS * 2 ** (attempt - 1);
      const delay = Math.min(backoff, LONGEST_DELAY_MS, timeoutMs - elapsed);

      return Effect.succeed<[number, Duration.Duration]>([elapsed, Duration.millis(delay)]);
    }),
  );

export const retryWhileBusy =
  (timeoutMs: number) =>
  <A>(operation: Effect.Effect<A, DriverError>) =>
    operation.pipe(
      Effect.retry({
        schedule: waitingFor(timeoutMs),
        while: (error) => isBusy(error.cause),
      }),
    );

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

export const busyTimeoutOf = (busyTimeoutMs: number | undefined) => {
  const timeoutMs = busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;

  requireNumber("busyTimeoutMs", timeoutMs, integerAtLeast(0, "a non-negative integer"));

  return timeoutMs;
};
