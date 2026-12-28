import { datatap, memory } from "@datatap/core";
import { createPool } from "mysql2/promise";
import type { Pool, PoolConnection, PoolOptions } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { mysql } from "../mysql.ts";
import { freshName, quoted, readbackPool, select } from "../readback.test-utils.ts";
import { mysqlSource } from "../source.ts";
import { faultOf, idsAndStatus, INITIAL, shop } from "./server.test-utils.ts";

const url = inject("mysqlUrl");

let admin: Pool;

beforeAll(() => {
  admin = readbackPool(url);
});

afterAll(async () => {
  await admin.end();
});

const CONNECTIONS = 4;

const withAppPool = async <A>(work: (pool: Pool) => Promise<A>, options: PoolOptions = {}) => {
  const pool = createPool({ uri: url, connectionLimit: CONNECTIONS, ...options });

  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
};

const onEachConnection = async (
  pool: Pool,
  work: (connection: PoolConnection) => Promise<void>,
) => {
  const connections = await Promise.all(
    Array.from({ length: CONNECTIONS }, () => pool.getConnection()),
  );

  await Promise.all(connections.map(work));

  for (const connection of connections) {
    connection.release();
  }
};

const leaving = (pool: Pool, database: string, ...statements: ReadonlyArray<string>) =>
  onEachConnection(pool, async (connection) => {
    await connection.query(`USE ${quoted(database)}`);

    for (const statement of statements) {
      await connection.query(statement);
    }
  });

const counted = (n: number) => ["plain", "漢字", "😀"].map((id) => ({ id, n }));

const wordsIn = (destination: ReturnType<typeof memory>) =>
  destination
    .rows("words")
    .map((row) => ({ id: String(row["id"]), n: row["n"] }))
    .toSorted((left, right) => (left.id < right.id ? -1 : 1));

const SHAPE = "(id BIGINT PRIMARY KEY, status VARCHAR(40) NOT NULL, qty INT)";

