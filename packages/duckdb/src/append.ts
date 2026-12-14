import type { ColumnType, Row, TableSchema } from "@datatap/core";
import { attempt, attemptPromise } from "@datatap/core/internal";
import { conflictClause } from "@datatap/sql";
import type { DuckDBAppender, DuckDBConnection } from "@duckdb/node-api";
import { Effect } from "effect";

import { duckdbDialect } from "./dialect.ts";

type Cell = string | number | bigint | boolean;

const STAGE = "_datatap_stage";

const stage = `temp.main.${duckdbDialect.table(STAGE)}`;

const stageTypes = { ...duckdbDialect.types, timestamp: "VARCHAR" };

const appenders: Record<ColumnType, (appender: DuckDBAppender, value: Cell) => void> = {
  text: (appender, value) => appender.appendVarchar(String(value)),
  timestamp: (appender, value) => appender.appendVarchar(String(value)),
  json: (appender, value) => appender.appendVarchar(String(value)),
  bigint: (appender, value) => appender.appendBigInt(BigInt(value)),
  double: (appender, value) => appender.appendDouble(Number(value)),
  bool: (appender, value) => appender.appendBoolean(Boolean(value)),
};

const appendRows = (appender: DuckDBAppender, table: TableSchema, rows: ReadonlyArray<Row>) => {
  for (const row of rows) {
    for (const { name, type } of table.columns) {
      const value = duckdbDialect.value(type, row[name]);

      if (value === null) {
        appender.appendNull();
      } else {
        appenders[type](appender, value);
      }
    }
    appender.endRow();
  }
};

const runOn = (connection: DuckDBConnection) => (sql: string) =>
  attemptPromise(() => connection.run(sql));

const appended = (connection: DuckDBConnection, table: TableSchema, rows: ReadonlyArray<Row>) => {
  let closed = false;

  return Effect.acquireUseRelease(
    attemptPromise(() => connection.createAppender(STAGE, "main", "temp")),
    (appender) =>
      attempt(() => {
        appendRows(appender, table, rows);
        closed = true;
        appender.closeSync();
      }),
    (appender) =>
      closed
        ? Effect.void
        : attempt(() => appender.closeSync()).pipe(
            Effect.ignore({ log: "Warn", message: "Closing the appender failed" }),
          ),
  );
};

export const appendWriter =
  (connection: DuckDBConnection) =>
  (table: TableSchema, rows: ReadonlyArray<Row>, mode: "insert" | "upsert") => {
    const run = runOn(connection);
    const names = table.columns.map(({ name }) => duckdbDialect.identifier(name)).join(", ");
    const columns = table.columns
      .map(({ name, type }) => `${duckdbDialect.identifier(name)} ${stageTypes[type]}`)
      .join(", ");
    const conflict = mode === "upsert" ? conflictClause(duckdbDialect, table) : "";

    return rows.length === 0
      ? Effect.void
      : Effect.gen(function* () {
          yield* run(
            `CREATE OR REPLACE TEMPORARY TABLE ${duckdbDialect.table(STAGE)} (${columns})`,
          );
          yield* appended(connection, table, rows);
          yield* run(
            `INSERT INTO ${duckdbDialect.table(table.name)} (${names}) SELECT ${names} FROM ${stage}${conflict}`,
          );
          yield* run(`DROP TABLE ${stage}`);
        });
  };
