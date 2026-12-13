import { DescribedError } from "@datatap/core";
import { DriverError } from "@datatap/core/internal";
import { decimalOf, integerOf, isoTimestamptz, SqlReader, tablesOfColumns } from "@datatap/sql";
import type { SourceRow, SourceValue } from "@datatap/sql";
import { Effect, Layer, Predicate, Schema } from "effect";
import { types } from "pg";
import type { CustomTypesConfig } from "pg";

import { PostgresClient } from "./connection.ts";
import type { PostgresLocation } from "./connection.ts";
import { postgresDialect } from "./dialect.ts";

type Parser = (text: string) => SourceValue;

const OVERRIDES = new Map<number, Parser>([
  [types.builtins.INT8, (text) => integerOf(BigInt(text))],
  [types.builtins.NUMERIC, decimalOf],
  [types.builtins.TIMESTAMPTZ, isoTimestamptz],
  [types.builtins.TIMESTAMP, (text) => text],
  [types.builtins.DATE, (text) => text],
  [types.builtins.BYTEA, (text) => text],
]);

const parserFor = (oid: number) => {
  const standard: unknown = types.getTypeParser(oid);

  return OVERRIDES.get(oid) ?? (Predicate.isFunction(standard) ? standard : String);
};

const READ_TYPES: CustomTypesConfig = { getTypeParser: parserFor };

const CATALOG = `SELECT c.relname AS "table", a.attname AS "column", NOT a.attnotnull AS nullable, k.pos::int AS "keyPosition"
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
LEFT JOIN pg_catalog.pg_index i ON i.indrelid = c.oid AND i.indisprimary
LEFT JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, pos) ON k.attnum = a.attnum
WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND left(c.relname, 9) <> '_datatap_'
ORDER BY c.relname, a.attnum`;

const CatalogRows = Schema.Array(
  Schema.Struct({
    table: Schema.String,
    column: Schema.String,
    nullable: Schema.Boolean,
    keyPosition: Schema.NullOr(Schema.Finite),
  }),
);

const decodeCatalog = Schema.decodeUnknownEffect(CatalogRows);

export const postgresReader = (location: PostgresLocation, schema: string) =>
  Layer.effect(
    SqlReader,
    Effect.gen(function* () {
      const { run } = yield* PostgresClient;
      const style = yield* run<{ readonly DateStyle: string }>("SHOW datestyle");
      const datestyle = style.rows[0]?.DateStyle ?? "";

      if (!datestyle.startsWith("ISO")) {
        return yield* new DriverError({
          cause: new DescribedError({
            message: `Postgres reads need DateStyle to start with ISO, found "${datestyle}". Run SET datestyle = 'ISO, MDY' or ALTER ROLE ... SET datestyle = 'ISO, MDY'.`,
          }),
        });
      }

      return SqlReader.of({
        dialect: postgresDialect(schema),
        tables: run(CATALOG, [schema]).pipe(
          Effect.flatMap((result) =>
            decodeCatalog(result.rows).pipe(Effect.mapError((cause) => new DriverError({ cause }))),
          ),
          Effect.map((rows) =>
            tablesOfColumns(
              rows.map((row) => ({ ...row, keyPosition: row.keyPosition ?? undefined })),
            ),
          ),
        ),
        query: (statement) =>
          Effect.map(
            run<SourceRow>(statement.sql, statement.values, READ_TYPES),
            (result) => result.rows,
          ),
      });
    }),
  ).pipe(Layer.provide(PostgresClient.layer(location)));
