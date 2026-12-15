import type { Row, TableSchema } from "@datatap/core";
import { DriverError } from "@datatap/core/internal";
import { Effect, Layer, Schema } from "effect";

import type { SqlCatalog } from "./catalog.ts";
import type { SqlDialect } from "./dialect.ts";
import { SqlDriver } from "./driver.ts";
import type { SqlStatement } from "./statement.ts";
import { writeRows } from "./tables.ts";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const ColumnTypeSpec = Schema.Literals(["text", "bigint", "double", "bool", "timestamp", "json"]);

export const TableSpec = Schema.Struct({
  name: Schema.Literals(["events", 'we"ird', "a b"]),
  write: Schema.Literals(["append", "replace", "merge"]),
  keys: Schema.Array(ColumnTypeSpec).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  others: Schema.Array(ColumnTypeSpec).check(Schema.isMaxLength(3)),
});

export type TableSpec = typeof TableSpec.Type;

export const tableOf = (spec: TableSpec): TableSchema => ({
  name: spec.name,
  writeDisposition: spec.write,
  columns: [
    ...spec.keys.map((type, index) => ({ name: `k${index}`, type, primaryKey: true })),
    ...spec.others.map((type, index) => ({ name: `o${index}`, type, primaryKey: false })),
  ],
});

export const DialectSpec = Schema.Struct({
  schema: Schema.Literals(["", "app."]),
  placeholders: Schema.Literals(["?", "$"]),
  maxParameters: intBetween(1, 40),
});

export type DialectSpec = typeof DialectSpec.Type;

export const dialectOf = ({ schema, placeholders, maxParameters }: DialectSpec): SqlDialect => ({
  table: (name) => `${schema}T<${name}>`,
  identifier: (name) => `C<${name}>`,
  types: {
    text: "ty_text",
    bigint: "ty_bigint",
    double: "ty_double",
    bool: "ty_bool",
    timestamp: "ty_timestamp",
    json: "ty_json",
  },
  keyTypes: {
    text: "key_text",
    bigint: "key_bigint",
    double: "key_double",
    bool: "key_bool",
    timestamp: "key_timestamp",
    json: "key_json",
  },
  stateTypes: { state: "ty_state", updatedAt: "ty_updated" },
  placeholder: (position) => (placeholders === "?" ? "?" : `$${position}`),
  maxParameters,
  value: (type, value) => (value === undefined ? `${type}:missing` : `${type}:${String(value)}`),
  onConflict: (keys, updates) => ` UPSERT[${keys.join(",")}|${updates.join(",")}]`,
  stateText: (column) => `TEXT<${column}>`,
  nullsFirst: (column) => `FIRST<${column}>`,
  stateTableExists: { sql: "STATE TABLE EXISTS", values: [] },
});

const TEST_CATALOG: SqlCatalog = {
  columns: (table) => ({ sql: `COLUMNS OF ${table}`, values: [] }),
  physical: (name) => `P<${name}>`,
};

export const RowsSpec = Schema.Struct({
  count: intBetween(0, 25),
  leaving: Schema.Literals(["nothing out", "every third column out", "everything out"]),
});

export type RowsSpec = typeof RowsSpec.Type;

export const rowsOf = (table: TableSchema, { count, leaving }: RowsSpec): ReadonlyArray<Row> =>
  Array.from({ length: count }, (_, index) =>
    Object.fromEntries(
      table.columns.flatMap(({ name }, column) =>
        leaving === "everything out" || (leaving === "every third column out" && column % 3 === 0)
          ? []
          : [[name, `${index}.${name}`] as const],
      ),
    ),
  );

export const placeholdersIn = (sql: string) => sql.match(/\$\d+|\?/g) ?? [];

export const TEST_DIALECT = dialectOf({ schema: "", placeholders: "?", maxParameters: 3 });

export const show = (statement: SqlStatement) =>
  statement.values.length === 0
    ? statement.sql
    : `${statement.sql} [${statement.values.map(String).join(", ")}]`;

export interface DriverScript {
  readonly rows?: (statement: SqlStatement) => ReadonlyArray<unknown>;
  readonly beforeOpen?: Effect.Effect<void, DriverError>;
  readonly onCommit?: Effect.Effect<void, DriverError>;
  readonly onRollback?: Effect.Effect<void, DriverError>;
}

export const withDriver = (script: DriverScript = {}) => {
  const log: Array<string> = [];
  const note = (entry: string) =>
    Effect.sync(() => {
      log.push(entry);
    });
  const driver = SqlDriver.of({
    dialect: TEST_DIALECT,
    catalog: TEST_CATALOG,
    execute: (statement) => note(`execute ${show(statement)}`),
    query: (statement) =>
      note(`query ${show(statement)}`).pipe(Effect.as(script.rows?.(statement) ?? [])),
    write: (table, rows, mode) =>
      Effect.forEach(
        writeRows(TEST_DIALECT, table, rows, mode),
        (statement) => note(`execute ${show(statement)}`),
        { concurrency: 1 },
      ),
    open: (table) =>
      note(`open ${table}`).pipe(
        Effect.andThen(script.beforeOpen ?? Effect.void),
        Effect.as({
          commit: note("commit").pipe(Effect.andThen(script.onCommit ?? Effect.void)),
          rollback: note("rollback").pipe(Effect.andThen(script.onRollback ?? Effect.void)),
        }),
      ),
  });

  return { log, driver, layer: Layer.succeed(SqlDriver, driver) };
};

export const failure = (message: string) => new DriverError({ cause: new Error(message) });
