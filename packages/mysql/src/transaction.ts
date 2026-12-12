import type { Row, SchemaChange, TableSchema } from "@datatap/core";
import { DriverError } from "@datatap/core/internal";
import type { EffectConnection, EffectTransaction } from "@datatap/core/internal";
import {
  addColumn,
  createStateTable,
  createTable,
  readState,
  truncate,
  writeRows,
  writeState,
} from "@datatap/sql";
import type { SqlStatement } from "@datatap/sql";
import { DateTime, Effect, Schema } from "effect";

import { MysqlClient } from "./connection.ts";
import {
  databaseExists,
  datetimeOf,
  mysqlDialect,
  storedKeyTypes,
  storedTypes,
} from "./dialect.ts";
import { identifier, quote } from "./identifiers.ts";
import { acquireLock, releaseLock } from "./lock-statements.ts";
import { firstRow, observation } from "./observation.ts";
import {
  createStage,
  deleteStaged,
  dropStage,
  moveRows,
  stagedRow,
  stageOf,
} from "./statements.ts";

interface Claimed {
  readonly kind: "claimed";
  readonly table: string;
  readonly changes: ReadonlyArray<SchemaChange>;
  readonly emptied: TableSchema | undefined;
  readonly staged: TableSchema | undefined;
  readonly state: { readonly text: string; readonly updatedAt: string } | undefined;
}

type Phase = { readonly kind: "idle" } | Claimed | { readonly kind: "closed" };

const StateRows = Schema.Array(Schema.Struct({ state: Schema.String }));

const Granted = Schema.Tuple([Schema.Struct({ granted: Schema.Literal(1) })]);

const Columns = Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String }));

const Indexes = Schema.Array(Schema.Struct({ columns: Schema.Array(Schema.String) }));

const decodeOrFail = <A, I>(schema: Schema.Codec<A, I>) => {
  const decode = Schema.decodeUnknownEffect(schema);

  return (input: unknown) =>
    decode(input).pipe(Effect.mapError((cause) => new DriverError({ cause })));
};

const decodeStateRows = decodeOrFail(StateRows);

const decodeGranted = decodeOrFail(Granted);

const decodeColumns = decodeOrFail(Columns);

const decodeIndexes = decodeOrFail(Indexes);

const sortedText = (names: ReadonlyArray<string>) => JSON.stringify(names.toSorted());

const cleanUp = Effect.fnUntraced(function* (
  steps: ReadonlyArray<Effect.Effect<void, DriverError>>,
  message: string,
) {
  for (const step of steps) {
    yield* Effect.ignore(step, { log: "Warn", message });
  }
});

const listColumns = (database: string, table: string): SqlStatement => ({
  sql: "SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = ? AND table_name = ?",
  values: [identifier(database), identifier(table)],
});

const uniqueIndexes = (database: string, table: string): SqlStatement => ({
  sql: "SELECT JSON_ARRAYAGG(column_name) AS columns FROM information_schema.statistics WHERE table_schema = ? AND table_name = ? AND non_unique = 0 GROUP BY index_name HAVING COUNT(sub_part) = 0",
  values: [identifier(database), identifier(table)],
});

const failure = (message: string) => new DriverError({ cause: new Error(message) });

