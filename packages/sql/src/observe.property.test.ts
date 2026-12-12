import { DriverError } from "@datatap/core/internal";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { sqlConnection } from "./connection.ts";
import { TableSpec, tableOf, withDriver } from "./sql.test-utils.ts";

const Real = Schema.Struct({
  table: TableSpec,
  exists: Schema.Boolean,
  kept: Schema.Array(Schema.Boolean).check(Schema.isMinLength(7), Schema.isMaxLength(7)),
});

const observed = ({ table: spec, exists, kept }: typeof Real.Type) => {
  const table = tableOf(spec);
  const real = table.columns.flatMap(({ name }, index) =>
    kept[index] === true ? [`P<${name}>`] : [],
  );
  const { log, layer } = withDriver({
    rows: (statement) =>
      exists && statement.sql.startsWith("COLUMNS OF")
        ? [...real, "P<other>"].map((name) => ({ name }))
        : [],
  });

  return {
    table,
    log,
    connect: sqlConnection.pipe(Effect.provide(layer)),
    expected: exists
      ? {
          kind: "present",
          drift: table.columns
            .filter((_column, index) => kept[index] !== true)
            .map(({ name }) => ({ kind: "missing", column: name })),
        }
      : { kind: "absent" },
  };
};

describe("observing a table", () => {
  it.effect.prop(
    "asks the catalog once and answers absent or the missing columns in the logical names",
    [Real],
    ([real]) =>
      Effect.gen(function* () {
        const { connect, table, log, expected } = observed(real);
        const connection = yield* connect;

        expect(yield* connection.observe(table)).toStrictEqual(expected);
        expect(log).toStrictEqual([`query COLUMNS OF ${table.name}`]);
      }),
  );

  it.effect.prop(
    "gives the same answer inside a transaction, on the transaction's own connection after it opened",
    [Real],
    ([real]) =>
      Effect.gen(function* () {
        const { connect, table, log, expected } = observed(real);
        const connection = yield* connect;
        const transaction = yield* connection.begin;

        yield* transaction.claim(table.name);
        log.length = 0;

        expect(yield* transaction.observe(table)).toStrictEqual(expected);
        expect(log).toStrictEqual([`query COLUMNS OF ${table.name}`]);
      }),
  );

  it.effect("fails as a driver error when a row has no column name", () =>
    Effect.gen(function* () {
      const { layer } = withDriver({ rows: () => [{ name: 5 }] });
      const connection = yield* sqlConnection.pipe(Effect.provide(layer));
      const error = yield* Effect.flip(
        connection.observe(
          tableOf({ name: "events", write: "append", keys: ["bigint"], others: [] }),
        ),
      );

      expect(error).toBeInstanceOf(DriverError);
    }),
  );
});

describe("asking whether a table has rows", () => {
  it.effect.prop(
    "is one probe for a row, answered true when it finds one",
    [Schema.Boolean],
    ([found]) =>
      Effect.gen(function* () {
        const { layer, log } = withDriver({ rows: () => (found ? [{ present: 1 }] : []) });
        const connection = yield* sqlConnection.pipe(Effect.provide(layer));
        const transaction = yield* connection.begin;

        expect(yield* transaction.hasRows("events")).toBe(found);
        expect(log).toStrictEqual(["query SELECT 1 FROM T<events> LIMIT 1"]);
      }),
  );
});
