import { Clock, Effect, Layer } from "effect";

import type { Destination } from "./destination.ts";
import { invalidNumber, positiveFinite, requireNumber, safeIntegerAtLeast } from "./options.ts";
import { DestinationClient } from "./engine/client.ts";
import { makeLoadId, runFailed, runResources } from "./engine/run.ts";
import type { LoadResult } from "./engine/run.ts";
import { Progress } from "./engine/progress.ts";
import type { ProgressEvent } from "./engine/progress.ts";
import type { Resource } from "./resource.ts";

export interface DatatapOptions {
  readonly destination: Destination;
  readonly batchSize?: number | undefined;
}

export interface RunOptions {
  readonly signal?: AbortSignal | undefined;
  readonly fullRefresh?: boolean | undefined;
  readonly restart?: boolean | undefined;
  readonly deadline?: number | undefined;
  readonly onProgress?: ((event: ProgressEvent) => void) | undefined;
}

export interface Datatap {
  readonly run: (
    resources: Resource | ReadonlyArray<Resource>,
    options?: RunOptions,
  ) => Promise<LoadResult>;
}

const DEFAULT_BATCH_SIZE = 1000;

export const datatap = (options: DatatapOptions): Datatap => {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;

  requireNumber("batchSize", batchSize, safeIntegerAtLeast(1, "a positive integer"));

  const destination = DestinationClient.layer(options.destination);

  return {
    run: (target, runOptions) => {
      const deadline = runOptions?.deadline;
      const problem = invalidNumber(
        "deadline",
        deadline,
        positiveFinite("a positive number of milliseconds"),
      );

      if (problem !== undefined) {
        return Promise.reject(problem);
      }

      const resources = "load" in target ? [target] : target;
      const services = Layer.mergeAll(destination, Progress.layer(runOptions?.onProgress));
      const signal = runOptions?.signal ?? new AbortController().signal;
      const program = Effect.gen(function* () {
        const loadId = yield* makeLoadId;
        const startedAt = yield* Clock.currentTimeMillis;
        const context = {
          loadId,
          batchSize,
          fullRefresh: runOptions?.fullRefresh ?? false,
          restart: runOptions?.restart ?? false,
          deadlineAt: deadline === undefined ? undefined : startedAt + deadline,
          signal,
        };

        return yield* runResources(context, resources).pipe(
          Effect.provide(services),
          Effect.mapError((error) =>
            error._tag === "RunError" ? error : runFailed(context, resources, [], error, undefined),
          ),
        );
      });

      return Effect.runPromise(program);
    },
  };
};
