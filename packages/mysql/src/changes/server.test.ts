import { datatap, memory } from "@datatap/core";
import type { StartedMySqlContainer } from "@testcontainers/mysql";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { mysqlContainer, urlOf } from "../container.test-utils.ts";
import { freshName, quoted, readbackPool, select } from "../readback.test-utils.ts";
import { mysqlSource } from "../source.ts";
import {
  addressOf,
  crashingAfter,
  faultOf,
  idsAndStatus,
  INITIAL,
  runErrorOf,
  session,
  shop,
} from "./server.test-utils.ts";

let container: StartedMySqlContainer;
let ignoring: StartedMySqlContainer;
let picking: StartedMySqlContainer;
let silent: StartedMySqlContainer;
let admin: Pool;
let url: string;

beforeAll(async () => {
  [container, ignoring, picking, silent] = await Promise.all([
    mysqlContainer("--lower-case-table-names=1").start(),
    mysqlContainer("--binlog-ignore-db=left_out", "--performance-schema=OFF").start(),
    mysqlContainer("--binlog-do-db=followed", "--performance-schema=OFF").start(),
    mysqlContainer("--skip-log-bin", "--performance-schema=OFF").start(),
  ]);
  url = urlOf(container);
  admin = readbackPool(url);
}, 180_000);

afterAll(async () => {
  await admin.end();
  await Promise.all([container.stop(), ignoring.stop(), picking.stop(), silent.stop()]);
}, 60_000);

const REFRESH = expect.stringContaining("fullRefresh: true");

const copied = async (setup: ReadonlyArray<string> = []) => {
  const orders = await shop(admin, url, setup);
  const destination = memory();
  const tap = datatap({ destination });

  await tap.run(orders.changes());

  return { orders, destination, tap, run: () => tap.run(orders.changes()) };
};

const purge = async () => {
  await admin.query("FLUSH BINARY LOGS");

  const [current] = await select(admin, "SHOW BINARY LOG STATUS");

  await session(admin, (connection) =>
    connection.query("PURGE BINARY LOGS TO ?", [String(current?.["File"])]),
  );
};

const reset = () => admin.query("RESET BINARY LOGS AND GTIDS");

const gtidsOf = (executed: string) =>
  executed
    .split(",")
    .flatMap((part) => part.split(":").slice(1))
    .reduce((count, interval) => {
      const [first = 0, last = first] = interval.split("-").map(Number);

      return count + last - first + 1;
    }, 0);

const OTHER_SERVER = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

const writerOf = (uuid: string | undefined) => {
  let gno = 0;

  return (database: string, count: number) =>
    session(admin, async (connection) => {
      await connection.query(`USE ${quoted(database)}`);

      for (let write = 0; write < count; write += 1) {
        gno += 1;
        await connection.query(
          `SET gtid_next = '${uuid === undefined ? "AUTOMATIC" : `${uuid}:${gno}`}'`,
        );
        await connection.query("UPDATE orders SET qty = qty + 1");
      }

      await connection.query("SET gtid_next = 'AUTOMATIC'");
    });
};

const gtidMode = async (...modes: ReadonlyArray<string>) => {
  for (const mode of modes) {
    await admin.query(`SET GLOBAL gtid_mode = ${mode}`);
  }
};

const waitingForAck = async (): Promise<true> => {
  const [status] = await select(admin, "SHOW STATUS LIKE 'Rpl_semi_sync_source_wait_sessions'");

  return Number(status?.["Value"]) > 0 ? true : waitingForAck();
};

const holdingACommit = async <A>(
  commit: () => Promise<void>,
  inWindow: () => Promise<A>,
): Promise<A> => {
  await admin.query("INSTALL PLUGIN rpl_semi_sync_source SONAME 'semisync_source.so'");

  try {
    await admin.query("SET GLOBAL rpl_semi_sync_source_timeout = 600000");
    await admin.query("SET GLOBAL rpl_semi_sync_source_enabled = 1");

    const held = commit();

    await waitingForAck();

    const seen = await inWindow();

    await admin.query("SET GLOBAL rpl_semi_sync_source_enabled = 0");
    await held;

    return seen;
  } finally {
    await admin.query("SET GLOBAL rpl_semi_sync_source_enabled = 0");
    await admin.query("UNINSTALL PLUGIN rpl_semi_sync_source");
  }
};

