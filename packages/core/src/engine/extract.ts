import { Cause, Effect, Predicate, Stream } from "effect";

import { DataError, ExtractError, TableTakenOver } from "../errors.ts";
import { classifyCause, describeCause } from "../failure.ts";
import type { Resource, ResourceContext, ResourceItems } from "../resource.ts";
import type { DataRecord } from "../schema/types.ts";
import { cursorMarkOf } from "./incremental.ts";
import type { CursorTracker } from "./incremental.ts";

const isPage = (item: unknown): item is ReadonlyArray<unknown> => Array.isArray(item);

const extractError = (resource: Resource, cause: unknown) =>
  new ExtractError({
    resource: resource.name,
    message: `Resource "${resource.name}" failed: ${describeCause(cause)}`,
    ...classifyCause(cause),
    cause,
  });

const fromSyncIterable = (resource: Resource, items: Iterable<object>) =>
  Stream.fromPull(
    Effect.suspend(() => {
      let finished = false;

      return Effect.acquireRelease(
        Effect.try({
          try: () => items[Symbol.iterator](),
          catch: (cause) => extractError(resource, cause),
        }),
        (opened) =>
          finished
            ? Effect.void
            : Effect.try({
                try: () => opened.return?.(),
                catch: (cause) => extractError(resource, cause),
              }).pipe(
                Effect.ignore({
                  log: "Warn",
                  message: `Closing the iterator of resource "${resource.name}" failed`,
                }),
              ),
      ).pipe(
        Effect.map((iterator) =>
          Effect.try({
            try: () => iterator.next(),
            catch: (cause) => extractError(resource, cause),
          }).pipe(
            Effect.flatMap((step) => {
              if (step.done) {
                finished = true;

                return Cause.done();
              }

              return Effect.succeed([step.value]);
            }),
          ),
        ),
      );
    }),
  );

const itemsStream = (resource: Resource, items: ResourceItems) =>
  Symbol.asyncIterator in items
    ? Stream.fromAsyncIterable(items, (cause) => extractError(resource, cause))
    : fromSyncIterable(resource, items);

export const extractItems = (resource: Resource, context: Omit<ResourceContext, "signal">) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const controller = yield* Effect.sync(() => new AbortController());
      const abort = Effect.sync(() => controller.abort());
      const pull = yield* Effect.try({
        try: () => resource.load({ ...context, signal: controller.signal }),
        catch: (cause) => extractError(resource, cause),
      }).pipe(
        Effect.flatMap((items) => Stream.toPull(itemsStream(resource, items))),
        Effect.onError(() => abort),
      );

      yield* Effect.addFinalizer(() => abort);

      return Stream.fromPull(Effect.succeed(pull));
    }),
  ).pipe(
    Stream.map((item): ReadonlyArray<unknown> => (isPage(item) ? item : [item])),
    Stream.flattenIterable,
  );

export const admitBatch = Effect.fnUntraced(function* (
  resource: Resource,
  tracker: CursorTracker | undefined,
  batch: ReadonlyArray<unknown>,
  holdsOtherRows: boolean,
): Effect.fn.Return<ReadonlyArray<DataRecord>, DataError | TableTakenOver> {
  const admitted: Array<DataRecord> = [];

  for (const item of batch) {
    if (!Predicate.isObject(item)) {
      return yield* new DataError({
        resource: resource.name,
        message: `Resource "${resource.name}" yielded ${item === null ? "null" : typeof item} where a record object was expected.`,
      });
    }

    if (tracker === undefined) {
      admitted.push(item);
      continue;
    }

    const mark = cursorMarkOf(item);

    if (mark !== undefined) {
      if (tracker.lastValue !== mark.from) {
        return yield* new TableTakenOver({ table: resource.table });
      }

      if (mark.from === undefined && holdsOtherRows) {
        return yield* new DataError({
          resource: resource.name,
          message: `Table "${resource.table}" already holds rows of an earlier load. A copy cannot remove the ones that the source no longer has, so datatap wrote nothing.`,
          hint: "Run with fullRefresh: true, which empties the table and copies it from the beginning.",
        });
      }

      tracker.reach(mark.to);
      continue;
    }

    const admission = tracker.admit(item);

    if (admission.kind === "invalid") {
      return yield* new DataError({ resource: resource.name, message: admission.message });
    }

    if (admission.kind === "keep") {
      admitted.push(item);
    }
  }

  return admitted;
});
