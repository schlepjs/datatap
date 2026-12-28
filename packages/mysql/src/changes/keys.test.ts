import { datatap, memory } from "@datatap/core";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { readbackPool } from "../readback.test-utils.ts";
import { runErrorOf, shop, withoutRunColumns } from "./server.test-utils.ts";

const url = inject("mysqlUrl");

let admin: Pool;

beforeAll(() => {
  admin = readbackPool(url);
});

afterAll(async () => {
  await admin.end();
});

const ANY_DATE = "SET SESSION sql_mode = 'ALLOW_INVALID_DATES'";

const UTC = "SET SESSION time_zone = '+00:00'";

const EVERY_TYPE = {
  TINYINT: "1",
  SMALLINT: "2",
  MEDIUMINT: "3",
  INT: "4",
  BIGINT: "5",
  FLOAT: "1.5",
  DOUBLE: "2.5",
  "DECIMAL(1,0)": "7",
  "DECIMAL(9,0)": "123456789",
  "DECIMAL(10,9)": "1.123456789",
  "DECIMAL(65,30)": "12345678901234567890123456789012345.123456789012345678901234567891",
  "DECIMAL(19,2)": "-99999999999999999.99",
  YEAR: "2024",
  DATE: "'2024-02-29'",
  TIME: "'-838:59:59'",
  "TIME(1)": "'13:14:15.1'",
  "TIME(4)": "'13:14:15.1234'",
  "TIME(6)": "'13:14:15.123456'",
  DATETIME: "'2024-02-29 13:14:15'",
  "DATETIME(2)": "'2024-02-29 13:14:15.12'",
  "DATETIME(5)": "'2024-02-29 13:14:15.12345'",
  TIMESTAMP: "'2024-02-29 13:14:15'",
  "TIMESTAMP(3)": "'2024-02-29 13:14:15.123'",
  "BIT(1)": "b'1'",
  "BIT(8)": "b'10101010'",
  "BIT(17)": "b'10000000000000001'",
  "ENUM('a', 'b')": "'b'",
  "SET('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i')": "'b,i'",
  "CHAR(10)": "'char'",
  "CHAR(100)": "REPEAT('漢', 100)",
  "BINARY(200)": "'bin'",
  "BINARY(255)": "'bin'",
  "VARCHAR(63)": "'short'",
  "VARCHAR(64)": "'longer'",
  "VARBINARY(255)": "REPEAT('a', 255)",
  "VARBINARY(256)": "REPEAT('a', 256)",
  TINYTEXT: "'tiny'",
  TEXT: "REPEAT('t', 300)",
  MEDIUMBLOB: "REPEAT('m', 70000)",
  LONGBLOB: "'long'",
  JSON: "JSON_OBJECT('a', 1, 'pad', REPEAT('x', 200))",
  GEOMETRY: "ST_GeomFromText('POINT(1 2)')",
} satisfies Record<string, string>;

type Values = readonly [string, string, string, string];

