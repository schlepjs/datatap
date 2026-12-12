import type { ObservedTable, TableSchema } from "@datatap/core";
import { DriverError } from "@datatap/core/internal";
import { Effect, Schema } from "effect";

import type { SqlDriver } from "./driver.ts";

const ColumnRows = Schema.Array(Schema.Struct({ name: Schema.String }));

const decodeColumnRows = Schema.decodeUnknownEffect(ColumnRows);

type Driver = SqlDriver["Service"];

export const observeTable = (
  { query, catalog }: Driver,
  expected: TableSchema,
): Effect.Effect<ObservedTable, DriverError> =>
  query(catalog.columns(expected.name)).pipe(
    Effect.flatMap((rows) =>
      decodeColumnRows(rows).pipe(Effect.mapError((cause) => new DriverError({ cause }))),
    ),
    Effect.map((rows): ObservedTable => {
      if (rows.length === 0) {
        return { kind: "absent" };
      }

      const real = new Set(rows.map(({ name }) => name));

      return {
        kind: "present",
        drift: expected.columns
          .filter(({ name }) => !real.has(catalog.physical(name)))
          .map(({ name }) => ({ kind: "missing", column: name })),
      };
    }),
  );

export const tableHasRows = ({ query, dialect }: Driver, table: string) =>
  query({ sql: `SELECT 1 FROM ${dialect.table(table)} LIMIT 1`, values: [] }).pipe(
    Effect.map((rows) => rows.length > 0),
  );
