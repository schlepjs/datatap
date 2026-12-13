import { DescribedError } from "@datatap/core";
import { DriverError } from "@datatap/core/internal";
import { decimalOf, integerOf, isoTimestamptz, SqlReader } from "@datatap/sql";
import type { SourceRow, SourceValue } from "@datatap/sql";
import { Effect, Layer, Predicate } from "effect";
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
        query: (statement) =>
          Effect.map(
            run<SourceRow>(statement.sql, statement.values, READ_TYPES),
            (result) => result.rows,
          ),
      });
    }),
  ).pipe(Layer.provide(PostgresClient.layer(location)));