describe("mysqlSource changes through a pool the app owns", () => {
  it.each([
    ["an open transaction", ["START TRANSACTION", "SELECT * FROM orders"]],
    ["a temporary table of the same name", [`CREATE TEMPORARY TABLE orders ${SHAPE}`]],
  ])("applies every change past %s the app left on a connection", async (_label, left) => {
    const orders = await shop(admin, url);

    await withAppPool(async (pool) => {
      const destination = memory();
      const tap = datatap({ destination });
      const { database } = orders;
      const changes = mysqlSource({ pool, database }).changes("orders", { primaryKey: "id" });

      await tap.run(changes);
      await leaving(pool, database, ...left);
      await orders.exec(
        "UPDATE orders SET status = 'paid' WHERE id = 1",
        "DELETE FROM orders WHERE id = 2",
        "INSERT INTO orders VALUES (4, 'new', 4)",
      );
      await tap.run(changes);

      expect(idsAndStatus(destination)).toStrictEqual([
        [1, "paid"],
        [3, "new"],
        [4, "new"],
      ]);
    });
  });

  it("copies the table as it is now, not as an open transaction of the app sees it", async () => {
    const orders = await shop(admin, url);

    await withAppPool(async (pool) => {
      const { database } = orders;
      const destination = memory();
      const tap = datatap({ destination });
      const changes = mysqlSource({ pool, database }).changes("orders", { primaryKey: "id" });

      await leaving(pool, database, "START TRANSACTION", "SELECT * FROM orders");
      await orders.exec("UPDATE orders SET status = 'paid' WHERE id = 1");
      await tap.run(changes);

      expect(idsAndStatus(destination)).toStrictEqual([[1, "paid"], ...INITIAL.slice(1)]);
    });
  });

  it.each([
    [
      "changes()",
      (pool: Pool, database: string) =>
        datatap({ destination: memory() }).run(
          mysqlSource({ pool, database }).changes("orders", { primaryKey: "id" }),
        ),
    ],
    [
      "table()",
      (pool: Pool, database: string) =>
        datatap({ destination: memory() }).run(mysqlSource({ pool, database }).table("orders")),
    ],
    [
      "the destination",
      (pool: Pool, database: string) =>
        datatap({ destination: mysql({ pool, database }) }).run(
          mysqlSource({ uri: url, database }).table("orders", { table: "copy" }),
        ),
    ],
  ])("%s does not commit a write that the app left open", async (_label, run) => {
    const orders = await shop(admin, url);

    await withAppPool(async (pool) => {
      await leaving(
        pool,
        orders.database,
        "SET autocommit = 0",
        "SET completion_type = CHAIN",
        "INSERT INTO orders VALUES (CONNECTION_ID() + 1000, 'abandoned', 0)",
      );
      await run(pool, orders.database);
    });

    expect(
      await select(
        admin,
        `SELECT status FROM ${quoted(orders.database)}.orders WHERE status = 'abandoned'`,
      ),
    ).toStrictEqual([]);
  });

  it("follows the database of the pool when the app left another one selected", async () => {
    const orders = await shop(admin, url);
    const other = await shop(admin, url, ["UPDATE orders SET status = 'other'"]);

    await withAppPool(
      async (pool) => {
        const destination = memory();
        const tap = datatap({ destination });
        const changes = mysqlSource({ pool }).changes("orders", { primaryKey: "id" });

        await leaving(pool, other.database);
        await tap.run(changes);

        expect(idsAndStatus(destination)).toStrictEqual(INITIAL);

        await orders.exec("DELETE FROM orders WHERE id = 1");
        await other.exec("UPDATE orders SET status = 'other again'");
        await tap.run(changes);

        expect(idsAndStatus(destination)).toStrictEqual(INITIAL.slice(1));
      },
      { uri: Object.assign(new URL(url), { pathname: `/${orders.database}` }).toString() },
    );
  });

  it("leaves the app only connections whose session the app set up itself", async () => {
    const orders = await shop(admin, url);

    await withAppPool(async (pool) => {
      pool.on("connection", (connection) => {
        void connection.query("SET @tenant = 7, time_zone = '+05:30'");
      });

      const { database } = orders;
      const changes = mysqlSource({ pool, database }).changes("orders", { primaryKey: "id" });
      const tap = datatap({ destination: memory() });

      await tap.run(changes);
      await orders.exec("UPDATE orders SET status = 'paid' WHERE id = 1");
      await tap.run(changes);

      const seen: Array<unknown> = [];

      await onEachConnection(pool, async (connection) => {
        const [rows] = await connection.query(
          "SELECT @tenant AS tenant, @@session.time_zone AS zone",
        );

        seen.push(rows);
      });

      expect(seen).toStrictEqual(
        Array.from({ length: CONNECTIONS }, () => [{ tenant: 7, zone: "+05:30" }]),
      );
    });
  });

  const KEYS = "'漢字', 1), ('😀', 1), ('plain', 1";

  const words = async () => {
    const database = freshName("cdc");

    await admin.query(`CREATE DATABASE ${quoted(database)}`);
    await admin.query(
      `CREATE TABLE ${quoted(database)}.words (id VARCHAR(40) CHARACTER SET utf8mb4 PRIMARY KEY, n INT)`,
    );
    await admin.query(`INSERT INTO ${quoted(database)}.words VALUES (${KEYS})`);

    return {
      database,
      count: () => admin.query(`UPDATE ${quoted(database)}.words SET n = n + 1`),
    };
  };

  it.each(["utf8mb4", "utf8", "latin1", "gbk"])(
    "reads and follows keys of any script when the uri asks for %s",
    async (charset) => {
      const { database, count } = await words();
      const asked = new URL(url);

      asked.searchParams.set("charset", charset);

      const source = mysqlSource({ uri: asked.toString(), database });
      const destination = memory();
      const tap = datatap({ destination });

      await tap.run(source.changes("words", { primaryKey: "id" }));

      const copied = wordsIn(destination);

      await count();
      await tap.run(source.changes("words", { primaryKey: "id" }));
      await tap.run(source.table("words", { table: "again", write: "merge", primaryKey: "id" }));

      expect([copied, wordsIn(destination)]).toStrictEqual([counted(1), counted(2)]);
      expect(destination.rows("again")).toHaveLength(3);
      expect(destination.rows("again").map((row) => row["id"])).toContain("😀");
    },
  );

  it.each(["latin1", "gbk"])(
    "reads and follows keys of any script when the app's pool speaks %s",
    async (charset) => {
      const { database, count } = await words();

      await withAppPool(
        async (pool) => {
          const destination = memory();
          const tap = datatap({ destination });
          const changes = mysqlSource({ pool, database }).changes("words", { primaryKey: "id" });

          await tap.run(changes);
          await leaving(pool, database, "SET NAMES latin1");
          await count();
          await tap.run(changes);

          expect(wordsIn(destination)).toStrictEqual(counted(2));
        },
        { charset },
      );
    },
  );

  it.each([
    ["big numbers as text", { supportBigNumbers: true, bigNumberStrings: true }],
    ["rows as arrays", { rowsAsArray: true }],
    ["rows nested by table", { nestTables: true }],
  ])("copies, follows and writes through a pool that asks for %s", async (_label, options) => {
    const orders = await shop(admin, url);

    await withAppPool(async (pool) => {
      const { database } = orders;
      const source = mysqlSource({ pool, database });
      const destination = memory();
      const tap = datatap({ destination });

      await tap.run(source.changes("orders", { primaryKey: "id" }));
      await orders.exec("UPDATE orders SET status = 'paid' WHERE id = 1");
      await tap.run(source.changes("orders", { primaryKey: "id" }));

      const written = await datatap({ destination: mysql({ pool, database }) }).run(
        source.table("orders", { table: "copy" }),
      );

      expect(idsAndStatus(destination)).toStrictEqual([[1, "paid"], ...INITIAL.slice(1)]);
      expect(written.resources).toMatchObject([{ rowCount: 3 }]);
    }, options);
  });

  it("reads timestamps in UTC when a hook of the pool sets another zone late", async () => {
    const orders = await shop(admin, url, [
      "SET time_zone = '+00:00'",
      "CREATE TABLE visits (id TIMESTAMP PRIMARY KEY, status VARCHAR(40))",
      "INSERT INTO visits VALUES ('2024-01-01 10:00:00', 'new')",
    ]);

    await withAppPool(async (pool) => {
      const hooked: Array<Promise<void>> = [];

      pool.pool.on("connection", (connection) => {
        const statements = Array.from({ length: 6 }, () => "SET time_zone = '-08:00'");

        hooked.push(
          (async () => {
            for (const statement of statements) {
              await connection.promise().query(statement);
            }
          })().catch(() => undefined),
        );
      });

      const { database } = orders;
      const destination = memory();
      const tap = datatap({ destination });
      const changes = mysqlSource({ pool, database }).changes("visits", { primaryKey: "id" });

      await tap.run(changes);
      await orders.exec("UPDATE visits SET status = 'paid'");
      await tap.run(changes);
      await Promise.all(hooked);

      expect(
        destination.rows("visits").map((row) => [String(row["id"]).slice(0, 13), row["status"]]),
      ).toStrictEqual([["2024-01-01T10", "paid"]]);
    });
  });

  it("asks for a uri when mysql2 does not show how the pool connects", async () => {
    const orders = await shop(admin, url);

    await withAppPool(async (pool) => {
      const { getConnection, end } = pool;
      const other = Object.assign(Object.create(pool), {
        getConnection: getConnection.bind(pool),
        end: end.bind(pool),
        pool: { config: {} },
      });
      const source = mysqlSource({ pool: other, database: orders.database });

      expect(
        await faultOf(
          datatap({ destination: memory() }).run(source.changes("orders", { primaryKey: "id" })),
        ),
      ).toStrictEqual({
        kind: "data",
        message: expect.stringContaining("how a pool connects"),
        hint: expect.stringContaining("uri"),
      });
    });
  });
});
