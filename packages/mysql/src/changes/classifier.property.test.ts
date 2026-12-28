import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { changesTable } from "./classifier.ts";

const TARGET = { database: "shop", table: "orders", ignoresCase: false };

const UTF8MB4 = 255;

const changes = (
  statement: string,
  used = "shop",
  session: { readonly client?: number | undefined; readonly sqlMode?: number | undefined } = {},
  target = TARGET,
) =>
  changesTable(
    { bytes: Buffer.from(statement), client: UTF8MB4, sqlMode: 0, ...session },
    used,
    target,
  );

const latin1 = (statement: string, table = "orders", database = "shop") =>
  changesTable({ bytes: Buffer.from(statement, "latin1"), client: UTF8MB4, sqlMode: 0 }, "shop", {
    database,
    table,
    ignoresCase: false,
  });

const CHANGING = [
  "INSERT INTO orders VALUES (1)",
  "UPDATE orders SET status = 'paid'",
  "DELETE FROM orders",
  "REPLACE INTO orders VALUES (1)",
  "LOAD DATA INFILE 'x' INTO TABLE orders",
  "WITH gone AS (SELECT 1) DELETE FROM orders",
  "TRUNCATE orders",
  "TRUNCATE TABLE shop.orders",
  "IMPORT TABLE FROM 'busy.sdi'",
  "INSERT INTO busy VALUES (1)",
  "INSERT INTO busy VALUES ('orders')",
  "UPDATE busy SET a = 1",
  "DELETE FROM busy",
  "REPLACE INTO busy VALUES (1)",
  "LOAD DATA INFILE 'x' INTO TABLE busy",
  "WITH gone AS (SELECT 1) DELETE FROM busy",
  "SELECT `other`.`f`()",
  "CALL cleanup()",
  "(SELECT f())",
  "CHECKSUM TABLE busy",
  "`orders`",
  "CREATE TABLE copy AS SELECT 1",
  "CREATE TABLE other.copy (id INT) SELECT f() AS id",
  "CREATE TEMPORARY TABLE copy SELECT 1",
  "CREATE MATERIALIZED orders_copy",
  "ALTER MATERIALIZED busy",
  "DROP MATERIALIZED busy",
  "RENAME orders TO old",
  "/*!50000 TRUNCATE */ TABLE orders",
  "/* first */ TRUNCATE /* second */ orders",
  "TRUNCATE -- why\n orders",
  "TRUNCATE # why\n orders",
  "TRUNCATE `Orders`",
  'TRUNCATE "ORDERS"',
  "TRUNCATE orders --",
  "SELECT `shop`.`f`()",
  "DO f()",
  "RENAME TABLE orders TO old",
  "RENAME TABLES a TO b, c TO orders",
  "DROP TABLE orders",
  "DROP TABLE IF EXISTS busy, orders",
  "DROP TEMPORARY TABLES orders",
  "DROP DATABASE shop",
  "DROP SCHEMA IF EXISTS `Shop`",
  "DROP orders",
  "CREATE TABLE orders (id INT)",
  "CREATE TABLE `IF`.orders SELECT 1",
  "CREATE TABLE orders (`IF` INT)",
  "CREATE TABLE IF NOT EXISTS orders SELECT 1 AS id",
  "CREATE TABLE IF NOT EXISTS copy AS SELECT 1",
  "CREATE OR REPLACE orders",
  "ALTER orders",
  "ALTER TABLE orders DROP COLUMN status",
  "ALTER TABLE orders DROP status",
  "ALTER TABLE orders DROP PRIMARY KEY",
  "ALTER TABLE orders DROP PARTITION p0",
  "ALTER TABLE orders MODIFY status TEXT",
  "ALTER TABLE orders RENAME TO old",
  "ALTER TABLE orders TRUNCATE PARTITION p0",
  "ALTER TABLE orders ADD note INT DEFAULT 1",
  "ALTER TABLE orders ADD note INT NOT NULL",
  "ALTER TABLE orders ADD note INT AUTO_INCREMENT UNIQUE",
  "ALTER TABLE orders ADD note SERIAL",
  "ALTER TABLE orders ADD note INT AS (id + 1)",
  "ALTER TABLE orders ADD note INT GENERATED ALWAYS AS (id)",
  "ALTER TABLE orders ADD note INT PRIMARY KEY",
  "ALTER TABLE orders ADD note INT KEY",
  "ALTER TABLE orders ADD note INT REFERENCES busy (id) ON DELETE CASCADE",
  "ALTER TABLE orders ADD note INT REFERENCES busy (id) ON DELETE SET NULL",
  "ALTER TABLE orders ADD note INT REFERENCES busy (id) ON UPDATE SET DEFAULT",
  "ALTER TABLE orders ADD note TIMESTAMP",
  "ALTER TABLE orders ADD PRIMARY KEY (id)",
  "ALTER TABLE orders ADD CONSTRAINT PRIMARY KEY (id)",
  "ALTER TABLE orders ADD FOREIGN KEY (id) REFERENCES busy (id) ON DELETE CASCADE",
  "ALTER TABLE orders ADD FOREIGN KEY (id) REFERENCES busy (id) ON DELETE SET NULL",
  "ALTER TABLE orders ADD PARTITION (PARTITION p1 VALUES LESS THAN (10))",
  "ALTER TABLE orders ADD (a INT, b INT DEFAULT 2)",
  "ALTER TABLE orders ADD note INT, DROP COLUMN status",
  "ALTER TABLE orders ADD",
  "ALTER TABLE orders ADD CHECK (id > 0), DROP COLUMN status",
  "ALTER TABLE orders ADD note INT NULL DEFAULT 1",
  "ALTER TABLE orders ADD COLUMN (a TIMESTAMP NULL, b TIMESTAMP)",
  "ALTER TABLE orders DROP COLUMN status RESTRICT",
  "ALTER TABLE orders ENGINE = InnoDB",
  String.raw`INSERT INTO busy VALUES ('it''s \' open`,
  "UPDATE `busy SET a = 1",
  "TRUNCATE busy 'open",
  "DROP TABLE `busy",
  "DROP TABLE `(`, orders",
  "DROP TABLE busy, other.busy, shop.orders CASCADE",
  "TRUNCATE",
  "ALTER TABLE busy RENAME orders",
  "ALTER TABLE busy RENAME TO shop.orders",
  "ALTER TABLE other.busy RENAME AS orders",
  "ALTER TABLE busy ADD a INT, RENAME = orders",
  "ALTER TABLE busy EXCHANGE PARTITION p0 WITH TABLE orders WITHOUT VALIDATION",
  "ALTER TABLE .orders DROP COLUMN status",
  "ALTER TABLE orders COMMENT 'x' ENGINE = InnoDB",
  "ALTER TABLE orders ENGINE = InnoDB COMMENT 'x'",
  "ALTER TABLE orders ALTER COLUMN status SET DEFAULT 'x'",
  "ALTER TABLE orders RENAME COLUMN status TO state",
  "ALTER TABLE orders RENAME INDEX a TO b, RENAME COLUMN status TO state",
];