describe("mysqlSource changes against the server's state", () => {
  it("purged binlogs fail the run, and nothing is written", async () => {
    const { orders, destination, run } = await copied();

    await orders.exec("UPDATE orders SET status = 'paid' WHERE id = 1");
    await purge();

    expect(await faultOf(run())).toStrictEqual({
      kind: "data",
      message: expect.stringContaining("purged the binary log"),
      hint: REFRESH,
    });
    expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
  });

  it("a copy that resumes after the log is gone fails", async () => {
    const orders = await shop(admin, url);
    const tap = datatap({ destination: memory(), batchSize: 1 });
    const resource = orders.changes({ pageSize: 1 });

    await tap.run(crashingAfter(resource, 2)).catch(() => undefined);
    await orders.exec("UPDATE orders SET status = 'paid' WHERE id = 1");
    await purge();

    expect((await runErrorOf(tap.run(resource))).message).toContain("purged the binary log");
  });

  it("a server that lacks the cursor's transactions fails after its log is reset", async () => {
    const { run } = await copied();

    await reset();

    expect(await faultOf(run())).toStrictEqual({
      kind: "data",
      message: expect.stringContaining("does not have transaction"),
      hint: REFRESH,
    });
  });

  it("a transaction that the log does not hold fails the run", async () => {
    const { orders, destination, run } = await copied();

    await admin.query("FLUSH BINARY LOGS");
    await orders.exec("INSERT INTO orders VALUES (4, 'lost', 4)");

    const [holding] = await select(admin, "SHOW BINARY LOG STATUS");
    const file = String(holding?.["File"]);

    await admin.query("FLUSH BINARY LOGS");
    await orders.exec("INSERT INTO orders VALUES (5, 'kept', 5)");
    await container.exec([
      "sh",
      "-c",
      `cd /var/lib/mysql && grep -v '${file}$' binlog.index > /tmp/index && cat /tmp/index > binlog.index && rm ${file}`,
    ]);

    try {
      expect(await faultOf(run())).toStrictEqual({
        kind: "data",
        message: expect.stringContaining("does not hold transaction"),
        hint: REFRESH,
      });
      expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
    } finally {
      await reset();
    }
  });

  it.each([
    ["this server's", undefined],
    ["another server's", OTHER_SERVER],
  ])("reused GTIDs of %s transactions fail a run, and nothing is written", async (_label, uuid) => {
    await reset();

    const orders = await shop(admin, url);
    const destination = memory();
    const tap = datatap({ destination });
    const write = writerOf(uuid);

    if (uuid !== undefined) {
      await reset();
    }

    await write(orders.database, 2);
    await tap.run(orders.changes());

    const copiedRows = destination.rows("orders");
    const count = gtidsOf(await orders.executed());

    await reset();
    await writerOf(uuid)(orders.database, count + 1);

    expect(await faultOf(tap.run(orders.changes()))).toStrictEqual({
      kind: "data",
      message: expect.stringContaining("used the GTID again"),
      hint: REFRESH,
    });
    expect(destination.rows("orders")).toStrictEqual(copiedRows);
  });

  it("reused GTIDs fail a resumed copy before it reads another page", async () => {
    await reset();

    const orders = await shop(admin, url);
    const destination = memory();
    const tap = datatap({ destination, batchSize: 1 });
    const resource = orders.changes({ pageSize: 1 });

    await tap.run(crashingAfter(resource, 2)).catch(() => undefined);

    const copiedRows = destination.rows("orders");
    const count = gtidsOf(await orders.executed());

    await reset();
    await writerOf(undefined)(orders.database, count + 1);

    expect((await runErrorOf(tap.run(resource))).message).toContain("used the GTID again");
    expect(destination.rows("orders")).toStrictEqual(copiedRows);
  });

  it("a purged anchor leaves nothing to compare, so the runs go on and a copy waits for a write", async () => {
    const { orders, destination, run } = await copied();

    await purge();
    await run();
    await orders.exec("UPDATE orders SET status = 'paid' WHERE id = 1");
    await run();
    await purge();

    const later = memory();
    const unanchored = await faultOf(datatap({ destination: later }).run(orders.changes()));

    await orders.exec("CREATE TABLE busy (id INT)");
    await datatap({ destination: later }).run(orders.changes());

    expect(unanchored).toStrictEqual({
      kind: "data",
      message: expect.stringContaining("no transaction with a GTID yet"),
      hint: expect.stringContaining("Commit any write"),
    });

    expect(idsAndStatus(destination)).toStrictEqual([
      [1, "paid"],
      [2, "new"],
      [3, "new"],
    ]);
    expect(idsAndStatus(later)).toStrictEqual(idsAndStatus(destination));
  });

  it("a copy without a GTID to notice a reset by fails, and one of another server is enough", async () => {
    const orders = await shop(admin, url);
    const destination = memory();
    const tap = datatap({ destination });

    await reset();

    const empty = await faultOf(tap.run(orders.changes()));

    await orders.exec("CREATE TABLE busy (id INT)");
    await purge();
    await writerOf(OTHER_SERVER)(orders.database, 2);
    await tap.run(orders.changes());
    await reset();
    await writerOf(OTHER_SERVER)(orders.database, 2);
    await orders.exec("UPDATE orders SET status = 'paid' WHERE id = 1");

    expect(empty).toStrictEqual({
      kind: "data",
      message: expect.stringContaining("no transaction with a GTID yet"),
      hint: expect.stringContaining("Commit any write"),
    });
    expect((await runErrorOf(tap.run(orders.changes()))).message).toContain("used the GTID again");
  });

  it("reused GTIDs of another server are noticed on a server that wrote before it followed that one", async () => {
    await reset();

    const orders = await shop(admin, url);

    await reset();

    const [mine] = await select(admin, "SELECT @@global.server_uuid AS uuid");
    const own = String(mine?.["uuid"]);
    const applying = (writes: ReadonlyArray<readonly [uuid: string, gno: number, time: number]>) =>
      session(admin, async (connection) => {
        await connection.query(`USE ${quoted(orders.database)}`);

        for (const [uuid, gno, time] of writes) {
          await connection.query(`SET original_commit_timestamp = ${1_700_000_000_000_000 + time}`);
          await connection.query(`SET gtid_next = '${uuid}:${gno}'`);
          await connection.query("UPDATE orders SET qty = qty + 1 WHERE id = 1");
        }

        await connection.query("SET gtid_next = 'AUTOMATIC'");
      });
    const backup = [
      [own, 1, 1],
      [own, 2, 2],
      [own, 3, 3],
      [OTHER_SERVER, 1, 4],
    ] as const;
    const tap = datatap({ destination: memory() });

    await applying([...backup, [OTHER_SERVER, 2, 5]]);
    await admin.query("FLUSH BINARY LOGS");
    await admin.query("FLUSH BINARY LOGS");
    await tap.run(orders.changes());
    await reset();
    await applying([...backup, [OTHER_SERVER, 2, 6]]);

    try {
      expect((await runErrorOf(tap.run(orders.changes()))).message).toContain(
        `${OTHER_SERVER}:2 is not the one`,
      );
    } finally {
      await reset();
    }
  });

  it("anonymous transactions written while gtid_mode was off fail the next run", async () => {
    const { orders, destination, run } = await copied();
    try {
      await gtidMode("ON_PERMISSIVE", "OFF_PERMISSIVE");

      try {
        await orders.exec("UPDATE orders SET status = 'paid' WHERE id = 1");
      } finally {
        await gtidMode("ON_PERMISSIVE", "ON");
      }

      expect(await faultOf(run())).toStrictEqual({
        kind: "data",
        message: expect.stringMatching(/anonymous|without a GTID/i),
        hint: REFRESH,
      });
      expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
    } finally {
      await reset();
    }
  });

  it("statement-format writes fail", async () => {
    const { orders, destination, run } = await copied();

    await orders.exec(
      "SET SESSION binlog_format = STATEMENT",
      "UPDATE orders SET status = 'paid' WHERE id = 1",
    );

    expect((await runErrorOf(run())).message).toContain("may change the table");
    expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
  });

  it("statement-format writes of another table fail, because its trigger can write ours", async () => {
    const { orders, destination, run } = await copied([
      "CREATE TABLE busy (id INT PRIMARY KEY)",
      "CREATE TRIGGER pay AFTER INSERT ON busy FOR EACH ROW UPDATE orders SET status = 'paid' WHERE id = NEW.id",
    ]);

    await orders.exec("SET SESSION binlog_format = STATEMENT", "INSERT INTO busy VALUES (1)");

    expect(await faultOf(run())).toStrictEqual({
      kind: "data",
      message: expect.stringContaining("may change the table"),
      hint: REFRESH,
    });
    expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
  });

  it("tagged GTIDs are refused", async () => {
    const { orders, run } = await copied();

    await orders.exec(
      "SET gtid_next = 'AUTOMATIC:datatap'",
      "INSERT INTO orders VALUES (4, 'new', 4)",
      "SET gtid_next = 'AUTOMATIC'",
    );

    try {
      expect((await runErrorOf(run())).message).toContain("tagged GTIDs");
    } finally {
      await reset();
    }
  });

  it("minimal row metadata in a logged event fails the run", async () => {
    const { orders, destination, run } = await copied();

    await admin.query("SET GLOBAL binlog_row_metadata = MINIMAL");

    try {
      await orders.exec("INSERT INTO orders VALUES (4, 'new', 4)");
    } finally {
      await admin.query("SET GLOBAL binlog_row_metadata = FULL");
    }

    expect((await runErrorOf(run())).message).toContain('logged without a column "id"');
    expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
  });

  it.each([
    ["binlog_row_metadata", "MINIMAL", "FULL", "SET PERSIST binlog_row_metadata = FULL"],
    ["binlog_format", "MIXED", "ROW", "SET PERSIST binlog_format = ROW"],
    ["gtid_mode", "ON_PERMISSIVE", "ON", "SET PERSIST gtid_mode = ON"],
    [
      "binlog_error_action",
      "IGNORE_ERROR",
      "ABORT_SERVER",
      "SET PERSIST binlog_error_action = ABORT_SERVER. Then run with fullRefresh: true",
    ],
  ])(
    "fails while %s is %s, naming the statement that fixes it",
    async (name, wrong, right, fix) => {
      const orders = await shop(admin, url);

      await admin.query(`SET GLOBAL ${name} = ${wrong}`);

      try {
        expect(
          await faultOf(datatap({ destination: memory() }).run(orders.changes())),
        ).toStrictEqual({
          kind: "data",
          message: `Resource "orders" failed: MySQL cannot be followed because ${name} is ${wrong}.`,
          hint: expect.stringContaining(fix),
        });
      } finally {
        await admin.query(`SET GLOBAL ${name} = ${right}`);
      }
    },
  );

  it("a commit held between the binlog and the engine is applied by the run after it commits", async () => {
    const { orders, destination, run } = await copied();

    const inWindow = await holdingACommit(
      () => orders.exec("UPDATE orders SET status = 'paid' WHERE id = 1"),
      async () => {
        await run();

        return idsAndStatus(destination);
      },
    );

    await run();

    expect(inWindow).toStrictEqual(INITIAL);
    expect(idsAndStatus(destination)).toStrictEqual([
      [1, "paid"],
      [2, "new"],
      [3, "new"],
    ]);
  });

  it("a reset while a copy starts fails it when a reused GTID is not committed yet", async () => {
    await reset();

    const orders = await shop(admin, url);
    const destination = memory();
    const count = gtidsOf(await orders.executed());
    const checked = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const address = await addressOf(async (connection) => {
      if (connection === 1) {
        checked.resolve();
        await gate.promise;
      }

      return url;
    });

    try {
      const { database } = orders;
      const changes = mysqlSource({ uri: address.uriFor(url), database }).changes("orders", {
        primaryKey: "id",
      });
      const copy = runErrorOf(datatap({ destination }).run(changes));

      await checked.promise;
      await reset();
      await orders.exec(
        ...Array.from({ length: count - 1 }, (_, index) => `CREATE TABLE t${index} (id INT)`),
      );

      const error = await holdingACommit(
        () => orders.exec("UPDATE orders SET status = 'paid' WHERE id = 1"),
        () => {
          gate.resolve();

          return copy;
        },
      );

      expect(error).toMatchObject({
        kind: "transient",
        message: expect.stringContaining("lacks transactions which another connection"),
        hint: expect.stringContaining("Run again"),
      });
      expect(destination.tables()).toStrictEqual([]);
    } finally {
      gate.resolve();
      address.close();
    }
  });

  it("table name case is ignored when the server ignores it", async () => {
    const { orders, destination, run } = await copied();

    await orders.exec("INSERT INTO ORDERS VALUES (4, 'late', 4)");
    await run();

    expect(idsAndStatus(destination)).toStrictEqual([...INITIAL, [4, "late"]]);

    await orders.exec("TRUNCATE Orders");

    expect((await runErrorOf(run())).message).toContain("may change the table");
  });

  it.each(["TRUNCATE `ORDİ`", "ALTER TABLE `ordİ` DROP COLUMN qty"])(
    "table name case: a server that ignores it reads %s as ordi, so it fails the run",
    async (statement) => {
      const orders = await shop(admin, url, ["CREATE TABLE ordi LIKE orders"]);
      const tap = datatap({ destination: memory() });
      const ordi = orders.changes({}, "ordi");

      await tap.run(ordi);
      await orders.exec(statement, "CREATE TABLE IF NOT EXISTS ordi LIKE orders");

      expect((await runErrorOf(tap.run(ordi))).message).toContain("may change the table");
    },
  );

  it("a dirty row is not copied from a server whose sessions read uncommitted rows", async () => {
    const orders = await shop(admin, url);
    const writer = await admin.getConnection();

    await admin.query("SET GLOBAL transaction_isolation = 'READ-UNCOMMITTED'");

    try {
      const destination = memory();
      const tap = datatap({ destination });

      await writer.query(`USE ${quoted(orders.database)}`);
      await writer.beginTransaction();
      await writer.query("INSERT INTO orders VALUES (4, 'dirty', 4)");
      await tap.run(orders.changes());
      await writer.rollback();
      await tap.run(orders.changes());

      expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
    } finally {
      writer.destroy();
      await admin.query("SET GLOBAL transaction_isolation = 'REPEATABLE-READ'");
    }
  });

  it("a low sql_select_limit cuts no row off a read", async () => {
    const orders = await shop(admin, url);

    await admin.query("SET GLOBAL sql_select_limit = 1");

    try {
      const destination = memory();
      const tap = datatap({ destination });

      await tap.run(orders.changes());
      await orders.exec("UPDATE orders SET status = 'paid'");

      const applied = await tap.run(orders.changes());

      expect(applied.resources).toMatchObject([{ deletedCount: 0 }]);
      expect(idsAndStatus(destination)).toStrictEqual([
        [1, "paid"],
        [2, "paid"],
        [3, "paid"],
      ]);
    } finally {
      await admin.query("SET GLOBAL sql_select_limit = DEFAULT");
    }
  });

  it.each(["latin1", "utf8mb3"])("an init_connect that sets %s changes no key", async (charset) => {
    const orders = await shop(admin, url, [
      "CREATE TABLE words (id VARCHAR(40) CHARACTER SET utf8mb4 PRIMARY KEY, n INT)",
      "INSERT INTO words VALUES ('漢字', 1), ('😀', 1)",
    ]);
    const reader = new URL(url);

    reader.username = freshName("r").slice(0, 32);
    reader.password = "pw";
    reader.pathname = `/${orders.database}`;

    await admin.query(`CREATE USER '${reader.username}'@'%' IDENTIFIED BY 'pw'`);
    await admin.query(`GRANT SELECT ON ${quoted(orders.database)}.* TO '${reader.username}'@'%'`);
    await admin.query(
      `GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO '${reader.username}'@'%'`,
    );
    await admin.query("SET GLOBAL init_connect = ?", [`SET NAMES ${charset}`]);

    try {
      const words = mysqlSource({ uri: reader.toString() }).changes("words", {
        primaryKey: "id",
      });
      const destination = memory();
      const tap = datatap({ destination });

      await tap.run(words);
      await orders.exec("UPDATE words SET n = 2");
      await tap.run(words);

      expect(
        destination
          .rows("words")
          .map((row) => [row["id"], row["n"]])
          .toSorted(([left], [right]) => (String(left) < String(right) ? -1 : 1)),
      ).toStrictEqual([
        ["漢字", 2],
        ["😀", 2],
      ]);
    } finally {
      await admin.query("SET GLOBAL init_connect = ''");
    }
  });

  it("XA transactions that change the table fail", async () => {
    const { orders, destination, run } = await copied();

    await orders.exec(
      `XA START '${orders.database}'`,
      "UPDATE orders SET status = 'paid' WHERE id = 1",
      `XA END '${orders.database}'`,
      `XA PREPARE '${orders.database}'`,
    );

    const prepared = await faultOf(run());

    await orders.exec(`XA COMMIT '${orders.database}'`);

    expect(prepared).toStrictEqual({
      kind: "data",
      message: expect.stringContaining("an XA transaction changed the table"),
      hint: expect.stringContaining("XA"),
    });
    expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
  });

  it("XA transactions of other tables are followed past, also when a run ends between prepare and commit", async () => {
    const { orders, destination, run } = await copied(["CREATE TABLE busy (id INT PRIMARY KEY)"]);
    const branch = (name: string, value: number) =>
      orders.exec(
        `XA START '${orders.database}', '${name}'`,
        `INSERT INTO busy VALUES (${value})`,
        `XA END '${orders.database}', '${name}'`,
        `XA PREPARE '${orders.database}', '${name}'`,
      );

    await branch("kept", 1);
    await branch("dropped", 2);
    await orders.exec("INSERT INTO orders VALUES (4, 'new', 4)");
    await run();
    await run();
    await orders.exec(
      `XA COMMIT '${orders.database}', 'kept'`,
      `XA ROLLBACK '${orders.database}', 'dropped'`,
      "INSERT INTO orders VALUES (5, 'new', 5)",
    );
    await run();
    await run();

    expect(idsAndStatus(destination)).toStrictEqual([...INITIAL, [4, "new"], [5, "new"]]);
  });

  it("XA transactions prepared before the copy fail when they commit", async () => {
    const orders = await shop(admin, url);
    const destination = memory();
    const tap = datatap({ destination });

    await orders.exec(
      `XA START '${orders.database}'`,
      "UPDATE orders SET status = 'paid' WHERE id = 1",
      `XA END '${orders.database}'`,
      `XA PREPARE '${orders.database}'`,
    );
    await tap.run(orders.changes());
    await orders.exec(`XA COMMIT '${orders.database}'`);

    expect((await runErrorOf(tap.run(orders.changes()))).message).toContain(
      "prepared before this copy",
    );
  });

  it("copies and follows with SELECT, REPLICATION SLAVE and REPLICATION CLIENT, and changes nothing", async () => {
    const orders = await shop(admin, url);
    const user = "follower";
    const asUser = new URL(url);

    asUser.username = user;
    asUser.password = "pw";
    asUser.pathname = `/${orders.database}`;

    await admin.query(`CREATE USER '${user}'@'%' IDENTIFIED BY 'pw'`);
    await admin.query(`GRANT SELECT ON ${quoted(orders.database)}.orders TO '${user}'@'%'`);
    await admin.query(`GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO '${user}'@'%'`);

    const state = async () => ({
      columns: await select(
        admin,
        "SELECT table_name AS t, column_name AS c, column_type AS type, column_key AS k FROM information_schema.columns WHERE table_schema = ? ORDER BY table_name, ordinal_position",
        [orders.database],
      ),
      rows: await select(admin, `SELECT * FROM ${quoted(orders.database)}.orders ORDER BY id`),
      variables: (await select(admin, "SHOW GLOBAL VARIABLES")).filter(
        (row) => !String(row["Variable_name"]).startsWith("gtid_"),
      ),
      executed: await orders.executed(),
    });
    const source = mysqlSource({ uri: asUser.toString(), database: orders.database });
    const changes = source.changes("orders", { primaryKey: "id" });
    const destination = memory();
    const tap = datatap({ destination });
    const beforeCopy = await state();

    await tap.run(changes);

    expect(await state()).toStrictEqual(beforeCopy);

    await orders.exec("UPDATE orders SET status = 'paid' WHERE id = 1");

    const beforeFollow = await state();

    await tap.run(changes);

    expect(await state()).toStrictEqual(beforeFollow);
    expect(idsAndStatus(destination)).toStrictEqual([
      [1, "paid"],
      [2, "new"],
      [3, "new"],
    ]);
  });

  it.each(["a copy", "a run"])(
    "one address, several servers: %s with any connection on one that lags fails or converges",
    async (what) => {
      const lagging = readbackPool(urlOf(ignoring));
      const orders = await shop(admin, url);
      let away: number | undefined;
      const visited = new Set<number>();
      let opened = 0;
      const address = await addressOf(async () => {
        const isAway = opened === away;

        visited.add(opened);
        opened += 1;

        return isAway ? urlOf(ignoring) : url;
      });
      const { database } = orders;
      const changes = mysqlSource({ uri: address.uriFor(url), database }).changes("orders", {
        primaryKey: "id",
      });
      const failed: Array<string> = [];

      try {
        await lagging.query(`CREATE DATABASE ${quoted(database)}`);
        await lagging.query(
          `CREATE TABLE ${quoted(database)}.orders (id BIGINT PRIMARY KEY, status VARCHAR(40), qty INT)`,
        );
        await lagging.query(`INSERT INTO ${quoted(database)}.orders VALUES (1, 'old', 1)`);

        for (let connection = 0; connection === 0 || visited.has(connection - 1); connection += 1) {
          const destination = memory();
          const tap = datatap({ destination });

          away = undefined;

          if (what === "a run") {
            await tap.run(changes);
            await orders.exec("UPDATE orders SET qty = qty + 1");
          }

          away = connection;
          opened = 0;
          visited.clear();
          await tap.run(changes).catch((error: unknown) => failed.push(String(error)));
          away = undefined;
          await tap.run(changes);

          expect(idsAndStatus(destination)).toStrictEqual(INITIAL);
        }
      } finally {
        address.close();
        await lagging.end();
      }

      expect(failed.at(-1)).toContain("lacks transactions which another connection");
      expect(failed.length).toBeGreaterThan(2);
    },
  );

  it("a server without a binary log is refused", async () => {
    const pool = readbackPool(urlOf(silent));

    try {
      const orders = await shop(pool, urlOf(silent));

      expect(await faultOf(datatap({ destination: memory() }).run(orders.changes()))).toStrictEqual(
        {
          kind: "data",
          message: expect.stringContaining("log_bin is OFF"),
          hint: expect.stringMatching(/restart MySQL.+fullRefresh: true/),
        },
      );
    } finally {
      await pool.end();
    }
  });

  it.each([
    ["binlog-ignore-db", () => ignoring],
    ["binlog-do-db", () => picking],
  ])("a server that filters its log with %s is refused", async (filter, server) => {
    const url = urlOf(server());
    const pool = readbackPool(url);

    try {
      const orders = await shop(pool, url);

      expect(await faultOf(datatap({ destination: memory() }).run(orders.changes()))).toStrictEqual(
        {
          kind: "data",
          message: expect.stringContaining(filter),
          hint: expect.stringMatching(/restart MySQL.+fullRefresh: true/),
        },
      );
    } finally {
      await pool.end();
    }
  });
});
