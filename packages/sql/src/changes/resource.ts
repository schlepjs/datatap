import { position, resource as coreResource } from "@datatap/core";
import type {
  CursorValue,
  FailureClassification,
  Resource,
  ResourceContext,
  ResourceItems,
} from "@datatap/core";
import { cursorMark, positionOf } from "@datatap/core/internal";
import { Effect, Predicate, Schema, Stream } from "effect";

import { SqlReadError } from "../errors.ts";
import type { SourceRow } from "../reader.ts";
import type { SqlSource } from "../source.ts";
import { changesErrorFor, lsnColumnTaken, LSN_FIELD } from "./feed.ts";
import type { ChangeFeed } from "./feed.ts";

export interface ChangesResourceOptions {
  readonly source: string;
  readonly name: string;
  readonly primaryKey: ReadonlyArray<string>;
  readonly table?: string | undefined;
  readonly copy: Resource;
  readonly feed: ChangeFeed;
  readonly classify: (error: unknown) => FailureClassification | undefined;
}

export interface SqlChangesOptions {
  readonly primaryKey: string | ReadonlyArray<string>;
  readonly table?: string | undefined;
  readonly pageSize?: number | undefined;
  readonly maxChanges?: number | undefined;
}

const DEFAULT_MAX_CHANGES = 10_000;

const describe = (cause: unknown) => (Predicate.isError(cause) ? cause.message : String(cause));

const itemsOf = (items: ResourceItems) =>
  Symbol.asyncIterator in items
    ? Stream.fromAsyncIterable(items, (cause) => cause)
    : Stream.fromIterable(items);

export const changesResource = (options: ChangesResourceOptions): Resource => {
  const { source, name, feed } = options;
  const primaryKey = [...options.primaryKey];
  const gone = new WeakSet<object>();
  const changesError = changesErrorFor(source, name);
  const taken = lsnColumnTaken(name);

  const readError = (cause: unknown) => {
    if (Schema.is(SqlReadError)(cause)) {
      return cause;
    }

    const failure = Predicate.hasProperty(cause, "cause") ? cause.cause : cause;
    const classification = options.classify(failure);

    return new SqlReadError({
      source,
      table: name,
      message: `Following changes of table "${name}" from ${source} failed: ${describe(failure)}`,
      kind: classification?.kind ?? "unknown",
      hint: classification?.hint,
      cause: failure,
    });
  };

  const resume = Effect.fnUntraced(function* (stored: string) {
    const split = stored.indexOf(" ");
    const start = yield* feed.resume(split === -1 ? "" : stored.slice(0, split));

    if (start === undefined) {
      return yield* changesError(
        `The stored position "${stored}" is not a position of a copy of this table.`,
        "Run with fullRefresh: true to load the table again.",
      );
    }

    return { start, resumeFrom: stored.slice(split + 1) };
  });

  const snapshot = Effect.fnUntraced(function* (context: ResourceContext) {
    const { start, resumeFrom } =
      context.resumeFrom === undefined
        ? { start: yield* feed.start, resumeFrom: undefined }
        : yield* resume(context.resumeFrom);
    let sequence = 0;
    const stamp = Effect.fnUntraced(function* <Item>(item: Item) {
      const reached = positionOf(item);

      if (reached !== undefined) {
        return position(`${start.token} ${reached}`);
      }

      if (Predicate.hasProperty(item, LSN_FIELD)) {
        return yield* changesError(taken.message, taken.hint);
      }

      return { ...item, [LSN_FIELD]: start.stamp(sequence++) };
    });

    return Stream.concat(
      Stream.succeed<ReadonlyArray<object> | object>(cursorMark(undefined, start.mark)),
      itemsOf((start.copy ?? options.copy).load({ ...context, resumeFrom })).pipe(
        Stream.mapEffect((page): Effect.Effect<ReadonlyArray<object> | object, SqlReadError> =>
          Array.isArray(page) ? Effect.forEach(page, stamp, { concurrency: 1 }) : stamp(page),
        ),
      ),
    );
  });

  const streaming = (lastValue: CursorValue) =>
    Effect.map(feed.read(lastValue), ({ reached, records, deletes, inLogOrder }) => {
      for (const record of deletes) {
        gone.add(record);
      }

      return Stream.make<ReadonlyArray<ReadonlyArray<object>>>(
        [cursorMark(lastValue, reached)],
        inLogOrder === true
          ? records
          : [...deletes, ...records.filter((record) => !deletes.has(record))],
      );
    });

  return coreResource<ResourceItems, SourceRow>(name, {
    write: "merge",
    primaryKey,
    table: options.table,
    cursor: { field: LSN_FIELD },
    deleted: (record) => gone.has(record),
    load: (context) =>
      Stream.toAsyncIterable(
        Stream.unwrap(
          context.lastValue === undefined ? snapshot(context) : streaming(context.lastValue),
        ).pipe(Stream.mapError(readError)),
      ),
  });
};

export const tableChanges = (
  {
    source,
    base,
    classify,
  }: Pick<ChangesResourceOptions, "source" | "classify"> & { readonly base: SqlSource },
  name: string,
  changes: SqlChangesOptions,
  feed: (primaryKey: ReadonlyArray<string>, maxChanges: number) => ChangeFeed,
): Resource => {
  const maxChanges = changes.maxChanges ?? DEFAULT_MAX_CHANGES;
  const primaryKey =
    typeof changes.primaryKey === "string" ? [changes.primaryKey] : [...changes.primaryKey];

  if (!(Number.isSafeInteger(maxChanges) && maxChanges > 0)) {
    throw new TypeError(`maxChanges must be a positive integer, got ${String(maxChanges)}.`);
  }

  return changesResource({
    source,
    name,
    primaryKey,
    table: changes.table,
    copy: base.table(name, { write: "merge", primaryKey, pageSize: changes.pageSize }),
    feed: feed(primaryKey, maxChanges),
    classify,
  });
};
