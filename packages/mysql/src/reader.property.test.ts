import { describe, expect, it } from "@effect/vitest";
import { SqlReader } from "@datatap/sql";
import type { SqlValue } from "@datatap/sql";
import { Effect, Schema } from "effect";
import { createConnection, createPool } from "mysql2/promise";
import type { Connection, Pool } from "mysql2/promise";
import { afterAll, beforeAll, inject } from "vite-plus/test";

import { MysqlClient } from "./connection.ts";
import { mysqlReader } from "./reader.ts";
import { freshName, quoted } from "./readback.test-utils.ts";

const mysqlUrl = inject("mysqlUrl");

const PROBE = "probe";

let pool: Pool;

let writer: Connection;

let database: string;

beforeAll(async () => {
  database = freshName("reader");
  pool = createPool({ uri: mysqlUrl, connectionLimit: 2 });
  writer = await createConnection({ uri: mysqlUrl });

  await writer.query(`CREATE DATABASE ${quoted(database)}`);
  await writer.query(
    `CREATE TABLE ${quoted(database)}.${PROBE} (id VARCHAR(36) PRIMARY KEY, ts TIMESTAMP(6) NULL, flag BOOLEAN NULL, small TINYINT NULL)`,
  );
  await writer.query("SET time_zone = '+05:30'");
});

afterAll(async () => {
  await writer.end();
  await pool.end();
});

const valueOf = (sql: string, values: ReadonlyArray<SqlValue>) =>
  Effect.gen(function* () {
    const reader = yield* SqlReader;
    const rows = yield* reader.query({ sql, values });

    return rows[0]?.["v"];
  }).pipe(Effect.provide(mysqlReader(MysqlClient.layer({ pool }, database))));

const probed = Effect.fnUntraced(function* (
  column: "ts" | "flag" | "small",
  expression: string,
  values: ReadonlyArray<SqlValue>,
) {
  const id = crypto.randomUUID();

  yield* Effect.promise(() =>
    writer.query(
      `INSERT INTO ${quoted(database)}.${PROBE} (id, ${column}) VALUES (?, ${expression})`,
      [id, ...values],
    ),
  );

  return yield* valueOf(`SELECT ${column} AS v FROM ${quoted(database)}.${PROBE} WHERE id = ?`, [
    id,
  ]);
});

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const Int64 = Schema.BigInt.check(
  Schema.makeFilter((value: bigint) => value >= -(2n ** 63n) && value < 2n ** 63n),
);

const UnsignedInt64 = Schema.BigInt.check(
  Schema.makeFilter((value: bigint) => value >= 0n && value < 2n ** 64n),
);

const Digits = (minimum: number, maximum: number) =>
  Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/)).pipe(
    Schema.check(Schema.isMinLength(minimum), Schema.isMaxLength(maximum)),
  );

const isSafe = (value: bigint) => value >= -(2n ** 53n) + 1n && value <= 2n ** 53n - 1n;

