import { datatap, memory } from "@datatap/core";
import type { Destination } from "@datatap/core";
import { toUtcTimestamp } from "@datatap/core/internal";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { Scope } from "effect";

import { duckdb } from "../duckdb.ts";
import { faultOf, lake, openConnection, openInstance } from "./lake.test-utils.ts";

const KEY_TYPES = [
  ["TINYINT", ["-128", "0", "7", "127"]],
  ["SMALLINT", ["-32768", "0", "7", "32767"]],
  ["INTEGER", ["-2147483648", "0", "7", "2147483647"]],
  ["BIGINT", ["-9223372036854775808", "0", "9007199254740993", "9223372036854775807"]],
  ["UTINYINT", ["0", "1", "7", "255"]],
  ["USMALLINT", ["0", "1", "7", "65535"]],
  ["UINTEGER", ["0", "1", "7", "4294967295"]],
  ["UHUGEINT", ["0", "1", "9007199254740993", "340282366920938463463374607431768211455"]],
  ["VARCHAR", ["''", "'a'", String.raw`'O''Brien "x" \n'`, "'ü🙂'"]],
  ["DATE", ["'0001-01-01'", "'1969-12-31'", "'2026-07-01'", "'9999-12-31'"]],
  [
    "TIMESTAMP",
    ["'-infinity'", "'1969-12-31 23:59:59.999999'", "'2026-07-01 10:00:00'", "'infinity'"],
  ],
  [
    "TIMESTAMP_S",
    ["'1969-12-31 23:59:59'", "'2026-01-01 00:00:00'", "'2026-07-01'", "'2027-01-01'"],
  ],
  ["TIMESTAMP_MS", ["'1969-12-31 23:59:59.999'", "'2026-01-01'", "'2026-07-01'", "'2027-01-01'"]],
  [
    "TIMESTAMP_NS",
    [
      "'2026-01-01 00:00:00.000000001'",
      "'2026-01-01 00:00:00.000000002'",
      "'2026-07-01'",
      "'2027-01-01'",
    ],
  ],
  [
    "TIMESTAMPTZ",
    [
      "'1969-12-31 23:59:59.999999+00'",
      "'2026-01-01 10:00:00+02'",
      "'2026-07-01 10:00:00-07'",
      "'2027-01-01 00:00:00+00'",
    ],
  ],
  [
    "UUID",
    [
      "'00000000-0000-0000-0000-000000000000'",
      "'3e11fa47-71ca-11e1-9e33-c80aa9429562'",
      "'80000000-0000-0000-0000-000000000000'",
      "'ffffffff-ffff-ffff-ffff-ffffffffffff'",
    ],
  ],
  ["DECIMAL(10,2)", ["-12345678.90", "0.00", "0.01", "12345678.90"]],
  ["DECIMAL(15,6)", ["-123456789.000001", "0", "0.000001", "123456789.000001"]],
] as const;

interface Followed {
  readonly destination: Destination;
  readonly rows: () => Promise<ReadonlyArray<string>>;
}

const RUN_COLUMNS = new Set(["_lsn", "_datatap_load_id"]);

const comparable = (rows: ReadonlyArray<object>) =>
  rows
    .map((row) =>
      JSON.stringify(row, (key, value: unknown) => {
        if (RUN_COLUMNS.has(key)) {
          return undefined;
        }

        if (typeof value === "string") {
          return toUtcTimestamp(value);
        }

        return typeof value === "bigint" ? String(value) : value;
      }),
    )
    .toSorted((left, right) => left.localeCompare(right));

const mirrored = Effect.fnUntraced(function* (
  type: string,
  [first, second, third, moved]: ReadonlyArray<string>,
  into: () => Effect.Effect<Followed, never, Scope.Scope>,
) {
  const keyed = yield* lake([
    `CREATE TABLE keyed (k ${type}, v INTEGER)`,
    `INSERT INTO keyed VALUES (${first}, 1), (${second}, 2), (${third}, 3)`,
  ]);
  const followed = yield* into();
  const fresh = yield* into();

  return yield* Effect.promise(async () => {
    const changes = keyed.changes({ primaryKey: "k", pageSize: 1 }, "keyed");
    const tap = datatap({ destination: followed.destination });

    await tap.run(changes);
    await keyed.exec(
      `UPDATE keyed SET v = 10 WHERE k = CAST(${first} AS ${type})`,
      `DELETE FROM keyed WHERE k = CAST(${second} AS ${type})`,
      `UPDATE keyed SET k = ${moved} WHERE k = CAST(${third} AS ${type})`,
    );

    const applied = await tap.run(changes);

    await datatap({ destination: fresh.destination }).run(
      keyed.source.table("keyed", { write: "merge", primaryKey: "k", pageSize: 1 }),
    );

    return {
      applied: applied.resources,
      followed: await followed.rows(),
      fresh: await fresh.rows(),
    };
  });
});

