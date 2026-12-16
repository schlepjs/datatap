import type { Row, TableSchema } from "@datatap/core";
import type { DriverError } from "@datatap/core/internal";
import { Context, Effect } from "effect";

import type { SqlCatalog } from "./catalog.ts";
import type { SqlDialect } from "./dialect.ts";
import type { SqlStatement } from "./statement.ts";
import { writeRows } from "./tables.ts";

export interface OpenTransaction {
  readonly commit: Effect.Effect<void, DriverError>;
  readonly rollback: Effect.Effect<void, DriverError>;
}

export class SqlDriver extends Context.Service<
  SqlDriver,
  {
    readonly dialect: SqlDialect;
    readonly catalog: SqlCatalog;
    readonly execute: (statement: SqlStatement) => Effect.Effect<void, DriverError>;
    readonly query: (statement: SqlStatement) => Effect.Effect<ReadonlyArray<unknown>, DriverError>;
    readonly write: (
      table: TableSchema,
      rows: ReadonlyArray<Row>,
      mode: "insert" | "upsert",
    ) => Effect.Effect<void, DriverError>;
    readonly open: (table: string) => Effect.Effect<OpenTransaction, DriverError>;
  }
>()("@datatap/sql/driver/SqlDriver") {}

export const writeWithStatements =
  (dialect: SqlDialect, execute: (statement: SqlStatement) => Effect.Effect<void, DriverError>) =>
  (table: TableSchema, rows: ReadonlyArray<Row>, mode: "insert" | "upsert") =>
    Effect.forEach(writeRows(dialect, table, rows, mode), execute, {
      concurrency: 1,
      discard: true,
    });