const HARMLESS = [
  "",
  "  ",
  "-- orders",
  "/* TRUNCATE orders */",
  "# DELETE FROM orders",
  "COMMIT",
  "ROLLBACK TO `orders`",
  "RELEASE SAVEPOINT orders",
  "XA END 'orders'",
  "REVOKE SELECT ON shop.orders FROM u",
  "SET PASSWORD FOR orders = 'x'",
  "SET DEFAULT ROLE orders TO u",
  "CHECK TABLE orders",
  "FLUSH TABLES orders",
  "INSTALL PLUGIN orders SONAME 'x'",
  "UNINSTALL COMPONENT 'orders'",
  "CREATE USER orders",
  "CREATE DATABASE shop",
  "CREATE PROCEDURE p() DELETE FROM orders",
  "CREATE LIBRARY orders LANGUAGE JAVASCRIPT AS 'x'",
  "ALTER DATABASE shop CHARACTER SET utf8mb4",
  "ALTER USER orders",
  "DROP FUNCTION orders",
  "ALTER TABLE busy COMMENT 'orders'",
  "TRUNCATE busy -- orders",
  "TRUNCATE busy # orders",
  "TRUNCATE busy /* orders */",
  "TRUNCATE busy /* orders",
  "TRUNCATE other.busy",
  "BEGIN",
  "SAVEPOINT orders",
  "GRANT SELECT ON shop.orders TO u",
  "ANALYZE TABLE orders",
  "OPTIMIZE TABLE orders",
  "RENAME USER orders TO other",
  "DROP VIEW orders",
  "DROP INDEX i ON orders",
  "DROP TRIGGER shop.orders",
  "DROP DATABASE other",
  "CREATE VIEW orders AS SELECT 1",
  "CREATE INDEX i ON orders (id)",
  "CREATE TABLE copy LIKE orders",
  "CREATE TABLE IF NOT EXISTS orders (id INT)",
  "create table if not exists `shop`.`Orders` LIKE busy",
  "CREATE TABLE copy (id INT REFERENCES orders (id))",
  "CREATE TABLE other.orders (id INT)",
  "ALTER VIEW orders AS SELECT 1",
  "ALTER TABLE busy DROP COLUMN status",
  "ALTER TABLE orders ADD note INT",
  "ALTER TABLE orders ADD COLUMN note INT NULL DEFAULT NULL",
  "ALTER TABLE orders ADD COLUMN note TIMESTAMP NULL",
  "ALTER TABLE orders ADD note DECIMAL(10, 2) COMMENT 'NOT DEFAULT 1, KEY'",
  "ALTER TABLE orders ADD note TEXT CHARACTER SET utf8mb4",
  "ALTER TABLE orders ADD note INT CHECK (note IN (1, 2))",
  "ALTER TABLE orders ADD (a INT, b DECIMAL(4, 1))",
  "ALTER TABLE orders ADD COLUMN (a INT, b INT)",
  "ALTER TABLE orders ADD INDEX (status), ADD KEY k (status), ALGORITHM = INPLACE, LOCK = NONE",
  "ALTER TABLE orders ADD UNIQUE (status), ADD FULLTEXT (status), ADD SPATIAL (g)",
  "ALTER TABLE orders ADD CHECK (id > 0), ADD CONSTRAINT c FOREIGN KEY (id) REFERENCES busy (id)",
  "ALTER TABLE orders DROP INDEX i, DROP KEY k, DROP FOREIGN KEY f, DROP CONSTRAINT c, DROP CHECK d",
  "ALTER TABLE shop.orders ADD INDEX (status)",
  "ALTER TABLE orders ADD note INT COMMENT ',' NULL",
  "ALTER TABLE orders",
  "REPAIR TABLE orders",
  "ALTER TABLE busy ADD FOREIGN KEY (id) REFERENCES orders (id)",
  "ALTER TABLE busy DROP COLUMN orders",
  "ALTER TABLE busy RENAME COLUMN a TO orders",
  "ALTER TABLE busy RENAME INDEX a TO orders",
  "ALTER TABLE busy RENAME KEY orders TO b",
  "ALTER TABLE busy RENAME TO other.orders",
  "ALTER TABLE busy RENAME = old",
  "ALTER TABLE busy ADD FULLTEXT (a) WITH PARSER orders",
  "ALTER TABLE busy EXCHANGE PARTITION orders WITH TABLE old",
  "ALTER TABLE other.orders DROP COLUMN status",
  "DROP TABLE orders.busy, other.orders",
  "TRUNCATE orders.busy",
  "TRUNCATE event",
  "ALTER TABLE orders COMMENT 'x'",
  "ALTER TABLE orders COMMENT = 'x' AUTO_INCREMENT 7, AUTO_INCREMENT = 9",
  "ALTER TABLE orders ALTER INDEX i INVISIBLE, ALTER INDEX i VISIBLE",
  "ALTER TABLE orders RENAME INDEX a TO b, RENAME KEY c TO d",
  "CREATE DEFINER = `u`@`h` TRIGGER t BEFORE INSERT ON orders FOR EACH ROW SET @a = 'open",
  "CREATE VIEW v AS SELECT `open",
];

