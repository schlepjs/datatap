import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { catalogOf } from "./listing.ts";

const Position = Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 })));

const Rows = Schema.Array(
  Schema.Struct({
    table: Schema.Literals(["a", "b", "c"]),
    nullable: Schema.Boolean,
    position: Position,
  }),
);

describe("catalogOf", () => {
  it.effect.prop(
    "groups columns by table in order and lists the key columns by key position, however the database writes its flags",
    [Rows, Schema.Literals(["boolean", "number", "bigint"])],
    ([specs, encoding]) =>
      Effect.gen(function* () {
        const sorted = specs.toSorted((left, right) => left.table.localeCompare(right.table));
        const rows = sorted.map((spec, index) => ({
          table: spec.table,
          column: `c${index}`,
          nullable:
            encoding === "boolean"
              ? spec.nullable
              : encoding === "number"
                ? Number(spec.nullable)
                : BigInt(spec.nullable),
          keyPosition:
            spec.position === null || encoding !== "bigint" ? spec.position : BigInt(spec.position),
        }));

        expect(yield* catalogOf(rows)).toStrictEqual(
          [...new Set(sorted.map(({ table }) => table))].map((name) => {
            const own = sorted
              .map((spec, index) => ({ ...spec, column: `c${index}` }))
              .filter(({ table }) => table === name);

            return {
              name,
              primaryKey: own
                .filter(({ position }) => position !== null && position > 0)
                .toSorted((left, right) => (left.position ?? 0) - (right.position ?? 0))
                .map(({ column }) => column),
              columns: own.map(({ column, nullable }) => ({ name: column, nullable })),
            };
          }),
        );
      }),
  );

  it.effect.prop(
    "fails with a DriverError holding the decode error for rows of another shape",
    [Schema.Array(Schema.Struct({ table: Schema.Finite })).check(Schema.isMinLength(1))],
    ([rows]) =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(catalogOf(rows));

        expect(failure).toMatchObject({ _tag: "DriverError", cause: expect.anything() });
      }),
  );
});
