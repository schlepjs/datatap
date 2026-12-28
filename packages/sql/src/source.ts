import { resource as coreResource } from "@datatap/core";
import type {
  CursorValue,
  FailureClassification,
  Position,
  Resource,
  ResourceContext,
  ResourceItems,
  Writes,
} from "@datatap/core";
import { DriverError, LOAD_ID_COLUMN, attempt, run } from "@datatap/core/internal";
import { Context, Effect, Layer, Predicate, Stream } from "effect";

import { discover } from "./discover.ts";
import type { DiscoveredTable } from "./discover.ts";
import { SqlReadError } from "./errors.ts";
import { keyOf, pageStatement } from "./page.ts";
import { readPlan } from "./plan.ts";
import type { Bound, ReadPlan } from "./plan.ts";
import { decodePosition, encodePosition } from "./position.ts";
import { SqlReader } from "./reader.ts";
import type { SourceRow } from "./reader.ts";

export interface SqlSource {
  readonly table: (name: string, options?: SqlTableOptions) => Resource;
  readonly tables: (options?: SqlTablesOptions) => Promise<ReadonlyArray<Resource>>;
}

export interface SqlTablesOptions {
  readonly configure?: ((table: DiscoveredTable) => SqlTableOptions | false) | undefined;
}

export type SqlTableOptions = Writes<SourceRow> & {
  readonly table?: string | undefined;
  readonly cursor?:
    | { readonly field: string; readonly start?: CursorValue | undefined }
    | undefined;
  readonly pageSize?: number | undefined;
};

export interface SqlSourceOptions {
  readonly name: string;
  readonly reader: Layer.Layer<SqlReader, DriverError>;
  readonly classify: (error: unknown) => FailureClassification | undefined;
}

const DEFAULT_PAGE_SIZE = 1000;

type Fault = DriverError | SqlReadError;

type Item = SourceRow | Position;

const describe = (cause: unknown) => (Predicate.isError(cause) ? cause.message : String(cause));

const toKeyList = (key: string | ReadonlyArray<string> | undefined) =>
  key === undefined ? [] : typeof key === "string" ? [key] : [...key];

const dataFault = (source: string, table: string, message: string, hint?: string) =>
  new SqlReadError({ source, table, message, kind: "data", hint, cause: message });

const firstBound = (source: string, plan: ReadPlan, context: ResourceContext) =>
  Effect.gen(function* () {
    if (plan.paged && context.resumeFrom !== undefined) {
      const key = yield* decodePosition(context.resumeFrom, plan.orderKey.length).pipe(
        Effect.mapError((detail) =>
          dataFault(
            source,
            plan.table,
            `Table "${plan.table}" cannot resume from its stored position: ${detail}.`,
            "Run with restart: true to start again from the last completed cursor.",
          ),
        ),
      );

      return { kind: "after", key } satisfies Bound;
    }

    return context.lastValue === undefined
      ? ({ kind: "start" } satisfies Bound)
      : ({ kind: "from", value: context.lastValue } satisfies Bound);
  });

const pageItems = (
  source: string,
  plan: ReadPlan,
  rows: ReadonlyArray<SourceRow>,
): Effect.Effect<readonly [ReadonlyArray<Item>, Bound | undefined], SqlReadError> => {
  const last = rows.length < plan.pageSize ? undefined : rows.at(-1);

  if (!plan.paged || last === undefined) {
    return Effect.succeed([rows, undefined]);
  }

  const next = keyOf(plan, last);

  return next.kind === "invalid"
    ? Effect.fail(
        dataFault(
          source,
          plan.table,
          `Table "${plan.table}" has a row whose order key column "${next.column}" is NULL or not a plain value, so its pages cannot continue after it.`,
          `Give "${next.column}" a value in every row, or read a table whose cursor and primaryKey columns are never NULL.`,
        ),
      )
    : Effect.succeed([[...rows, encodePosition(next.key)], { kind: "after", key: next.key }]);
};

export const stripLoadId = (rows: ReadonlyArray<SourceRow>): ReadonlyArray<SourceRow> => {
  const first = rows[0];

  if (first === undefined || !(LOAD_ID_COLUMN in first)) {
    return rows;
  }

  return rows.map((row) =>
    Object.fromEntries(Object.entries(row).filter(([column]) => column !== LOAD_ID_COLUMN)),
  );
};

const pages = (source: string, plan: ReadPlan, context: ResourceContext) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { dialect, query, reading } = yield* SqlReader;
      const table = reading === undefined ? undefined : yield* reading(plan.table);
      const first = yield* firstBound(source, plan, context);

      return Stream.unfold<Bound | undefined, ReadonlyArray<Item>, Fault, never>(first, (bound) =>
        bound === undefined
          ? Effect.undefined
          : query(pageStatement(dialect, plan, bound, table)).pipe(
              Effect.flatMap((rows) => pageItems(source, plan, stripLoadId(rows))),
            ),
      );
    }),
  );

export const sqlSource = (options: SqlSourceOptions): SqlSource => {
  const readError = (table: string, subject: string, cause: unknown) => {
    const classification = options.classify(cause);

    return new SqlReadError({
      source: options.name,
      table,
      message: `${subject} from ${options.name} failed: ${describe(cause)}`,
      kind: classification?.kind ?? "unknown",
      hint: classification?.hint,
      cause,
    });
  };

  const listTables = Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(options.reader);

      return yield* Context.get(context, SqlReader).tables;
    }),
  );

  const table: SqlSource["table"] = (name, tableOptions = {}) => {
    const pageSize = tableOptions.pageSize ?? DEFAULT_PAGE_SIZE;

    if (!(Number.isSafeInteger(pageSize) && pageSize > 0)) {
      throw new TypeError(`pageSize must be a positive integer, got ${String(pageSize)}.`);
    }

    const plan = readPlan(name, {
      primaryKey: toKeyList(tableOptions.primaryKey),
      cursorField: tableOptions.cursor?.field,
      pageSize,
    });
    const toReadError = (fault: Fault) =>
      fault._tag === "SqlReadError"
        ? fault
        : readError(name, `Reading table "${name}"`, fault.cause);

    return coreResource<ResourceItems, SourceRow>(name, {
      ...tableOptions,
      load: (context) =>
        Stream.toAsyncIterable(
          pages(options.name, plan, context).pipe(
            Stream.provide(options.reader),
            Stream.mapError(toReadError),
          ),
        ),
    });
  };

  return {
    table,
    tables: (tablesOptions = {}) =>
      run(
        listTables.pipe(
          Effect.mapError(
            (error) =>
              new DriverError({ cause: readError("*", "Listing the tables", error.cause) }),
          ),
          Effect.flatMap((found) =>
            attempt(() => {
              const discovery = discover(found, tablesOptions.configure);

              if (discovery.kind === "invalid") {
                throw dataFault(options.name, discovery.table, discovery.message, discovery.hint);
              }

              return discovery.tables.map((entry) => table(entry.name, entry.options));
            }),
          ),
        ),
      ),
  };
};