describe("mysql reader decoding", () => {
  it.effect.prop("returns a BIGINT as a number when safe and a bigint beyond", [Int64], ([value]) =>
    Effect.gen(function* () {
      expect(yield* valueOf("SELECT CAST(? AS SIGNED) AS v", [value.toString()])).toStrictEqual(
        isSafe(value) ? Number(value) : value,
      );
    }),
  );

  it.effect.prop(
    "returns a BIGINT at the edge of the safe range as the right type",
    [intBetween(-3, 3), Schema.Boolean],
    ([offset, negative]) =>
      Effect.gen(function* () {
        const value = (negative ? -1n : 1n) * (2n ** 53n + BigInt(offset));

        expect(yield* valueOf("SELECT CAST(? AS SIGNED) AS v", [value.toString()])).toStrictEqual(
          isSafe(value) ? Number(value) : value,
        );
      }),
  );

  it.effect.prop(
    "returns a BIGINT UNSIGNED as a number when safe and a bigint beyond",
    [UnsignedInt64],
    ([value]) =>
      Effect.gen(function* () {
        expect(yield* valueOf("SELECT CAST(? AS UNSIGNED) AS v", [value.toString()])).toStrictEqual(
          isSafe(value) ? Number(value) : value,
        );
      }),
  );

  it.effect.prop(
    "returns a DECIMAL of at most 15 digits as a number",
    [Digits(1, 15), intBetween(0, 15)],
    ([digits, scale]) =>
      Effect.gen(function* () {
        const at = Math.min(scale, digits.length);
        const text =
          at === 0
            ? digits
            : `${digits.slice(0, digits.length - at)}.${digits.slice(digits.length - at)}`;
        const result = yield* valueOf(`SELECT CAST(? AS DECIMAL(65, ${String(at)})) AS v`, [text]);

        expect(result).toBe(Number(text));
      }),
  );

  it.effect.prop(
    "returns a DECIMAL wider than 15 digits as its exact text",
    [Digits(16, 40), intBetween(1, 15)],
    ([digits, scale]) =>
      Effect.gen(function* () {
        const text = `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}`;

        expect(yield* valueOf(`SELECT CAST(? AS DECIMAL(65, ${String(scale)})) AS v`, [text])).toBe(
          text,
        );
      }),
  );

  it.effect.prop(
    "returns a DOUBLE as a number",
    [intBetween(-4_000_000, 4_000_000)],
    ([quarters]) =>
      Effect.gen(function* () {
        const expected = quarters / 4;

        expect(yield* valueOf("SELECT CAST(? AS DOUBLE) AS v", [String(expected)])).toBe(expected);
      }),
  );

  it.effect.prop(
    "returns a TIMESTAMP at microsecond precision in UTC that binds back to it without a warning",
    [intBetween(1, 2_147_483_647), intBetween(0, 999_999)],
    ([seconds, micros]) =>
      Effect.gen(function* () {
        const fraction = String(micros).padStart(6, "0");
        const id = crypto.randomUUID();

        yield* Effect.promise(() =>
          writer.query(
            `INSERT INTO ${quoted(database)}.${PROBE} (id, ts) VALUES (?, FROM_UNIXTIME(CAST(? AS DECIMAL(20, 6))))`,
            [id, `${String(seconds)}.${fraction}`],
          ),
        );

        const reader = yield* SqlReader;
        const [read] = yield* reader.query({
          sql: `SELECT ts AS v FROM ${quoted(database)}.${PROBE} WHERE id = ?`,
          values: [id],
        });
        const value = read?.["v"] ?? null;
        const matched = yield* reader.query({
          sql: `SELECT id FROM ${quoted(database)}.${PROBE} WHERE id = ? AND ts = ?`,
          values: [id, typeof value === "string" ? value : null],
        });
        const warnings = yield* reader.query({ sql: "SHOW WARNINGS", values: [] });

        expect({
          value,
          matched: matched.map((row) => row["id"]),
          warnings,
        }).toStrictEqual({
          value: `${new Date(seconds * 1000).toISOString().slice(0, 19)}.${fraction}+00:00`,
          matched: [id],
          warnings: [],
        });
      }).pipe(Effect.provide(mysqlReader(MysqlClient.layer({ pool }, database)))),
  );

  it.effect.prop(
    "returns a DATETIME as the server's text, without a zone",
    [intBetween(0, 2_000_000_000), intBetween(0, 999_999)],
    ([seconds, micros]) =>
      Effect.gen(function* () {
        const whole = new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ");
        const expected = `${whole}.${String(micros).padStart(6, "0")}`;

        expect(yield* valueOf("SELECT CAST(? AS DATETIME(6)) AS v", [expected])).toBe(expected);
      }),
  );

  it.effect.prop("returns a DATE as the server's text", [intBetween(0, 40_000)], ([days]) =>
    Effect.gen(function* () {
      const expected = new Date(days * 86_400_000).toISOString().slice(0, 10);

      expect(yield* valueOf("SELECT CAST(? AS DATE) AS v", [expected])).toBe(expected);
    }),
  );

  it.effect.prop(
    "returns a TIME as the server's text",
    [intBetween(0, 86_399), intBetween(0, 999_999)],
    ([seconds, micros]) =>
      Effect.gen(function* () {
        const clock = new Date(seconds * 1000).toISOString().slice(11, 19);
        const expected = `${clock}.${String(micros).padStart(6, "0")}`;

        expect(yield* valueOf("SELECT CAST(? AS TIME(6)) AS v", [expected])).toBe(expected);
      }),
  );

  it.effect.prop(
    "returns a BOOLEAN as a boolean and keeps a NULL",
    [Schema.NullOr(Schema.Boolean)],
    ([flag]) =>
      Effect.gen(function* () {
        expect(yield* probed("flag", "?", [flag === null ? null : flag ? 1 : 0])).toBe(flag);
      }),
  );

  it.effect.prop(
    "returns a TINYINT that is not a BOOLEAN as a number",
    [intBetween(-128, 127)],
    ([small]) =>
      Effect.gen(function* () {
        expect(yield* probed("small", "?", [small])).toBe(small);
      }),
  );

  it.effect.prop(
    "returns binary data as hex text, never bytes",
    [Schema.Array(intBetween(0, 255)).check(Schema.isMaxLength(20))],
    ([bytes]) =>
      Effect.gen(function* () {
        const hex = bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");

        expect(yield* valueOf("SELECT UNHEX(?) AS v", [hex])).toBe(`\\x${hex}`);
      }),
  );

  it.effect.prop(
    "returns JSON as the parsed value",
    [
      Schema.Record(
        Schema.String.check(Schema.isPattern(/^[a-z]{1,6}$/)),
        Schema.Union([
          intBetween(1, 1000),
          Schema.Boolean,
          Schema.Null,
          Schema.String.check(Schema.isPattern(/^[ -~]*$/)),
        ]),
      ),
    ],
    ([value]) =>
      Effect.gen(function* () {
        expect(
          yield* valueOf("SELECT CAST(? AS JSON) AS v", [JSON.stringify(value)]),
        ).toStrictEqual(Object.assign({}, value));
      }),
  );
});