const SUPPORTED: ReadonlyArray<readonly [string, Values]> = [
  ["TINYINT", ["-128", "127", "0", "-1"]],
  ["TINYINT UNSIGNED", ["0", "255", "128", "1"]],
  ["SMALLINT", ["-32768", "32767", "0", "-1"]],
  ["SMALLINT UNSIGNED", ["0", "65535", "32768", "1"]],
  ["MEDIUMINT", ["-8388608", "8388607", "0", "-1"]],
  ["MEDIUMINT UNSIGNED", ["0", "16777215", "8388608", "1"]],
  ["INT", ["-2147483648", "2147483647", "0", "-1"]],
  ["INT UNSIGNED", ["0", "4294967295", "2147483648", "1"]],
  ["INT(5) ZEROFILL", ["0", "7", "4294967295", "1"]],
  ["BIGINT", ["-9223372036854775808", "9223372036854775807", "9007199254740993", "-1"]],
  [
    "BIGINT UNSIGNED",
    ["18446744073709551615", "18446744073709551614", "9007199254740993", "9007199254740992"],
  ],
  ["CHAR(3)", ["''", "'é漢'", "'ab'", "'AB1'"]],
  ["CHAR(80)", ["'a'", "REPEAT('漢', 80)", "'b '", "' c'"]],
  ["CHAR(3) CHARACTER SET ascii", ["'a'", "'b'", "'c'", "'d'"]],
  ["VARCHAR(10) CHARACTER SET utf8mb3", ["'é'", "'b '", "'a'", "''"]],
  ["VARCHAR(300)", ["REPEAT('é', 300)", "'x'", "'y '", String.raw`'\\'`]],
  ["BINARY(1)", ["x''", "x'01'", "x'ff'", "x'61'"]],
  ["BINARY(4)", ["x''", "x'01020000'", "x'ffffffff'", "x'00000001'"]],
  ["VARBINARY(20)", ["x''", "x'00'", "x'0100'", "x'01'"]],
  ["VARBINARY(300)", ["REPEAT(x'ab', 300)", "x'00ff'", "x'ff'", "x'0000'"]],
  ["DATE", ["'1000-01-01'", "'9999-12-31'", "'2024-02-29'", "'0000-00-00'"]],
  ["DATE", ["'0000-02-29'", "'0000-02-30'", "'0000-02-31'", "'0000-03-01'"]],
  ["DATE", ["'2024-02-31'", "'2023-02-29'", "'2024-04-31'", "'2024-02-30'"]],
  [
    "DATETIME",
    ["'1000-01-01 00:00:00'", "'9999-12-31 23:59:59'", "'2024-02-29 13:14:15'", "'2024-00-01'"],
  ],
  [
    "DATETIME(3)",
    [
      "'2024-02-29 13:14:15.678'",
      "'2024-02-29 13:14:15.000'",
      "'2024-02-29 13:14:15.001'",
      "'0000-00-00 00:00:00'",
    ],
  ],
  [
    "DATETIME(3)",
    [
      "'2024-02-31 13:14:15.678'",
      "'2023-02-29 00:00:00.000'",
      "'2024-04-31 23:59:59.999'",
      "'2024-02-30 00:00:00.001'",
    ],
  ],
  [
    "DATETIME(6)",
    [
      "'2024-02-29 13:14:15.000001'",
      "'2024-02-29 13:14:15.999999'",
      "'1999-12-31 23:59:59.500000'",
      "'2001-01-01'",
    ],
  ],
  [
    "TIMESTAMP",
    [
      "'1970-01-01 00:00:01'",
      "'2038-01-19 03:14:07'",
      "'2024-02-29 13:14:15'",
      "'2024-06-01 00:00:00'",
    ],
  ],
  [
    "TIMESTAMP(2)",
    [
      "'0000-00-00 00:00:00'",
      "'2024-02-29 13:14:15.00'",
      "'2024-02-29 13:14:15.01'",
      "'1970-01-01 00:00:01.10'",
    ],
  ],
  [
    "TIMESTAMP(6)",
    [
      "'2024-02-29 13:14:15.678901'",
      "'2038-01-19 03:14:07.999999'",
      "'1970-01-01 00:00:01.000001'",
      "'2024-06-01 00:00:00.100000'",
    ],
  ],
];

const UNSUPPORTED = [
  "TINYINT(1)",
  "BOOLEAN",
  "TINYINT(1) UNSIGNED",
  "DECIMAL(10,2)",
  "FLOAT",
  "DOUBLE",
  "BIT(8)",
  "YEAR",
  "TIME",
  "ENUM('a','b')",
  "SET('a','b')",
  "CHAR(3) CHARACTER SET latin1",
  "VARCHAR(10) CHARACTER SET utf16",
];

