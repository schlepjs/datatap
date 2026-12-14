import { datatap, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { duckdb } from "./duckdb.ts";
import { memoryDatabase, select } from "./duckdb.test-utils.ts";

const Timestamp = Schema.Literals([
  "2026-01-02T03:04:05.123456+02:00",
  "2026-01-02t03:04:05z",
  "2026-01-02T03:04:05-05:00",
  "2026-01-02T03:04:05.5Z",
]);

const Int64 = Schema.BigInt.check(
  Schema.isBetweenBigInt({ minimum: -(2n ** 63n), maximum: 2n ** 63n - 1n }),
);

const Text = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9 '"é€]{1,12}!$/));

const Cells = Schema.Struct({
  big: Schema.NullOr(Int64),
  half: Schema.NullOr(
    Schema.Int.check(Schema.isBetween({ minimum: -1_000_000, maximum: 1_000_000 })),
  ),
  flag: Schema.NullOr(Schema.Boolean),
  text: Schema.NullOr(Text),
  at: Schema.NullOr(Timestamp),
  doc: Schema.NullOr(Schema.Array(Schema.Int)),
});

type Cells = typeof Cells.Type;

const ANCHOR: Cells = {
  big: 1n,
  half: 0,
  flag: true,
  text: "anchor!",
  at: "2026-01-02T03:04:05.5Z",
  doc: [0],
};

const Batch = Schema.Array(Cells).check(Schema.isMaxLength(12));

interface Written {
  readonly id: number;
  readonly big: bigint | null;
  readonly half: number | null;
  readonly flag: boolean | null;
  readonly text: string | null;
  readonly at: typeof Timestamp.Type | null;
  readonly doc: ReadonlyArray<number> | null;
}

const rowsOf = (batch: ReadonlyArray<Cells>): ReadonlyArray<Written> =>
  [ANCHOR, ...batch].map((cells, id) => ({
    ...cells,
    id,
    half: cells.half === null ? null : cells.half + 0.5,
  }));

type Records = ReadonlyArray<object>;

const appended = (rows: Records) => resource("items", { load: () => rows });

const merged = (rows: Records) =>
  resource("items", { write: "merge", primaryKey: "id", load: () => rows });

describe("the DuckDB destination writing through the Appender", () => {
  it.effect.prop(
    "still loads a table the user added a column to",
    [Batch, Schema.Literals(["append", "merge"])],
    ([batch, write]) =>
      Effect.gen(function* () {
        const { instance, connection } = yield* memoryDatabase;
        const tap = datatap({ destination: duckdb({ instance }) });
        const rows = rowsOf(batch);

        const load = write === "merge" ? merged : appended;

        yield* Effect.promise(() => tap.run(load(rows.slice(0, 1))));
        yield* Effect.promise(() => connection.run("ALTER TABLE items ADD COLUMN mine VARCHAR"));
        yield* Effect.promise(() => connection.run("UPDATE items SET mine = 'kept'"));
        yield* Effect.promise(() => tap.run(load(rows)));

        const stored_ = yield* Effect.promise(() =>
          select(connection, "SELECT id, mine FROM items ORDER BY id, mine NULLS LAST"),
        );

        expect(stored_.map((row) => row["id"])).toStrictEqual([
          ...(write === "merge" ? [] : ["0"]),
          ...rows.map((row) => String(row["id"])),
        ]);
        expect(stored_[0]?.["mine"]).toBe("kept");
        expect(stored_.slice(1).every((row) => row["mine"] === null)).toBe(true);
      }),
    { arbitrary: { runs: 15 } },
  );
});

describe("a batch the Appender rejects", () => {
  it.effect(
    "fails the run as a destination error, leaves no rows or stage table, and later runs work",
    () =>
      Effect.gen(function* () {
        const { instance, connection } = yield* memoryDatabase;
        const tap = datatap({ destination: duckdb({ instance }) });

        yield* Effect.promise(() => tap.run(appended([{ id: 1, big: 1n }])));

        const error = yield* Effect.promise(() =>
          tap
            .run(
              appended([
                { id: 2, big: 2n },
                { id: 3, big: 2n ** 70n },
              ]),
            )
            .then(
              () => undefined,
              (error_: unknown) => error_,
            ),
        );

        expect(error).toMatchObject({
          cause: { _tag: "DestinationError", operation: "insert rows" },
        });
        expect(
          yield* Effect.promise(() => select(connection, "SELECT id FROM items ORDER BY id")),
        ).toStrictEqual([{ id: "1" }]);
        expect(
          yield* Effect.promise(() =>
            select(connection, "SELECT table_name FROM duckdb_tables() WHERE temporary"),
          ),
        ).toStrictEqual([]);

        yield* Effect.promise(() => tap.run(appended([{ id: 4, big: 4n }])));

        expect(
          yield* Effect.promise(() => select(connection, "SELECT id FROM items ORDER BY id")),
        ).toStrictEqual([{ id: "1" }, { id: "4" }]);
      }),
  );
});
