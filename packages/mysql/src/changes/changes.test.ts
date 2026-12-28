import { datatap, memory } from "@datatap/core";
import type { Resource } from "@datatap/core";
import { createConnection, createPool } from "mysql2/promise";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { mysql } from "../mysql.ts";
import { freshName, quoted, readbackPool, select } from "../readback.test-utils.ts";
import { mysqlSource } from "../source.ts";
import {
  crashingAfter,
  faultOf,
  idsAndStatus,
  INITIAL,
  loadError,
  runErrorOf,
  session,
  shop,
} from "./server.test-utils.ts";

const url = inject("mysqlUrl");

let admin: Pool;

beforeAll(() => {
  admin = readbackPool(url);
});

afterAll(async () => {
  await admin.end();
});

const REFRESH = expect.stringContaining("fullRefresh: true");

const copied = async (setup: ReadonlyArray<string> = []) => {
  const orders = await shop(admin, url, setup);
  const destination = memory();
  const tap = datatap({ destination });

  await tap.run(orders.changes());

  return { orders, destination, tap, run: () => tap.run(orders.changes()) };
};

const inCharset = async (charset: string, database: string, statement: string) => {
  const connection = await createConnection({ uri: url, database, charset });

  try {
    await connection.query(statement);
  } finally {
    await connection.end();
  }
};

