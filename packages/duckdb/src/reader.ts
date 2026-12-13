import { attemptPromise, DriverError } from "@datatap/core/internal";
import { decimalOf, integerOf, isoTimestamptz, SqlReader, tablesOfColumns } from "@datatap/sql";
import type { SourceRow, SourceValue } from "@datatap/sql";
import { DuckDBTypeId } from "@duckdb/node-api";
import type { Json } from "@duckdb/node-api";
import { Effect, Layer, Predicate, Schema } from "effect";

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

const CatalogRows = Schema.Array(
  Schema.Struct({
    table: Schema.String,
    column: Schema.String,
    nullable: Schema.Boolean,
    keyPosition: Schema.NullOr(Schema.Finite),
  }),
);

const decodeCatalog = Schema.decodeUnknownEffect(CatalogRows);

export const duckdbReader = (location: DuckdbLocation) =>
  Layer.effect(
    SqlReader,
    Effect.gen(function* () {
      const { connection } = yield* DuckdbConnection;

      return SqlReader.of({
        dialect: duckdbDialect,
        tables: attemptPromise(async () =>
          (await connection.runAndReadAll(CATALOG)).getRowObjectsJson(),
        ).pipe(
          Effect.flatMap((rows) =>
            decodeCatalog(rows).pipe(Effect.mapError((cause) => new DriverError({ cause }))),
          ),
          Effect.map((rows) =>
            tablesOfColumns(
              rows.map((row) => ({
                ...row,
                keyPosition:
                  row.keyPosition !== null && row.keyPosition > 0 ? row.keyPosition : undefined,
              })),
            ),
          ),
        ),
        query: (statement) =>
          attemptPromise(async () => {
            const result = await connection.runAndReadAll(statement.sql, [...statement.values]);
            const decoders = result.columnTypes().map((type) => DECODERS[type.typeId]);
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
      });
    }),
  ).pipe(Layer.provide(DuckdbConnection.layer(location)));
