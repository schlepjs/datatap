import { attempt, DriverError } from "@datatap/core/internal";
import { integerOf, SqlReader, tablesOfColumns } from "@datatap/sql";
import type { SourceRow, SourceValue } from "@datatap/sql";
import { Effect, Layer, Predicate, Schema } from "effect";
import type { SQLOutputValue } from "node:sqlite";

import { retryWhileBusy } from "./busy.ts";
import { SqliteDatabase } from "./connection.ts";
import type { SqliteLocation } from "./connection.ts";
import { sqliteDialect } from "./dialect.ts";
import { bindable, prepared } from "./statements.ts";

const hexOf = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const decodeValue = (value: SQLOutputValue): SourceValue => {
  if (typeof value === "bigint") {
    return integerOf(value);
  }

  return Predicate.isUint8Array(value) ? hexOf(value) : value;
};

const decodeRow = (row: Record<string, SQLOutputValue>): SourceRow =>
  Object.fromEntries(Object.entries(row).map(([column, value]) => [column, decodeValue(value)]));

const CATALOG = `SELECT m.name AS "table", p.name AS "column",
  CASE
    WHEN p."notnull" = 1 THEN 0
    WHEN p.pk > 0 AND (t.wr = 1 OR (upper(p.type) = 'INTEGER' AND (SELECT count(*) FROM pragma_table_info(m.name) WHERE pk > 0) = 1)) THEN 0
    ELSE 1
  END AS nullable,
  p.pk AS keyPosition
FROM sqlite_master m
JOIN pragma_table_list t ON t.name = m.name AND t.schema = 'main'
JOIN pragma_table_info(m.name) p
WHERE m.type = 'table' AND substr(m.name, 1, 9) <> '_datatap_' AND substr(m.name, 1, 7) <> 'sqlite_'
ORDER BY m.name, p.cid`;

const CatalogRows = Schema.Array(
  Schema.Struct({
    table: Schema.String,
    column: Schema.String,
    nullable: Schema.BigInt,
    keyPosition: Schema.BigInt,
  }),
);

const decodeCatalog = Schema.decodeUnknownEffect(CatalogRows);

export const sqliteReader = (location: SqliteLocation, busyTimeoutMs: number) =>
  Layer.effect(
    SqlReader,
    Effect.gen(function* () {
      const database = yield* SqliteDatabase;
      const retryBusy = retryWhileBusy(busyTimeoutMs);

      return SqlReader.of({
        dialect: sqliteDialect,
        tables: retryBusy(
          attempt(() => {
            const statement = database.prepare(CATALOG);

            statement.setReadBigInts(true);

            return statement.all();
          }),
        ).pipe(
          Effect.flatMap((rows) =>
            decodeCatalog(rows).pipe(Effect.mapError((cause) => new DriverError({ cause }))),
          ),
          Effect.map((rows) =>
            tablesOfColumns(
              rows.map((row) => ({
                table: row.table,
                column: row.column,
                nullable: row.nullable === 1n,
                keyPosition: row.keyPosition > 0n ? Number(row.keyPosition) : undefined,
              })),
            ),
          ),
        ),
        query: (statement) =>
          retryBusy(
            attempt(() =>
              prepared(database, statement)
                .all(...bindable(statement))
                .map(decodeRow),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(SqliteDatabase.layer(location)));