export const mysqlConnection = Effect.gen(function* () {
  const client = yield* MysqlClient;
  const { database } = client;
  const dialect = mysqlDialect(database);

  const run = (statement: SqlStatement) => client.execute(statement.sql, statement.values);

  const ask = (statement: SqlStatement) => client.query(statement.sql, statement.values);

  const lock = (parts: ReadonlyArray<string>) =>
    ask(acquireLock(parts)).pipe(Effect.flatMap(decodeGranted), Effect.asVoid);

  const unlock = (parts: ReadonlyArray<string>) =>
    run(releaseLock(parts)).pipe(
      Effect.ignore({ log: "Warn", message: "Releasing a MySQL lock failed" }),
    );

  const SETUP = ["datatap-setup", database];

  const lockOf = (table: string) => ["datatap-table", database, table];

  yield* lock(SETUP);
  yield* Effect.gen(function* () {
    if ((yield* ask(databaseExists(database))).length === 0) {
      yield* client.execute(`CREATE DATABASE ${quote(database)}`);
    }

    if ((yield* ask(dialect.stateTableExists)).length === 0) {
      yield* run(createStateTable(dialect));
    }
  }).pipe(Effect.ensuring(unlock(SETUP)));

  const storedState = (table: string) =>
    ask(readState(dialect, table)).pipe(
      Effect.flatMap(decodeStateRows),
      Effect.map((rows) => rows[0]?.state),
    );

  const observeTable = (expected: TableSchema, staged: ReadonlyArray<SchemaChange>) =>
    ask(listColumns(database, expected.name)).pipe(
      Effect.flatMap(decodeColumns),
      Effect.map((real) => observation(expected, real, staged)),
    );

  const ensureColumns = Effect.fnUntraced(function* (change: SchemaChange) {
    const { table } = change;
    const stored = new Map(
      (yield* ask(listColumns(database, table.name)).pipe(Effect.flatMap(decodeColumns))).map(
        ({ name, type }) => [name, type] as const,
      ),
    );
    const columns = change.kind === "create-table" ? table.columns : change.columns;

    if (change.kind === "create-table" && stored.size === 0) {
      return yield* run(createTable(dialect, table));
    }

    for (const column of columns) {
      const present = stored.get(identifier(column.name));
      const expected =
        table.writeDisposition === "merge" && column.primaryKey
          ? storedKeyTypes[column.type]
          : storedTypes[column.type];

      if (present === undefined) {
        yield* run(addColumn(dialect, table, column));
      } else if (present !== expected) {
        return yield* failure(
          `Column "${column.name}" of table "${table.name}" is ${present} in MySQL, but datatap needs ${expected}. Drop the table or the column, or fix its type, then run again.`,
        );
      }
    }
  });

  const requireMergeKey = Effect.fnUntraced(function* (table: TableSchema) {
    const keys = table.columns.filter((column) => column.primaryKey).map(({ name }) => name);
    const wanted = sortedText(keys.map(identifier));
    const indexes = yield* ask(uniqueIndexes(database, table.name)).pipe(
      Effect.flatMap(decodeIndexes),
    );

    if (!indexes.some(({ columns }) => sortedText(columns) === wanted)) {
      return yield* failure(
        `Table "${table.name}" has no PRIMARY KEY or UNIQUE index on exactly its merge key (${keys.join(", ")}) in MySQL, so a merge would add rows again instead of updating them. Add one, for example ALTER TABLE ${dialect.table(table.name)} ADD PRIMARY KEY (${keys.map((key) => dialect.identifier(key)).join(", ")}), or drop the table, then run again.`,
      );
    }
  });

  const transaction = (): EffectTransaction => {
    let phase: Phase = { kind: "idle" };

    const claimed = <A>(use: (open: Claimed) => Effect.Effect<A, DriverError>) =>
      Effect.suspend(() =>
        phase.kind === "claimed"
          ? use(phase)
          : Effect.fail(failure("A MySQL transaction writes only after it claims its table.")),
      );

    const update = (change: (open: Claimed) => Claimed) =>
      claimed((open) =>
        Effect.sync(() => {
          phase = change(open);
        }),
      );

    const acquire = (table: string) =>
      Effect.uninterruptibleMask((restore) =>
        restore(lock(lockOf(table)).pipe(Effect.onInterrupt(() => client.destroy))).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              phase = {
                kind: "claimed",
                table,
                changes: [],
                emptied: undefined,
                staged: undefined,
                state: undefined,
              };
            }),
          ),
        ),
      );

    const shapeStage = Effect.fnUntraced(function* (
      existing: TableSchema | undefined,
      table: TableSchema,
    ) {
      if (existing === undefined) {
        yield* run(dropStage(dialect));

        return yield* run(createStage(dialect, table));
      }

      const present = new Set(existing.columns.map(({ name }) => name));

      for (const column of table.columns.filter(({ name }) => !present.has(name))) {
        yield* run(addColumn(dialect, stageOf(table), column));
      }
    });

    const write = (
      table: TableSchema,
      rows: ReadonlyArray<Row>,
      mode: "insert" | "upsert",
      deleted: boolean,
    ) =>
      claimed((open) =>
        Effect.gen(function* () {
          yield* shapeStage(open.staged, table);
          phase = { ...open, staged: table };

          const staged = rows.map((row) => stagedRow(table, row, deleted));

          for (const statement of writeRows(dialect, stageOf(table), staged, mode)) {
            yield* run(statement);
          }
        }),
      );

    const finish = Effect.fnUntraced(function* (open: Claimed) {
      for (const change of open.changes) {
        yield* ensureColumns(change);
      }

      if (open.staged?.writeDisposition === "merge") {
        yield* requireMergeKey(open.staged);
      }

      yield* client.execute("START TRANSACTION");

      if (open.emptied !== undefined) {
        yield* run(truncate(dialect, open.emptied));
      }

      if (open.staged !== undefined) {
        if (open.staged.writeDisposition === "merge") {
          yield* run(deleteStaged(dialect, open.staged));
        }

        yield* run(moveRows(dialect, open.staged));
      }

      if (open.state !== undefined) {
        yield* run(
          writeState(dialect, open.table, open.state.text, datetimeOf(open.state.updatedAt)),
        );
      }

      yield* client.execute("COMMIT");
      phase = { kind: "closed" };
      yield* cleanUp(
        [run(dropStage(dialect)), unlock(lockOf(open.table))],
        "Cleaning up after a MySQL commit failed",
      );
    });

    const abandon = (open: Claimed) =>
      Effect.flatMap(client.destroyed, (gone) =>
        gone
          ? Effect.void
          : cleanUp(
              [client.execute("ROLLBACK"), run(dropStage(dialect)), unlock(lockOf(open.table))],
              "Cleaning up after a MySQL rollback failed",
            ),
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            phase = { kind: "closed" };
          }),
        ),
      );

    return {
      claim: (table) =>
        Effect.suspend(() => (phase.kind === "idle" ? acquire(table) : Effect.void)).pipe(
          Effect.andThen(storedState(table)),
        ),
      observe: (expected) =>
        Effect.suspend(() => observeTable(expected, phase.kind === "claimed" ? phase.changes : [])),
      hasRows: (table) =>
        ask(firstRow(dialect, table)).pipe(Effect.map(({ length }) => length > 0)),
      applySchemaChanges: (changes) =>
        update((open) => ({ ...open, changes: [...open.changes, ...changes] })),
      truncate: (table) => update((open) => ({ ...open, emptied: table })),
      insert: (table, rows) => write(table, rows, "insert", false),
      upsert: (table, rows) => write(table, rows, "upsert", false),
      delete: (table, keys) =>
        table.writeDisposition === "merge"
          ? write(table, keys, "upsert", true)
          : Effect.fail(
              failure(`Table "${table.name}" is not a merge table, so it has no keys to delete.`),
            ),
      writeState: (_table, state) =>
        Effect.flatMap(DateTime.now, (now) =>
          update((open) => ({
            ...open,
            state: { text: state, updatedAt: DateTime.formatIso(now) },
          })),
        ),
      commit: Effect.suspend(() => (phase.kind === "claimed" ? finish(phase) : Effect.void)),
      rollback: Effect.suspend(() => (phase.kind === "claimed" ? abandon(phase) : Effect.void)),
    };
  };

  const connection: EffectConnection = {
    readState: storedState,
    observe: (expected) => observeTable(expected, []),
    begin: Effect.sync(transaction),
  };

  return connection;
});