const NO_BACKSLASH_ESCAPES = 0x10_00_00;
const ANSI_QUOTES = 0x4;

const Verb = Schema.Literals(["TRUNCATE", "DELETE FROM", "UPDATE", "INSERT INTO", "DROP TABLE"]);

const Gap = Schema.Literals([" ", "\n", " /* orders, shop. */ ", " -- busy\n", " # busy\n", "\t"]);

const Written = Schema.Struct({
  verb: Verb,
  table: Schema.Literals(["orders", "ORDERS", "busy", "orders2"]),
  qualifier: Schema.Literals(["", "shop", "SHOP", "other"]),
  quote: Schema.Literals(["", "`", '"']),
  used: Schema.Literals(["shop", "other"]),
  gaps: Schema.Tuple([Gap, Gap]),
});

describe("the statement classifier", () => {
  it.each(CHANGING)("says that %s may change the table", (statement) => {
    expect(changes(statement, "shop")).toBe(true);
  });

  it.each(HARMLESS)("says that %s leaves the table's rows", (statement) => {
    expect(changes(statement, "shop")).toBe(false);
  });

  it("looks at the database of a statement run elsewhere", () => {
    expect(
      [
        "TRUNCATE orders",
        "TRUNCATE shop.orders",
        "SELECT shop.f()",
        "SELECT f()",
        "CREATE TABLE orders (id INT)",
        "CREATE TABLE shop.orders (id INT)",
        "ALTER TABLE shop.busy RENAME orders",
      ].map((statement) => changes(statement, "other")),
    ).toStrictEqual([false, true, true, true, false, true, true]);
  });

  it.each([
    "TRUNCATE /* \u00e9 */ orders",
    "TRUNCATE /* \u00e9 */ ORDERS",
    "DROP DATABASE /* \u00e9 */ Shop",
    "ALTER TABLE busy COMMENT '\u00e9 orders'",
    "CREATE TABLE copy SELECT '\u00e9'",
    "INSERT INTO busy VALUES ('\u00e9')",
  ])("says that %s, which is not UTF-8, may change the table", (statement) => {
    expect(latin1(statement)).toBe(true);
  });

  it.each([
    "TRUNCATE /* \u00e9 */ busy",
    "DROP TABLE /* \u00e9 */ busy",
    "ALTER TABLE busy COMMENT '\u00e9 select'",
    "GRANT SELECT ON shop.orders TO '\u00e9'",
    "SAVEPOINT `\u00e9orders`",
  ])("says that %s, which is not UTF-8, leaves the table's rows", (statement) => {
    expect(latin1(statement)).toBe(false);
  });

  it.each([
    ["caf\u00e9", "shop"],
    ["orders", "caf\u00e9"],
  ])(
    "cannot rule out the name %s in %s, which is not ASCII, in bytes that are not UTF-8",
    (table, database) => {
      expect(latin1("TRUNCATE /* \u00e9 */ busy", table, database)).toBe(true);
    },
  );

  it.each([
    ["latin1", 8],
    ["gb18030", 248],
    ["utf16", 54],
    ["a collation below utf8mb4", 254],
    ["a collation past utf8mb4", 324],
    ["one the event does not name", undefined],
  ])("searches the bytes of a statement that a client sent as %s", (_label, client) => {
    const other = { client };

    expect([
      changes("ALTER TABLE busy COMMENT '\u00c3\u00a9 orders'", "shop", other),
      changes("ALTER TABLE busy COMMENT '\u00c3\u00a9'", "shop", other),
      changes("CREATE VIEW orders AS SELECT '\u00c3\u00a9'", "shop", other),
    ]).toStrictEqual([true, false, false]);
  });

  it.each([11, 33, 45, 46, 65, 76, 83, 192, 215, 223, 224, 247, 255, 323])(
    "reads the statement of a client whose collation is %s, which is UTF-8 or ASCII",
    (client) => {
      expect(changes("ALTER TABLE busy COMMENT '\u00e9 orders'", "shop", { client })).toBe(false);
    },
  );

  it("reads the ASCII statement of a client that writes ASCII as it is", () => {
    const comment = "ALTER TABLE busy COMMENT 'orders'";

    expect(
      [8, 10, 82, undefined].map((client) => changes(comment, "shop", { client })),
    ).toStrictEqual([false, true, true, true]);
    expect(changes(comment, "shop", { sqlMode: undefined })).toBe(true);
  });

  it.each([
    [
      "a single quote",
      NO_BACKSLASH_ESCAPES,
      String.raw`ALTER TABLE orders COMMENT '\', DROP COLUMN a, COMMENT ' /* ' */`,
    ],
    [
      "a double quote",
      NO_BACKSLASH_ESCAPES,
      String.raw`ALTER TABLE orders COMMENT "\", DROP COLUMN a, COMMENT " /* " */`,
    ],
    [
      "the end of a quoted name",
      ANSI_QUOTES,
      String.raw`ALTER TABLE orders ADD "\" INT, DROP COLUMN a, ADD " /* " */ INT`,
    ],
  ])("reads a backslash before %s as the session's sql_mode does", (_label, sqlMode, statement) => {
    expect([0, sqlMode].map((mode) => changes(statement, "shop", { sqlMode: mode }))).toStrictEqual(
      [false, true],
    );
  });

  it("keeps the backslash as an escape in the strings of a session with ANSI_QUOTES", () => {
    const statement = String.raw`ALTER TABLE orders COMMENT '\', DROP COLUMN a, COMMENT ' /* ' */`;

    expect(changes(statement, "shop", { sqlMode: ANSI_QUOTES })).toBe(false);
  });

  it("reads a TRUNCATE of a table whose name is a keyword", () => {
    expect(changes("TRUNCATE event", "shop", {}, { ...TARGET, table: "event" })).toBe(true);
  });

  const folding = { ...TARGET, ignoresCase: true };

  it.each([
    ["TRUNCATE ord\u0130", true, false],
    ["TRUNCATE \u0130.orders", true, false],
    ["RENAME TABLE a TO ord\u0130", true, false],
    ["DROP DATABASE \u017fhop", true, false],
    ["TRUNCATE busy", false, false],
    ["ALTER TABLE busy COMMENT 'ord\u0130'", false, false],
  ])("reads %s as a possible match only when the server ignores case", (statement, some, exact) => {
    expect([
      changes(statement, "shop", {}, folding),
      changes(statement, "shop", {}, TARGET),
    ]).toStrictEqual([some, exact]);
  });

  it("cannot rule out a name in unknown bytes when the server ignores case", () => {
    const client = 8;

    expect([
      changes("TRUNCATE ord\u0130", "shop", { client }, folding),
      changes("TRUNCATE ord\u0130", "shop", { client }, TARGET),
      changes("TRUNCATE busy", "shop", { client }, folding),
    ]).toStrictEqual([true, false, false]);
  });

  it.prop(
    "reads through quotes, case and comments to the table a statement writes",
    [Written],
    ([{ verb, table, qualifier, quote, used, gaps }]) => {
      const name = `${quote}${table}${quote}`;
      const written = qualifier === "" ? name : `${quote}${qualifier}${quote}.${name}`;
      const database = qualifier === "" ? used : qualifier;

      const concerns = table.toLowerCase() === "orders" && database.toLowerCase() === "shop";

      expect(changes(`${verb.replace(" ", gaps[0])}${gaps[1]}${written}`, used)).toBe(
        verb === "TRUNCATE" || verb === "DROP TABLE" ? concerns : true,
      );
    },
  );
});
