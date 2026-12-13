import { DriverError } from "@datatap/core/internal";
import { decimalOf, integerOf, isoTimestamptz, SqlReader, tablesOfColumns } from "@datatap/sql";
import type { SourceValue, TableReading } from "@datatap/sql";
import { Effect, Layer, Predicate, Schema } from "effect";
import type { TypeCast } from "mysql2/promise";

import { MysqlClient } from "./connection.ts";
import type { MysqlLocation } from "./connection.ts";
import { mysqlDialect } from "./dialect.ts";
import { identifier, quote } from "./identifiers.ts";

type Parser = (text: string) => SourceValue;

const booleanOf: Parser = (text) => text !== "0";

const asText: Parser = (text) => text;

const PARSERS = new Map<string, Parser>([
  ["SHORT", Number],
  ["LONG", Number],
  ["INT24", Number],
  ["YEAR", Number],
  ["FLOAT", Number],
  ["DOUBLE", Number],
  ["LONGLONG", (text) => integerOf(BigInt(text))],
  ["DECIMAL", decimalOf],
  ["NEWDECIMAL", decimalOf],
  ["TIMESTAMP", (text) => isoTimestamptz(`${text}+00`)],
  ["DATETIME", asText],
  ["DATE", asText],
  ["TIME", asText],
]);

const READ_TYPES: TypeCast = (field, next) => {
  const parser =
    field.type === "TINY" ? (field.length === 1 ? booleanOf : Number) : PARSERS.get(field.type);

  if (parser === undefined) {
    const value = next();

    return Predicate.isUint8Array(value) ? `\\x${Buffer.from(value).toString("hex")}` : value;
  }

  const text = field.string();

  return text === null ? null : parser(text);
};

const Columns = Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String }));

const decodeColumns = Schema.decodeUnknownEffect(Columns);

const visibleColumns = (database: string, table: string) => ({
  sql: "SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND extra NOT LIKE '%INVISIBLE%' ORDER BY ordinal_position",
  values: [identifier(database), identifier(table)],
});

const CATALOG = `SELECT c.table_name AS table_name, c.column_name AS column_name, c.is_nullable AS is_nullable, s.seq_in_index AS key_position
FROM information_schema.columns c
JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
LEFT JOIN information_schema.statistics s ON s.table_schema = c.table_schema AND s.table_name = c.table_name AND s.index_name = 'PRIMARY' AND s.column_name = c.column_name
WHERE c.table_schema = ? AND LEFT(c.table_name, 9) <> '_datatap_' AND c.extra NOT LIKE '%INVISIBLE%'
ORDER BY c.table_name, c.ordinal_position`;

const CatalogRows = Schema.Array(
  Schema.Struct({
    table_name: Schema.String,
    column_name: Schema.String,
    is_nullable: Schema.String,
    key_position: Schema.NullOr(Schema.Finite),
  }),
);

const decodeCatalog = Schema.decodeUnknownEffect(CatalogRows);

const unhex = (placeholder: string) => `UNHEX(SUBSTRING(${placeholder}, 3))`;

const BYTES_FROM_HEX_TEXT: ReadonlyMap<string, (placeholder: string) => string> = new Map([
  ["binary", unhex],
  ["varbinary", unhex],
  ["tinyblob", unhex],
  ["blob", unhex],
  ["mediumblob", unhex],
  ["longblob", unhex],
  ["bit", (placeholder) => `CAST(CONV(SUBSTRING(${placeholder}, 3), 16, 10) AS UNSIGNED)`],
]);

const selected = ({ name, type }: { readonly name: string; readonly type: string }) =>
  type === "float" ? `CAST(${quote(name)} AS DOUBLE) AS ${quote(name)}` : quote(name);

export const mysqlReader = (location: MysqlLocation, database: string | undefined) =>
  Layer.effect(
    SqlReader,
    Effect.gen(function* () {
      const client = yield* MysqlClient;

      return SqlReader.of({
        dialect: mysqlDialect(client.database),
        query: (statement) => client.query(statement.sql, statement.values, READ_TYPES),
        tables: client.query(CATALOG, [client.database]).pipe(
          Effect.flatMap((rows) =>
            decodeCatalog(rows).pipe(Effect.mapError((cause) => new DriverError({ cause }))),
          ),
          Effect.map((rows) =>
            tablesOfColumns(
              rows.map((row) => ({
                table: row.table_name,
                column: row.column_name,
                nullable: row.is_nullable === "YES",
                keyPosition: row.key_position ?? undefined,
              })),
            ),
          ),
        ),
        reading: (table) => {
          const { sql, values } = visibleColumns(client.database, table);

          return client.query(sql, values).pipe(
            Effect.flatMap((rows) =>
              decodeColumns(rows).pipe(Effect.mapError((cause) => new DriverError({ cause }))),
            ),
            Effect.map((columns): TableReading => {
              const types = new Map(columns.map(({ name, type }) => [name, type]));

              return {
                columns: columns.length === 0 ? "*" : columns.map(selected).join(", "),
                keyPlaceholder: (column, placeholder) =>
                  BYTES_FROM_HEX_TEXT.get(types.get(column) ?? "")?.(placeholder) ?? placeholder,
              };
            }),
          );
        },
      });
    }),
  ).pipe(Layer.provide(MysqlClient.layer(location, database)));
