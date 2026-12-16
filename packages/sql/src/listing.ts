import { DriverError } from "@datatap/core/internal";
import { Effect, Schema } from "effect";

import type { DiscoveredTable } from "./discover.ts";

const Flag = Schema.Union([Schema.Boolean, Schema.Finite, Schema.BigInt]);

const CatalogRows = Schema.Array(
  Schema.Struct({
    table: Schema.String,
    column: Schema.String,
    nullable: Flag,
    keyPosition: Schema.NullOr(Schema.Union([Schema.Finite, Schema.BigInt])),
  }),
);

const decodeRows = Schema.decodeUnknownEffect(CatalogRows);

export const catalogOf = (
  rows: unknown,
): Effect.Effect<ReadonlyArray<DiscoveredTable>, DriverError> =>
  decodeRows(rows).pipe(
    Effect.mapBoth({
      onFailure: (cause) => new DriverError({ cause }),
      onSuccess: (decoded) =>
        [...Map.groupBy(decoded, ({ table }) => table)].map(([name, columns]) => ({
          name,
          primaryKey: columns
            .map(({ column, keyPosition }) => ({ column, position: Number(keyPosition ?? 0) }))
            .filter(({ position }) => position > 0)
            .toSorted((left, right) => left.position - right.position)
            .map(({ column }) => column),
          columns: columns.map(({ column, nullable }) => ({
            name: column,
            nullable: Number(nullable) === 1,
          })),
        })),
    }),
  );