describe("mysqlSource changes every key type", () => {
  it.each(SUPPORTED)(
    "applies an insert, an update, a delete and a key change keyed by %s",
    async (type, [kept, removed, added, moved]) => {
      const orders = await shop(admin, url);

      await orders.exec(
        `CREATE TABLE keyed (id ${type} NOT NULL PRIMARY KEY, v INT)`,
        ANY_DATE,
        UTC,
        `INSERT INTO keyed VALUES (${kept}, 1), (${removed}, 2)`,
      );

      const destination = memory();
      const tap = datatap({ destination });
      const keyed = orders.changes({}, "keyed");
      const loadedByTable = async () => {
        const full = memory();

        await datatap({ destination: full }).run(
          orders.source.table("keyed", { primaryKey: "id" }),
        );

        return withoutRunColumns(full.rows("keyed"));
      };

      await tap.run(keyed);
      await orders.exec(
        ANY_DATE,
        UTC,
        `INSERT INTO keyed VALUES (${added}, 3)`,
        `UPDATE keyed SET v = 10 WHERE id = ${kept}`,
        `DELETE FROM keyed WHERE id = ${removed}`,
      );
      await tap.run(keyed);

      expect(withoutRunColumns(destination.rows("keyed"))).toStrictEqual(await loadedByTable());
      expect(destination.rows("keyed")).toHaveLength(2);

      await orders.exec(ANY_DATE, UTC, `UPDATE keyed SET id = ${moved} WHERE id = ${added}`);
      await tap.run(keyed);

      expect(withoutRunColumns(destination.rows("keyed"))).toStrictEqual(await loadedByTable());

      await orders.exec("DELETE FROM keyed");
      await tap.run(keyed);

      expect(destination.rows("keyed")).toStrictEqual([]);
    },
  );

  it("stops at a zero timestamp key it has not copied, until the row is repaired and copied again", async () => {
    const orders = await shop(admin, url);

    await orders.exec(
      "CREATE TABLE keyed (id TIMESTAMP NOT NULL PRIMARY KEY, v INT)",
      UTC,
      "INSERT INTO keyed VALUES ('2024-02-29 13:14:15', 1)",
    );

    const destination = memory();
    const tap = datatap({ destination });
    const keyed = orders.changes({}, "keyed");

    await tap.run(keyed);
    await orders.exec(ANY_DATE, "INSERT INTO keyed VALUES (0, 2)");

    const error = await runErrorOf(tap.run(keyed));

    expect(error.message).toContain('Primary key column "id" holds timestamp values');
    expect(destination.rows("keyed")).toHaveLength(1);

    await orders.exec(ANY_DATE, UTC, "UPDATE keyed SET id = '2024-03-01 00:00:00' WHERE id = 0");
    await tap.run(keyed, { fullRefresh: true });

    expect(destination.rows("keyed").map(({ id, v }) => [id, v])).toStrictEqual([
      ["2024-02-29T13:14:15+00:00", 1],
      ["2024-03-01T00:00:00+00:00", 2],
    ]);
  });

  it("applies changes keyed by an impossible day and computes generated columns as a strict session does", async () => {
    const orders = await shop(admin, url);

    await orders.exec(
      ANY_DATE,
      "CREATE TABLE keyed (id INT, day DATE, code VARCHAR(20), made DATE AS (STR_TO_DATE(code, '%Y-%m-%d')) VIRTUAL, PRIMARY KEY (id, day, code))",
      "INSERT INTO keyed (id, day, code) VALUES (1, '2024-02-20', '2024-02-31')",
    );

    const destination = memory();
    const tap = datatap({ destination });
    const keyed = orders.changes({ primaryKey: ["id", "day", "code"] }, "keyed");

    await tap.run(keyed);
    await orders.exec(
      ANY_DATE,
      "INSERT INTO keyed (id, day, code) VALUES (2, '2024-02-30', '2024-02-31'), (3, '2024-02-31', '2024-02-31'), (4, '2024-03-01', '2024-02-31')",
    );
    await tap.run(keyed);

    expect(
      destination.rows("keyed").map(({ id, day, made }) => [id, day, made ?? null]),
    ).toStrictEqual([
      [1, "2024-02-20", null],
      [2, "2024-02-30", null],
      [3, "2024-02-31", null],
      [4, "2024-03-01", null],
    ]);
  });

  it("applies changes keyed by several columns in the order primaryKey gives", async () => {
    const orders = await shop(admin, url);

    await orders.exec(
      "CREATE TABLE keyed (v INT, day DATE, code VARBINARY(8), n BIGINT UNSIGNED, PRIMARY KEY (n, code, day))",
      "INSERT INTO keyed VALUES (1, '2024-01-01', x'00', 18446744073709551615), (2, '2024-01-02', x'01', 1)",
    );

    const destination = memory();
    const tap = datatap({ destination });
    const keyed = orders.changes({ primaryKey: ["day", "n", "code"] }, "keyed");

    await tap.run(keyed);
    await orders.exec(
      "UPDATE keyed SET day = '2024-02-02' WHERE v = 1",
      "DELETE FROM keyed WHERE v = 2",
    );
    await tap.run(keyed);

    expect(
      destination.rows("keyed").map(({ day, n, code, v }) => [day, String(n), code, v]),
    ).toStrictEqual([["2024-02-02", "18446744073709551615", String.raw`\x00`, 1]]);
  });

  it("finds a key that follows a column of every type in the logged row", async () => {
    const types = Object.entries(EVERY_TYPE);
    const columns = types.map(([type], index) => `c${index} ${type} NULL`).join(", ");
    const filled = types.map(([, value]) => value).join(", ");
    const nulls = types.map(() => "NULL").join(", ");
    const orders = await shop(admin, url, [`CREATE TABLE wide (${columns}, id INT PRIMARY KEY)`]);
    const destination = memory();
    const tap = datatap({ destination });
    const wide = orders.changes({}, "wide");
    const ids = () =>
      destination
        .rows("wide")
        .map((row) => Number(row["id"]))
        .toSorted((left, right) => left - right);

    await tap.run(wide);
    await orders.exec(
      ANY_DATE,
      `INSERT INTO wide VALUES (${filled}, 1), (${nulls}, 2), (${filled}, 3)`,
    );
    await tap.run(wide);

    expect(ids()).toStrictEqual([1, 2, 3]);

    const json = `c${types.findIndex(([type]) => type === "JSON")}`;

    await orders.exec(
      "SET SESSION binlog_row_value_options = 'PARTIAL_JSON'",
      `UPDATE wide SET ${json} = JSON_SET(${json}, '$.a', 2) WHERE id = 1`,
    );
    await tap.run(wide);

    expect(ids()).toStrictEqual([1, 2, 3]);

    await orders.exec(
      "SET SESSION binlog_row_image = MINIMAL",
      "DELETE FROM wide WHERE id < 3",
      "UPDATE wide SET id = 4 WHERE id = 3",
    );
    await tap.run(wide);

    expect(ids()).toStrictEqual([4]);
  });

  it.each(UNSUPPORTED)("fails a key of type %s with a clear error", async (type) => {
    const orders = await shop(admin, url, [`CREATE TABLE keyed (id ${type} NOT NULL PRIMARY KEY)`]);
    const error = await runErrorOf(
      datatap({ destination: memory() }).run(orders.changes({}, "keyed")),
    );

    expect([error.kind, error.message, error.hint]).toStrictEqual([
      "data",
      expect.stringContaining('The primary key column "id" of type'),
      expect.stringContaining("table()"),
    ]);
  });

  it.each([
    ["a prefix of a column", "CREATE TABLE keyed (id VARCHAR(20), PRIMARY KEY (id(5)))"],
    ["a prefix of a text", "CREATE TABLE keyed (id TEXT, PRIMARY KEY (id(5)))"],
    [
      "an invisible column",
      "CREATE TABLE keyed (id INT AUTO_INCREMENT PRIMARY KEY INVISIBLE, v INT)",
    ],
  ])("fails a key that is %s", async (_label, table) => {
    const orders = await shop(admin, url, [table]);
    const error = await runErrorOf(
      datatap({ destination: memory() }).run(orders.changes({}, "keyed")),
    );

    expect([error.kind, error.message]).toStrictEqual([
      "data",
      expect.stringContaining("cannot be followed"),
    ]);
  });
});