describe("mysqlSource changes", () => {
  it("primary key change: applies it with an insert, an update and a delete", async () => {
    const { orders, destination, run } = await copied();

    expect(idsAndStatus(destination)).toStrictEqual(INITIAL);

    await orders.exec(
      "INSERT INTO orders VALUES (4, 'new', 4)",
      "UPDATE orders SET status = 'paid' WHERE id = 1",
      "DELETE FROM orders WHERE id = 2",
      "UPDATE orders SET id = 30 WHERE id = 3",
    );

    const applied = await run();

    expect(idsAndStatus(destination)).toStrictEqual([
      [1, "paid"],
      [4, "new"],
      [30, "new"],
    ]);
    expect(applied.resources).toMatchObject([{ status: "loaded", deletedCount: 2 }]);

    const before = destination.rows("orders");
    const idle = await run();

    expect(idle.resources).toMatchObject([{ status: "loaded", rowCount: 0, deletedCount: 0 }]);
    expect(destination.rows("orders")).toStrictEqual(before);
  });

  it("numbers the rows of a copy one after another below the position of the copy", async () => {
    const { orders, destination } = await copied();
    const lsns = destination.rows("orders").map((row) => String(row["_lsn"]));
    const [count] = String(lsns[0]).split("~");

    expect(lsns).toStrictEqual(
      ["000000000000", "000000000001", "000000000002"].map((sequence) => `${count}~${sequence}`),
    );
    expect(orders.database).toContain("cdc_");
  });

  it("writes during the copy are applied by the next run", async () => {
    const orders = await shop(admin, url);
    const destination = memory();
    const tap = datatap({ destination });
    const resource = orders.changes({ pageSize: 1 });
    let pages = 0;
    const writing: Resource = {
      ...resource,
      async *load(context) {
        for await (const page of resource.load(context)) {
          yield page;
          pages += 1;

          if (pages === 3) {
            await orders.exec(
              "UPDATE orders SET status = 'paid' WHERE id = 1",
              "DELETE FROM orders WHERE id = 2",
              "INSERT INTO orders VALUES (0, 'early', 0)",
            );
          }
        }
      },
    };

    await tap.run(writing);
    await tap.run(resource);

    expect(idsAndStatus(destination)).toStrictEqual([
      [0, "early"],
      [1, "paid"],
      [3, "new"],
    ]);
  });

  it("overlapping runs keep a change made while two first runs overlap", async () => {
    const orders = await shop(admin, url);
    const copy = freshName("copy");

    await admin.query(`CREATE DATABASE ${quoted(copy)}`);

    const tap = datatap({ destination: mysql({ uri: url, database: copy }), batchSize: 1 });
    const resource = orders.changes({ pageSize: 1 });
    const firstPage = Promise.withResolvers<undefined>();
    const secondRun = Promise.withResolvers<undefined>();
    const paused: Resource = {
      ...resource,
      async *load(context) {
        for await (const page of resource.load(context)) {
          yield page;

          firstPage.resolve(undefined);

          await secondRun.promise;
        }
      },
    };
    const first = tap.run(paused);

    await firstPage.promise;
    await orders.exec("UPDATE orders SET status = 'paid' WHERE id = 1");

    const second = tap.run(orders.changes());

    secondRun.resolve(undefined);
    await Promise.all([first, second]);
    await tap.run(resource);

    expect(
      await select(admin, `SELECT id, status FROM ${quoted(copy)}.orders ORDER BY id`),
    ).toStrictEqual([
      { id: 1n, status: "paid" },
      { id: 2n, status: "new" },
      { id: 3n, status: "new" },
    ]);
  });

  it("resumes an interrupted copy and then applies the changes made meanwhile", async () => {
    const orders = await shop(admin, url);
    const destination = memory();
    const tap = datatap({ destination, batchSize: 1 });
    const resource = orders.changes({ pageSize: 1 });

    await tap.run(crashingAfter(resource, 2)).catch(() => undefined);
    await orders.exec(
      "UPDATE orders SET status = 'paid' WHERE id = 1",
      "INSERT INTO orders VALUES (4, 'new', 4)",
    );

    const resumed = await tap.run(resource);

    expect(resumed.resources).toMatchObject([{ status: "loaded", rowCount: 3 }]);

    await tap.run(resource);

    expect(idsAndStatus(destination)).toStrictEqual([
      [1, "paid"],
      [2, "new"],
      [3, "new"],
      [4, "new"],
    ]);
  });

  it("restart: true over an unfinished copy is refused, and the copy still resumes", async () => {
    const orders = await shop(admin, url);
    const destination = memory();
    const tap = datatap({ destination, batchSize: 1 });
    const resource = orders.changes({ pageSize: 1 });

    await tap.run(crashingAfter(resource, 2)).catch(() => undefined);
    await orders.exec("DELETE FROM orders WHERE id = 1");

    const before = idsAndStatus(destination);

    expect(await faultOf(tap.run(resource, { restart: true }))).toStrictEqual({
      kind: "data",
      message: expect.stringContaining("already holds rows"),
      hint: REFRESH,
    });
    expect(idsAndStatus(destination)).toStrictEqual(before);
    expect(before).toStrictEqual([[1, "new"]]);

    await tap.run(resource);
    await tap.run(resource, { restart: true });

    expect(idsAndStatus(destination)).toStrictEqual([
      [2, "new"],
      [3, "new"],
    ]);
  });

  it("a table that table() loaded before is refused until a full refresh", async () => {
    const orders = await shop(admin, url);
    const destination = memory();
    const tap = datatap({ destination });

    await tap.run(orders.source.table("orders", { write: "merge", primaryKey: "id" }));
    await orders.exec("DELETE FROM orders WHERE id = 1");

    expect(await faultOf(tap.run(orders.changes()))).toStrictEqual({
      kind: "data",
      message: expect.stringContaining("already holds rows"),
      hint: REFRESH,
    });
    expect(idsAndStatus(destination)).toStrictEqual(INITIAL);

    await tap.run(orders.changes(), { fullRefresh: true });

    expect(idsAndStatus(destination)).toStrictEqual([
      [2, "new"],
      [3, "new"],
    ]);
  });

  it("reads exactly as many changed rows as one statement takes", async () => {
    const { orders, destination, run } = await copied();

    await orders.exec(
      "INSERT INTO orders WITH RECURSIVE n (i) AS (SELECT 4 UNION ALL SELECT i + 1 FROM n WHERE i < 503) SELECT i, 'new', i FROM n",
    );
    await run();

    expect(destination.rows("orders")).toHaveLength(503);
  });

  it("takes several runs for a backlog larger than maxChanges, a transaction at a time", async () => {
    const { orders, destination, tap } = await copied();
    const capped = orders.changes({ maxChanges: 2 });

    await orders.exec(
      "INSERT INTO orders VALUES (4, 'new', 4), (5, 'new', 5), (6, 'new', 6)",
      "INSERT INTO orders VALUES (7, 'new', 7)",
      "INSERT INTO orders VALUES (8, 'new', 8)",
      "INSERT INTO orders VALUES (9, 'new', 9)",
    );

    const sizes: Array<number> = [];

    for (let run = 0; run < 3; run += 1) {
      await tap.run(capped);
      sizes.push(destination.rows("orders").length);
    }

    expect(sizes).toStrictEqual([6, 8, 9]);
  });

  it("add column with a default fails, because no log carries the old rows' values", async () => {
    const { orders, destination, run } = await copied();

    await orders.exec("ALTER TABLE orders ADD COLUMN note VARCHAR(10) DEFAULT 'x'");

    expect(await faultOf(run())).toStrictEqual({
      kind: "data",
      message: expect.stringContaining("may change the table"),
      hint: REFRESH,
    });
    expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
  });

  it.each([
    ["drop", "ALTER TABLE orders DROP COLUMN qty"],
    ["rename", "ALTER TABLE orders RENAME COLUMN qty TO amount"],
    ["retype", "ALTER TABLE orders MODIFY qty BIGINT"],
  ])("drop, rename and retype a column: %s fails", async (_label, statement) => {
    const { orders, run } = await copied();

    await orders.exec(statement);

    expect((await runErrorOf(run())).message).toContain("may change the table");
  });

  it.each([
    ["TRUNCATE", ["TRUNCATE orders"]],
    ["DROP and a new table", ["DROP TABLE orders", "CREATE TABLE orders (id BIGINT PRIMARY KEY)"]],
    [
      "DROP and a new table IF NOT EXISTS",
      ["DROP TABLE orders", "CREATE TABLE IF NOT EXISTS orders (id BIGINT PRIMARY KEY)"],
    ],
    [
      "RENAME away and back",
      ["RENAME TABLE orders TO old_orders", "RENAME TABLE old_orders TO orders"],
    ],
    [
      "a new partitioning with a dropped partition",
      [
        "ALTER TABLE orders PARTITION BY RANGE (id) (PARTITION a VALUES LESS THAN (3), PARTITION b VALUES LESS THAN MAXVALUE)",
        "ALTER TABLE orders DROP PARTITION a",
      ],
    ],
    [
      "a rebuild of another table into its place",
      ["CREATE TABLE next LIKE orders", "DROP TABLE orders", "ALTER TABLE next RENAME TO orders"],
    ],
  ])("statements that name the table: %s fails", async (_label, statements) => {
    const { orders, destination, run } = await copied();

    await orders.exec(...statements);

    expect(await faultOf(run())).toStrictEqual({
      kind: "data",
      message: expect.stringContaining("may change the table"),
      hint: REFRESH,
    });
    expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
  });

  it("statements that name the table but change no stored row are followed", async () => {
    const { orders, destination, run } = await copied();

    await orders.exec(
      "ALTER TABLE orders ADD COLUMN note VARCHAR(10) NULL, ADD INDEX by_status (status)",
      "ALTER TABLE orders DROP INDEX by_status, ALGORITHM=INPLACE, LOCK=NONE",
      "CREATE TABLE IF NOT EXISTS orders (id BIGINT PRIMARY KEY, status VARCHAR(40) NOT NULL, qty INT)",
      "CREATE TABLE orders_backup LIKE orders",
      "CREATE TABLE entries (id INT PRIMARY KEY, order_id BIGINT, FOREIGN KEY (order_id) REFERENCES orders (id))",
      "CREATE VIEW recent AS SELECT * FROM orders",
      "CREATE TRIGGER stamp BEFORE INSERT ON orders FOR EACH ROW SET NEW.qty = NEW.qty",
      "OPTIMIZE TABLE orders",
      "INSERT INTO orders VALUES (4, 'new', 4, 'late')",
    );
    await run();

    expect(idsAndStatus(destination)).toStrictEqual([...INITIAL, [4, "new"]]);
    expect(destination.rows("orders").map((row) => row["note"])).toContain("late");
  });

  it("compressed transactions are unpacked", async () => {
    const { orders, destination, run } = await copied();

    await orders.exec(
      "SET SESSION binlog_transaction_compression = ON",
      "BEGIN",
      "UPDATE orders SET status = 'paid' WHERE id = 1",
      "DELETE FROM orders WHERE id = 2",
      "INSERT INTO orders VALUES (4, REPEAT('z', 40), 4)",
      "COMMIT",
    );
    await run();

    expect(idsAndStatus(destination)).toStrictEqual([
      [1, "paid"],
      [3, "new"],
      [4, "z".repeat(40)],
    ]);
  });

  it("minimal row images keep the key of an update, a delete and a key change", async () => {
    const orders = await shop(admin, url, [
      "CREATE TABLE pairs (v INT, doc JSON, b VARCHAR(9), a INT, PRIMARY KEY (b, a))",
      "INSERT INTO pairs VALUES (1, JSON_OBJECT('a', REPEAT('x', 200), 'b', 1), 'x', 1), (2, '{}', 'y', 2), (3, '{}', 'z', 3)",
    ]);
    const destination = memory();
    const tap = datatap({ destination });
    const pairs = orders.changes({ primaryKey: ["a", "b"] }, "pairs");

    await tap.run(pairs);
    await orders.exec(
      "SET SESSION binlog_row_image = MINIMAL",
      "SET SESSION binlog_row_value_options = PARTIAL_JSON",
      "UPDATE pairs SET doc = JSON_SET(doc, '$.b', 2) WHERE a = 1",
      "UPDATE pairs SET b = 'w', v = 20 WHERE a = 2",
      "DELETE FROM pairs WHERE a = 3",
    );
    await tap.run(pairs);

    expect(
      destination
        .rows("pairs")
        .map(({ a, b, v }) => [a, b, v])
        .toSorted(([left], [right]) => Number(left) - Number(right)),
    ).toStrictEqual([
      [1, "x", 1],
      [2, "w", 20],
    ]);
  });

  it("an insert whose minimal row image leaves out a key column fails and names the setting", async () => {
    const orders = await shop(admin, url, [
      "CREATE TABLE seats (tenant INT NOT NULL DEFAULT 1, id INT NOT NULL, PRIMARY KEY (tenant, id))",
      "INSERT INTO seats (id) VALUES (1)",
    ]);
    const destination = memory();
    const tap = datatap({ destination });
    const seats = orders.changes({ primaryKey: ["tenant", "id"] }, "seats");
    const stored = () => destination.rows("seats").map(({ tenant, id }) => [tenant, id]);

    await tap.run(seats);
    await orders.exec(
      "SET SESSION binlog_row_image = MINIMAL",
      "INSERT INTO seats (id) VALUES (2)",
    );

    const error = await runErrorOf(tap.run(seats));

    expect(error.message).toContain("does not carry its whole primary key");
    expect(error.hint).toContain("binlog_row_image = FULL");
    expect(error.hint).toContain("fullRefresh: true");
    expect(stored()).toStrictEqual([[1, 1]]);

    await tap.run(seats, { fullRefresh: true });
    await orders.exec("SET SESSION binlog_row_image = FULL", "INSERT INTO seats (id) VALUES (3)");
    await tap.run(seats);

    expect(stored()).toStrictEqual([
      [1, 1],
      [1, 2],
      [1, 3],
    ]);
  });

  it("case-only key change deletes the old spelling and keeps the new one", async () => {
    const orders = await shop(admin, url, [
      "CREATE TABLE tags (name VARCHAR(20) COLLATE utf8mb4_general_ci PRIMARY KEY, uses INT)",
      "INSERT INTO tags VALUES ('red', 1), ('blue', 2)",
    ]);
    const destination = memory();
    const tap = datatap({ destination });
    const tags = orders.changes({ primaryKey: "name" }, "tags");

    await tap.run(tags);
    await orders.exec(
      "UPDATE tags SET name = 'RED' WHERE name = 'red'",
      "UPDATE tags SET name = 'blue ' WHERE name = 'blue'",
    );
    await tap.run(tags);

    expect(
      destination
        .rows("tags")
        .map((row) => row["name"])
        .toSorted((left, right) =>
          String(left).localeCompare(String(right), "en", { sensitivity: "variant" }),
        ),
    ).toStrictEqual(["blue ", "RED"]);
  });

  it.each(["ON DELETE CASCADE", "ON DELETE SET NULL", "ON UPDATE CASCADE", "ON UPDATE SET NULL"])(
    "cascades: a foreign key %s is refused",
    async (rule) => {
      const orders = await shop(admin, url, [
        "CREATE TABLE parents (id INT PRIMARY KEY)",
        `CREATE TABLE children (id INT PRIMARY KEY, parent INT, FOREIGN KEY (parent) REFERENCES parents (id) ${rule})`,
      ]);

      expect(
        await faultOf(datatap({ destination: memory() }).run(orders.changes({}, "children"))),
      ).toStrictEqual({
        kind: "data",
        message: expect.stringContaining("change its rows without logging them"),
        hint: "Replace CASCADE, SET NULL and SET DEFAULT with RESTRICT.",
      });
    },
  );

  it("cascades: a foreign key that restricts is followed", async () => {
    const orders = await shop(admin, url, [
      "CREATE TABLE parents (id INT PRIMARY KEY)",
      "CREATE TABLE children (id INT PRIMARY KEY, parent INT, FOREIGN KEY (parent) REFERENCES parents (id))",
    ]);
    const run = await datatap({ destination: memory() }).run(orders.changes({}, "children"));

    expect(run.resources).toMatchObject([{ status: "loaded" }]);
  });

  it("another table: a cursor or a stored position of one is refused", async () => {
    const orders = await shop(admin, url, [
      "CREATE TABLE archive (id BIGINT PRIMARY KEY, status VARCHAR(40) NOT NULL, qty INT)",
    ]);
    const elsewhere = await shop(admin, url, ["UPDATE orders SET status = 'elsewhere'"]);
    const destination = memory();
    const tap = datatap({ destination });

    await tap.run(orders.changes());

    const refused = {
      kind: "data",
      message: expect.stringContaining("another table"),
      hint: REFRESH,
    };

    expect(await faultOf(tap.run(elsewhere.changes()))).toStrictEqual(refused);
    expect(await faultOf(tap.run(orders.changes({ table: "orders" }, "archive")))).toStrictEqual(
      refused,
    );
    expect(idsAndStatus(destination)).toStrictEqual(INITIAL);

    const paged = datatap({ destination: memory(), batchSize: 1 });

    await paged.run(crashingAfter(orders.changes({ pageSize: 1 }), 2)).catch(() => undefined);

    expect(await faultOf(paged.run(elsewhere.changes({ pageSize: 1 })))).toStrictEqual(refused);
  });

  it("a table and a database whose names hold separators are followed and resumed", async () => {
    const orders = await shop(admin, url, [
      "CREATE TABLE `a b;c/d%20|é` (id INT PRIMARY KEY, n INT)",
      "INSERT INTO `a b;c/d%20|é` VALUES (1, 1), (2, 1), (3, 1)",
    ]);
    const destination = memory();
    const tap = datatap({ destination, batchSize: 1 });
    const odd = orders.changes({ table: "odd", pageSize: 1 }, "a b;c/d%20|é");

    await tap.run(crashingAfter(odd, 2)).catch(() => undefined);

    const resumed = await tap.run(odd);

    await orders.exec("UPDATE `a b;c/d%20|é` SET n = 2");
    await tap.run(odd);

    expect(resumed.resources).toMatchObject([{ status: "loaded", rowCount: 2 }]);
    expect(destination.rows("odd").map((row) => row["n"])).toStrictEqual([2, 2, 2]);
  });

  it.each([
    ["TRUNCATE", "TRUNCATE TABLE 学校"],
    ["a column with a default", "ALTER TABLE 学校 ADD COLUMN z INT NOT NULL DEFAULT 5"],
    ["RENAME", "RENAME TABLE 学校 TO x9"],
  ])("a statement in the character set of its client: %s in gbk fails", async (_label, sql) => {
    const orders = await shop(admin, url, ["CREATE TABLE 学校 (id INT PRIMARY KEY, n INT)"]);
    const tap = datatap({ destination: memory() });
    const school = orders.changes({ table: "school" }, "学校");

    await tap.run(school);
    await inCharset("GBK_CHINESE_CI", orders.database, sql);
    await orders.exec("CREATE TABLE IF NOT EXISTS 学校 (id INT PRIMARY KEY, n INT)");

    expect((await runErrorOf(tap.run(school))).message).toContain("may change the table");
  });

  it("a statement in latin1 whose bytes are UTF-8 fails, and one in ASCII is read", async () => {
    const orders = await shop(admin, url, ["CREATE TABLE `Ã©` (id INT PRIMARY KEY, n INT)"]);
    const tap = datatap({ destination: memory() });
    const table = orders.changes({ table: "copy" }, "Ã©");

    await tap.run(table);
    await inCharset("LATIN1_SWEDISH_CI", orders.database, "ALTER TABLE orders ADD INDEX (status)");
    await tap.run(table);
    await inCharset("LATIN1_SWEDISH_CI", orders.database, "TRUNCATE TABLE `Ã©`");

    expect((await runErrorOf(tap.run(table))).message).toContain("may change the table");
  });

  it.each([
    [
      "NO_BACKSLASH_ESCAPES",
      String.raw`ALTER TABLE orders ADD a INT COMMENT '\', ADD b INT DEFAULT 5 COMMENT "'" /* " */`,
    ],
    [
      "ANSI_QUOTES",
      String.raw`ALTER TABLE orders ADD "a\" INT, ADD b INT DEFAULT 5 COMMENT 'x' /* " INT */`,
    ],
  ])("a backslash that %s takes literally hides no clause", async (mode, statement) => {
    const { orders, run } = await copied();

    await orders.exec(`SET SESSION sql_mode = '${mode}'`, statement);

    expect((await runErrorOf(run())).message).toContain("may change the table");
  });

  it("deletes come first, so a new spelling of a key outlives the old one in any destination", async () => {
    const orders = await shop(admin, url, [
      "CREATE TABLE tags (name VARCHAR(20) COLLATE utf8mb4_general_ci PRIMARY KEY, uses INT)",
      "INSERT INTO tags VALUES ('RED', 1), ('blue', 2)",
    ]);
    const tags = orders.changes({ primaryKey: "name" }, "tags");
    const destination = memory();
    const tap = datatap({ destination });

    await tap.run(tags);
    await orders.exec(
      "UPDATE tags SET name = 'red' WHERE name = 'RED'",
      "UPDATE tags SET name = 'Blue' WHERE name = 'blue'",
    );

    const written: Array<[unknown, boolean]> = [];

    await tap.run({
      ...tags,
      async *load(context) {
        for await (const page of tags.load(context)) {
          for (const record of Array.isArray(page) ? page : []) {
            if ("name" in Object(record)) {
              written.push([record.name, tags.deleted?.(record) === true]);
            }
          }

          yield page;
        }
      },
    });

    expect(written.map(([, gone]) => gone)).toStrictEqual([true, true, false, false]);
    expect(
      destination
        .rows("tags")
        .map((row) => String(row["name"]))
        .toSorted((left, right) => left.length - right.length),
    ).toStrictEqual(["red", "Blue"]);
  });

  it("a source column named _lsn fails the copy, and a run once a changed row has one", async () => {
    const { orders, destination, run } = await copied([
      "CREATE TABLE taken (id INT PRIMARY KEY, _lsn VARCHAR(20))",
      "INSERT INTO taken VALUES (1, 'mine')",
    ]);
    const refused = {
      kind: "data",
      message: expect.stringContaining('column named "_lsn"'),
      hint: expect.stringContaining("Rename"),
    };

    expect(
      await faultOf(datatap({ destination: memory() }).run(orders.changes({}, "taken"))),
    ).toStrictEqual(refused);

    await orders.exec(
      "ALTER TABLE orders ADD COLUMN _lsn VARCHAR(20) NULL",
      "UPDATE orders SET _lsn = 'mine' WHERE id = 1",
    );

    expect(await faultOf(run())).toStrictEqual(refused);
    expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
  });

  it("statements about other tables that only mention ours are followed", async () => {
    const { orders, destination, run } = await copied([
      "CREATE TABLE `lines` (id INT PRIMARY KEY, order_id BIGINT, orders INT, KEY (order_id))",
      "CREATE TABLE notes (id INT PRIMARY KEY, order_id BIGINT, FOREIGN KEY (order_id) REFERENCES orders (id))",
    ]);

    await orders.exec(
      "ALTER TABLE `lines` ADD CONSTRAINT f FOREIGN KEY (order_id) REFERENCES orders (id), MODIFY orders BIGINT",
      "ALTER TABLE `lines` DROP COLUMN orders",
      "ALTER TABLE notes RENAME INDEX order_id TO orders, COMMENT = 'orders'",
      "DROP TABLE notes /* orders */",
      "TRUNCATE `lines` -- orders",
      "ALTER TABLE orders COMMENT = 'x', AUTO_INCREMENT = 100, ADD INDEX by_qty (qty)",
      "ALTER TABLE orders ALTER INDEX by_qty INVISIBLE",
      "ALTER TABLE orders RENAME KEY by_qty TO by_amount",
      "REPAIR TABLE orders",
      "CREATE PROCEDURE touch() BEGIN TRUNCATE orders; END",
      "INSERT INTO orders VALUES (4, 'new', 4)",
    );
    await run();

    expect(idsAndStatus(destination)).toStrictEqual([...INITIAL, [4, "new"]]);
  });

  it.each([
    [
      "EXCHANGE PARTITION",
      [
        "CREATE TABLE parts (id BIGINT PRIMARY KEY, status VARCHAR(40) NOT NULL, qty INT) PARTITION BY RANGE (id) (PARTITION p VALUES LESS THAN MAXVALUE)",
      ],
      "ALTER TABLE parts EXCHANGE PARTITION p WITH TABLE orders",
    ],
  ])("statements that name the table: %s with another table fails", async (_label, setup, sql) => {
    const { orders, run } = await copied(setup);

    await orders.exec(sql);

    expect((await runErrorOf(run())).message).toContain("may change the table");
  });

  it("columns that the user may not read fail the check, naming the grant", async () => {
    const orders = await shop(admin, url);
    const user = `u_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const asUser = new URL(url);

    asUser.username = user;
    asUser.password = "pw";
    asUser.pathname = `/${orders.database}`;

    await admin.query(`CREATE USER '${user}'@'%' IDENTIFIED BY 'pw'`);
    await admin.query(
      `GRANT SELECT (id, status) ON ${quoted(orders.database)}.orders TO '${user}'@'%'`,
    );
    await admin.query(`GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO '${user}'@'%'`);

    try {
      const changes = mysqlSource({ uri: asUser.toString() }).changes("orders", {
        primaryKey: "id",
      });

      expect(await runErrorOf(datatap({ destination: memory() }).run(changes))).toMatchObject({
        kind: "auth",
        hint: expect.stringContaining("SELECT on the table"),
      });
    } finally {
      await admin.query(`DROP USER '${user}'@'%'`);
    }
  });

  it("reads a row event over 16 MB next to a small change", async () => {
    const orders = await shop(admin, url, [
      "CREATE TABLE files (id INT PRIMARY KEY, body LONGBLOB)",
      "INSERT INTO files VALUES (1, 'small'), (2, 'small')",
    ]);
    const destination = memory();
    const tap = datatap({ destination });
    const files = orders.changes({}, "files");

    await tap.run(files);
    await orders.exec(
      "BEGIN",
      "UPDATE files SET body = REPEAT('a', 17000000) WHERE id = 2",
      "DELETE FROM files WHERE id = 2",
      "UPDATE files SET body = 'changed' WHERE id = 1",
      "COMMIT",
    );
    await tap.run(files);
    await orders.exec("FLUSH BINARY LOGS");

    expect(destination.rows("files").map((row) => [row["id"], String(row["body"])])).toStrictEqual([
      [1, String.raw`\x6368616e676564`],
    ]);
  });

  it("releases its connection when the run's signal aborts while it reads changes", async () => {
    const orders = await shop(admin, url);
    const pool = createPool({ uri: url, connectionLimit: 1 });

    try {
      const changes = mysqlSource({ pool, database: orders.database }).changes("orders", {
        primaryKey: "id",
      });
      const destination = memory();
      const tap = datatap({ destination });

      await tap.run(changes);
      await orders.exec("INSERT INTO orders VALUES (4, 'new', 4)");

      const controller = new AbortController();
      const aborting: Resource = {
        ...changes,
        async *load(context) {
          for await (const page of changes.load(context)) {
            controller.abort();

            yield page;
          }
        },
      };
      const error = await runErrorOf(tap.run(aborting, { signal: controller.signal }));

      (await pool.getConnection()).release();
      await tap.run(changes);

      expect(error.kind).toBe("cancelled");
      expect(idsAndStatus(destination)).toStrictEqual([...INITIAL, [4, "new"]]);
    } finally {
      await pool.end();
    }
  });

  it.each([
    ["MyISAM", "CREATE TABLE other (id INT PRIMARY KEY) ENGINE = MyISAM"],
    [
      "MRG_MYISAM",
      "CREATE TABLE part (id INT PRIMARY KEY) ENGINE = MyISAM",
      "CREATE TABLE other (id INT PRIMARY KEY) ENGINE = MERGE UNION = (part) INSERT_METHOD = LAST",
    ],
  ])("storage engines: a %s table is refused", async (engine, ...setup) => {
    const orders = await shop(admin, url, setup);

    expect(
      await faultOf(datatap({ destination: memory() }).run(orders.changes({}, "other"))),
    ).toStrictEqual({
      kind: "data",
      message: expect.stringContaining(`uses the storage engine ${engine}`),
      hint: expect.stringContaining("table()"),
    });
  });

  it.each([
    ["a maxChanges of zero", { maxChanges: 0 }, "maxChanges"],
    ["a fractional maxChanges", { maxChanges: 1.5 }, "maxChanges"],
    ["a fractional pageSize", { pageSize: 1.5 }, "pageSize"],
  ])("throws a TypeError for %s", (_label, options, mention) => {
    expect(() =>
      mysqlSource({ uri: url }).changes("orders", { primaryKey: "id", ...options }),
    ).toThrow(new RegExp(mention));
  });

  it.each([
    ["a table that does not exist", "nope", "id", "is not a base table"],
    ["a view", "recent", "id", "is not a base table"],
    ["a primaryKey that is not the table's", "orders", "status", "is (id), not (status)"],
    ["a table without a primary key", "loose", "id", "is (), not (id)"],
  ])("fails %s", async (_label, table, primaryKey, message) => {
    const orders = await shop(admin, url, [
      "CREATE VIEW recent AS SELECT * FROM orders",
      "CREATE TABLE loose (id INT)",
    ]);
    const error = await runErrorOf(
      datatap({ destination: memory() }).run(orders.changes({ primaryKey }, table)),
    );

    expect([error.kind, error.message]).toStrictEqual(["data", expect.stringContaining(message)]);
  });

  it.each([
    ["a stored position", undefined, "orders", "is not a position of a copy"],
    [
      "a stored position with a wrong count",
      undefined,
      "00000000000000000002| x",
      "is not a position",
    ],
    ["a stored cursor", "not-a-position", undefined, "is not a position in the binary log"],
    [
      "a stored cursor whose anchor is not in its set",
      "00000000000000000003|3e11fa47-71ca-11e1-9e33-c80aa9429562:1-3;3e11fa47-71ca-11e1-9e33-c80aa9429562:4@1;shop/orders",
      undefined,
      "is not a position in the binary log",
    ],
    [
      "a stored cursor without an anchor",
      "00000000000000000003|3e11fa47-71ca-11e1-9e33-c80aa9429562:1-3;;shop/orders",
      undefined,
      "is not a position in the binary log",
    ],
    [
      "a stored cursor whose count differs from its set",
      "00000000000000000005|3e11fa47-71ca-11e1-9e33-c80aa9429562:1-3;3e11fa47-71ca-11e1-9e33-c80aa9429562:3@1;shop/orders",
      undefined,
      "is not a position in the binary log",
    ],
  ])("fails %s that datatap did not write", async (_label, lastValue, resumeFrom, message) => {
    const orders = await shop(admin, url);
    const error = await loadError(orders.changes(), lastValue, resumeFrom);

    expect([error.kind, error.hint, error.message]).toStrictEqual([
      "data",
      REFRESH,
      expect.stringContaining(message),
    ]);
  });

  it("a server that lacks the cursor's transactions fails, and writes nothing", async () => {
    const orders = await shop(admin, url);
    const error = await loadError(
      orders.changes(),
      `00000000000000000003|3e11fa47-71ca-11e1-9e33-c80aa9429562:1-3;3e11fa47-71ca-11e1-9e33-c80aa9429562:3@1;${orders.database}/orders`,
    );

    expect([error.kind, error.message]).toStrictEqual([
      "data",
      expect.stringMatching(/purged|does not have transaction/),
    ]);
  });

  it.each([
    ["REPLICATION CLIENT", "REPLICATION SLAVE"],
    ["REPLICATION SLAVE", "REPLICATION CLIENT"],
  ])("fails a user without %s as auth with a hint that names it", async (missing, granted) => {
    const { orders } = await copied();
    const user = `u_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const asUser = new URL(url);

    asUser.username = user;
    asUser.password = "pw";
    asUser.pathname = `/${orders.database}`;

    await session(admin, async (connection) => {
      await connection.query(`CREATE USER '${user}'@'%' IDENTIFIED BY 'pw'`);
      await connection.query(`GRANT SELECT ON ${quoted(orders.database)}.orders TO '${user}'@'%'`);
      await connection.query(`GRANT ${granted} ON *.* TO '${user}'@'%'`);
    });

    try {
      const source = mysqlSource({ uri: asUser.toString(), database: orders.database });
      const changes = source.changes("orders", { primaryKey: "id" });
      const destination = memory();
      const tap = datatap({ destination });
      const first = await tap.run(changes).then(
        () => undefined,
        (error: unknown) => error,
      );

      await orders.exec("INSERT INTO orders VALUES (4, 'new', 4)");

      const error = first === undefined ? await runErrorOf(tap.run(changes)) : first;

      expect(error).toMatchObject({ kind: "auth", hint: expect.stringContaining(missing) });
    } finally {
      await admin.query(`DROP USER '${user}'@'%'`);
    }
  });
});
