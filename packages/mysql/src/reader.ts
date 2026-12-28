import { DriverError } from "@datatap/core/internal";
import { catalogOf, SqlReader } from "@datatap/sql";
import type { SqlValue, TableReading } from "@datatap/sql";
import { Effect, Layer, Predicate, Schema } from "effect";
import type { TypeCast } from "mysql2/promise";

import { MysqlClient } from "./connection.ts";
import { mysqlDialect } from "./dialect.ts";
import { identifier, quote } from "./identifiers.ts";
import { PARSERS } from "./values.ts";

const booleanOf = (text: string) => text !== "0";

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

const CATALOG = `SELECT c.table_name AS \`table\`, c.column_name AS \`column\`, c.is_nullable = 'YES' AS nullable, s.seq_in_index AS keyPosition
FROM information_schema.columns c
JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
LEFT JOIN information_schema.statistics s ON s.table_schema = c.table_schema AND s.table_name = c.table_name AND s.index_name = 'PRIMARY' AND s.column_name = c.column_name
WHERE c.table_schema = ? AND LEFT(c.table_name, 9) <> '_datatap_' AND c.extra NOT LIKE '%INVISIBLE%'
ORDER BY c.table_name, c.ordinal_position`;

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

const DAY = /^(\d{4})-(\d{2})-(\d{2})(?: \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)?$/;

const twoDigits = (value: number) => String(value).padStart(2, "0");

const realDaysAround = (value: SqlValue) => {
  const [, year = "", month = "", day] = DAY.exec(String(value)) ?? [];
  const sameCalendar = year === "0000" ? 2001 : 2000 + (Number(year) % 400);
  const lastDay = new Date(Date.UTC(sameCalendar, Number(month), 0)).getUTCDate();

  return Number(day) > lastDay
    ? {
        before: `'${year}-${month}-${twoDigits(lastDay)}'`,
        after: `'${year}-${twoDigits(Number(month) + 1)}-01'`,
      }
    : undefined;
};

const DAY_TYPES = new Set(["date", "datetime"]);

const selected = ({ name, type }: { readonly name: string; readonly type: string }) =>
  type === "float" ? `CAST(${quote(name)} AS DOUBLE) AS ${quote(name)}` : quote(name);

export const mysqlReading =
  (client: (typeof MysqlClient)["Service"], database: string) => (table: string) => {
    const dialect = mysqlDialect(database);
    const { sql, values } = visibleColumns(database, table);

    return client.query(sql, values).pipe(
      Effect.flatMap((rows) =>
        decodeColumns(rows).pipe(Effect.mapError((cause) => new DriverError({ cause }))),
      ),
      Effect.map((columns): TableReading => {
        const types = new Map(columns.map(({ name, type }) => [name, type]));

        return {
          columns: columns.length === 0 ? "*" : columns.map(selected).join(", "),
          keyCondition: (name, operator, placeholder, value) => {
            const type = types.get(name) ?? "";
            const column = dialect.identifier(name);
            const around = DAY_TYPES.has(type) ? realDaysAround(value) : undefined;

            if (around === undefined) {
              return `${column} ${operator} ${BYTES_FROM_HEX_TEXT.get(type)?.(placeholder) ?? placeholder}`;
            }

            const range = `${column} >= ${around.before}${operator === "=" ? ` AND ${column} < ${around.after}` : ""}`;

            return `(${range} AND CAST(${column} AS CHAR) ${operator} ${placeholder})`;
          },
        };
      }),
    );
  };

export const readRows = (
  client: (typeof MysqlClient)["Service"],
  sql: string,
  values: ReadonlyArray<SqlValue>,
) => client.query(sql, values, READ_TYPES);

export const mysqlReader = (client: Layer.Layer<MysqlClient, DriverError>) =>
  Layer.effect(
    SqlReader,
    Effect.gen(function* () {
      const connected = yield* MysqlClient;

      return SqlReader.of({
        dialect: mysqlDialect(connected.database),
        query: ({ sql, values }) => readRows(connected, sql, values),
        tables: connected.query(CATALOG, [connected.database]).pipe(Effect.flatMap(catalogOf)),
        reading: mysqlReading(connected, connected.database),
      });
    }),
  ).pipe(Layer.provide(client));