const inMemory = (): Effect.Effect<Followed> =>
  Effect.sync(() => {
    const destination = memory();

    return { destination, rows: async () => comparable(destination.rows("keyed")) };
  });

const inDuckdb = (): Effect.Effect<Followed, never, Scope.Scope> =>
  Effect.gen(function* () {
    const instance = yield* openInstance(":memory:");
    const connection = yield* openConnection(instance);

    return {
      destination: duckdb({ instance }),
      rows: async () =>
        comparable((await connection.runAndReadAll("SELECT * FROM keyed")).getRowObjectsJson()),
    };
  });

describe("duckdbSource changes keys", () => {
  describe.each(KEY_TYPES)("every key type: %s", (type, values) => {
    it.effect("applies to memory() as table() reads it", () =>
      Effect.gen(function* () {
        const { applied, followed, fresh } = yield* mirrored(type, values, inMemory);

        expect(applied).toMatchObject([{ rowCount: 2, deletedCount: 2 }]);
        expect(followed).toStrictEqual(fresh);
        expect(followed).toHaveLength(2);
      }),
    );

    it.effect("applies to duckdb() as table() reads it", () =>
      Effect.gen(function* () {
        const { applied, followed, fresh } = yield* mirrored(type, values, inDuckdb);

        expect(applied).toMatchObject([{ rowCount: 2, deletedCount: 2 }]);
        expect(followed).toStrictEqual(fresh);
        expect(followed).toHaveLength(2);
      }),
    );
  });

  it.effect("every key type: BOOLEAN applies an update, a delete and a key change", () =>
    Effect.gen(function* () {
      const keyed = yield* lake([
        "CREATE TABLE flags (on_off BOOLEAN, v INTEGER)",
        "INSERT INTO flags VALUES (true, 1)",
      ]);

      yield* Effect.promise(async () => {
        const destination = memory();
        const tap = datatap({ destination });
        const flags = keyed.changes({ primaryKey: "on_off", pageSize: 1 }, "flags");
        const stored = () => destination.rows("flags").map((row) => [row["on_off"], row["v"]]);

        await tap.run(flags);
        await keyed.exec("UPDATE flags SET v = 2");
        await tap.run(flags);

        expect(stored()).toStrictEqual([[true, 2]]);

        await keyed.exec("UPDATE flags SET on_off = false");
        await tap.run(flags);

        expect(stored()).toStrictEqual([[false, 2]]);

        await keyed.exec("DELETE FROM flags");
        await tap.run(flags);

        expect(stored()).toStrictEqual([]);
      });
    }),
  );

  describe.each([
    "HUGEINT",
    "UBIGINT",
    "DECIMAL(16,2)",
    "DECIMAL(38,10)",
    "FLOAT",
    "DOUBLE",
    "TIME",
    "TIMETZ",
    "INTERVAL",
    "JSON",
    "BLOB",
    "INTEGER[]",
    "STRUCT(a INTEGER)",
    "MAP(INTEGER, INTEGER)",
  ])("a %s key", (type) => {
    it.effect("is refused, naming the column and its type", () =>
      Effect.gen(function* () {
        const keyed = yield* lake([`CREATE TABLE keyed (id INTEGER, k ${type})`]);

        yield* Effect.promise(async () => {
          const fault = await faultOf(
            datatap({ destination: memory() }).run(
              keyed.changes({ primaryKey: ["id", "k"] }, "keyed"),
            ),
          );

          expect([fault.kind, fault.message]).toStrictEqual([
            "data",
            expect.stringMatching(/Column "k" of table "keyed" has type .+ cannot use as a key/),
          ]);
        });
      }),
    );
  });
});
