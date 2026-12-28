import { attempt, attemptPromise, toUtcTimestamp } from "@datatap/core/internal";
import { catalogOf, decimalOf, integerOf, isoTimestamptz, SqlReader } from "@datatap/sql";
import type { SourceRow, SourceValue } from "@datatap/sql";
import { DuckDBTypeId } from "@duckdb/node-api";
import type { DuckDBConnection, Json } from "@duckdb/node-api";
import { Effect, Layer, Predicate } from "effect";

import { DuckdbConnection } from "./connection.ts";
import type { DuckdbLocation } from "./connection.ts";
import { duckdbDialect } from "./dialect.ts";

const INT64_MIN = -(2n ** 63n);

const INT64_MAX = 2n ** 63n - 1n;

const integerText = (text: string): SourceValue => {
  const value = BigInt(text);

  return value >= INT64_MIN && value <= INT64_MAX ? integerOf(value) : text;
};

const textual =
  (decode: (text: string) => SourceValue) =>
  (value: Json): SourceValue =>
    Predicate.isString(value) ? decode(value) : value;

const DECODERS: Partial<Record<DuckDBTypeId, (value: Json) => SourceValue>> = {
  [DuckDBTypeId.BIGINT]: textual(integerText),
  [DuckDBTypeId.UBIGINT]: textual(integerText),
  [DuckDBTypeId.HUGEINT]: textual(integerText),
  [DuckDBTypeId.DECIMAL]: textual(decimalOf),
  [DuckDBTypeId.TIMESTAMP_TZ]: textual(isoTimestamptz),
};

const CATALOG = `SELECT t.table_name AS "table", c.column_name AS "column", c.is_nullable AS nullable,
  CAST(list_position(k.constraint_column_names, c.column_name) AS INTEGER) AS "keyPosition"
FROM duckdb_tables() t
JOIN duckdb_columns() c ON c.database_oid = t.database_oid AND c.schema_oid = t.schema_oid AND c.table_oid = t.table_oid
LEFT JOIN duckdb_constraints() k ON k.database_oid = t.database_oid AND k.table_oid = t.table_oid AND k.constraint_type = 'PRIMARY KEY'
WHERE t.database_name = current_database() AND t.schema_name = current_schema() AND NOT t.internal AND left(t.table_name, 9) <> '_datatap_'
ORDER BY t.table_name, c.column_index`;

const LAKE_DECODERS: typeof DECODERS = {
  ...DECODERS,
  [DuckDBTypeId.TIMESTAMP_TZ]: textual((text) => toUtcTimestamp(isoTimestamptz(text))),
};

const readerOn = (
  connection: DuckDBConnection,
  dialect: SqlReader["Service"]["dialect"],
  types: typeof DECODERS,
) =>
  SqlReader.of({
    dialect,
    tables: attemptPromise(() => connection.runAndReadAll(CATALOG)).pipe(
      Effect.flatMap((result) => attempt(() => result.getRowObjectsJson())),
      Effect.flatMap(catalogOf),
    ),
    query: (statement) =>
      attemptPromise(() => connection.runAndReadAll(statement.sql, [...statement.values])).pipe(
        Effect.flatMap((result) =>
          attempt(() => {
            const decoders = result.columnTypes().map((type) => types[type.typeId]);
            const names = result.columnNames();

            return result
              .getRowObjectsJson()
              .map((row): SourceRow =>
                Object.fromEntries(
                  names.map((name, index) => [
                    name,
                    decoders[index]?.(row[name] ?? null) ?? row[name] ?? null,
                  ]),
                ),
              );
          }),
        ),
      ),
  });

export const duckdbReader = (location: DuckdbLocation) =>
  Layer.effect(
    SqlReader,
    Effect.map(DuckdbConnection, ({ connection }) => readerOn(connection, duckdbDialect, DECODERS)),
  ).pipe(Layer.provide(DuckdbConnection.layer(location)));

export const lakeReader = (version?: bigint) =>
  Layer.effect(
    SqlReader,
    Effect.map(DuckdbConnection, ({ connection }) =>
      readerOn(
        connection,
        version === undefined
          ? duckdbDialect
          : {
              ...duckdbDialect,
              table: (name) => `${duckdbDialect.table(name)} AT (VERSION => ${version})`,
            },
        LAKE_DECODERS,
      ),
    ),
  );
