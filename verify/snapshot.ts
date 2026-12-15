import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { options } from "./options.ts";
import { quoted as mysqlQuoted, select as mysqlSelect, withConnection } from "./mysql/target.ts";
import { parseState } from "./report.ts";
import { keyedById, SNAPSHOT_TABLES } from "./rows/tables.ts";
import type { Snapshot, StoredState, TableStats } from "./report.ts";

type Cell = string | number | bigint | boolean | null;

const cursorOf = (table: string) => (keyedById(table) ? "id" : "updated_at");

const statsSql = (table: string, cursor: string) =>
  `SELECT count(*) AS rows, count(DISTINCT id) AS distinct_ids, max(${cursor}) AS max_cursor FROM ${table}`;

const loadIdsSql = (table: string) =>
  `SELECT _datatap_load_id AS load_id, count(*) AS load_rows FROM ${table} GROUP BY _datatap_load_id ORDER BY load_id`;

const idsSql = (table: string) => `SELECT id FROM ${table} ORDER BY id`;

const refundedSql = (table: string) =>
  `SELECT id FROM ${table} WHERE status = 'refunded' ORDER BY id`;

const misparentedSql = (
  table: string,
  hasParentColumn: boolean,
  notDistinct: string,
  divide = "/",
) =>
  hasParentColumn
    ? `SELECT count(*) AS n FROM ${table} WHERE _customers_id ${notDistinct} id ${divide} 100`
    : `SELECT count(*) AS n FROM ${table}`;

const sampleSql = (table: string) =>
  `SELECT id || ' ' || status || ' ' || updated_at AS line FROM ${table} ORDER BY id LIMIT 3`;

const lines = (rows: ReadonlyArray<Readonly<Record<string, Cell | Uint8Array>>>) =>
  rows.map((row) => String(row["line"]));

const toStats = (
  counted: Readonly<Record<string, Cell | Uint8Array>> | undefined,
  loadIds: ReadonlyArray<Readonly<Record<string, Cell | Uint8Array>>>,
  table: string,
): TableStats => {
  const maxCursor = counted?.["max_cursor"];

  return {
    rows: Number(counted?.["rows"]),
    distinctIds: Number(counted?.["distinct_ids"]),
    loadIds: loadIds.map((row) => {
      const loadId = row["load_id"];

      return typeof loadId === "string" ? loadId : null;
    }),
    loadRows: Object.fromEntries(
      loadIds.flatMap((row) => {
        const loadId = row["load_id"];

        return typeof loadId === "string" ? [[loadId, Number(row["load_rows"])]] : [];
      }),
    ),
    maxCursor:
      maxCursor === undefined || maxCursor === null
        ? null
        : keyedById(table)
          ? Number(maxCursor)
          : String(maxCursor),
  };
};

const STATE_SQL = "SELECT table_name, state FROM _datatap_state ORDER BY table_name";

const statesOf = (
  rows: ReadonlyArray<Readonly<Record<string, Cell | Uint8Array>>>,
): StoredState | "missing" =>
  rows.length === 0
    ? "missing"
    : Object.fromEntries(
        rows.map((row) => [String(row["table_name"]), parseState(String(row["state"]))]),
      );

const snapshotSqlite = (path: string): Snapshot => {
  if (!existsSync(path)) {
    return {
      tables: Object.fromEntries(SNAPSHOT_TABLES.map((table) => [table, "missing" as const])),
      refunded: [],
      orderIds: [],
      sample: [],
      misparented: 0,
      state: "missing",
      strays: [],
    };
  }

  const database = new DatabaseSync(path);
  const all = (sql: string, ...parameters: ReadonlyArray<string>) =>
    database.prepare(sql).all(...parameters);
  const present = new Set(
    all("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row["name"]),
  );
  const tables = Object.fromEntries(
    SNAPSHOT_TABLES.map((table) => [
      table,
      present.has(table)
        ? toStats(
            all(statsSql(`"${table}"`, cursorOf(table)))[0],
            all(loadIdsSql(`"${table}"`)),
            table,
          )
        : ("missing" as const),
    ]),
  );
  const snapshot: Snapshot = {
    tables,
    refunded: present.has("orders")
      ? all(refundedSql("orders")).map((row) => Number(row["id"]))
      : [],
    orderIds: present.has("orders") ? all(idsSql("orders")).map((row) => Number(row["id"])) : [],
    sample: present.has("orders") ? lines(all(sampleSql("orders"))) : [],
    misparented: present.has("notes")
      ? Number(
          all(
            misparentedSql(
              "notes",
              all("SELECT name FROM pragma_table_info('notes')").some(
                (row) => row["name"] === "_customers_id",
              ),
              "IS NOT",
            ),
          )[0]?.["n"],
        )
      : 0,
    state: present.has("_datatap_state") ? statesOf(all(STATE_SQL)) : "missing",
    strays: [],
  };

  database.close();

  return snapshot;
};

const snapshotPostgres = async (connectionString: string, schema: string): Promise<Snapshot> => {
  const { Pool } = await import("pg");
  const pool = new Pool({ connectionString });
  const all = async (sql: string, parameters: ReadonlyArray<string> = []) =>
    (await pool.query<Record<string, Cell>>(sql, [...parameters])).rows;
  const present = new Set(
    (
      await all("SELECT table_name FROM information_schema.tables WHERE table_schema = $1", [
        schema,
      ])
    ).map((row) => row["table_name"]),
  );
  const tables: Record<string, TableStats | "missing"> = {};

  for (const table of SNAPSHOT_TABLES) {
    const qualified = `"${schema}"."${table}"`;

    tables[table] = present.has(table)
      ? toStats(
          (
            await all(
              `SELECT rows::int, distinct_ids::int, max_cursor::text FROM (${statsSql(qualified, cursorOf(table))}) AS counted`,
            )
          )[0],
          await all(loadIdsSql(qualified)),
          table,
        )
      : "missing";
  }

  const orders = `"${schema}".orders`;
  const snapshot: Snapshot = {
    tables,
    refunded: present.has("orders")
      ? (await all(refundedSql(orders))).map((row) => Number(row["id"]))
      : [],
    orderIds: present.has("orders")
      ? (await all(idsSql(orders))).map((row) => Number(row["id"]))
      : [],
    sample: present.has("orders") ? lines(await all(sampleSql(orders))) : [],
    misparented: present.has("notes")
      ? Number(
          (
            await all(
              misparentedSql(
                `"${schema}".notes`,
                (
                  await all(
                    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'notes'",
                    [schema],
                  )
                ).some((row) => row["column_name"] === "_customers_id"),
                "IS DISTINCT FROM",
              ),
            )
          )[0]?.["n"],
        )
      : 0,
    state: present.has("_datatap_state")
      ? statesOf(
          await all(
            `SELECT table_name, state::text AS state FROM "${schema}"._datatap_state ORDER BY table_name`,
          ),
        )
      : "missing",
    strays: [],
  };

  await pool.end();

  return snapshot;
};

const toCell = (value: unknown): Cell =>
  value === null ||
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean"
    ? value
    : JSON.stringify(value);

const snapshotDuckdb = async (path: string): Promise<Snapshot> => {
  if (!existsSync(path)) {
    return {
      tables: Object.fromEntries(SNAPSHOT_TABLES.map((table) => [table, "missing" as const])),
      refunded: [],
      orderIds: [],
      sample: [],
      misparented: 0,
      state: "missing",
      strays: [],
    };
  }

  const { DuckDBInstance } = await import("@duckdb/node-api");
  const instance = await DuckDBInstance.create(path);
  const connection = await instance.connect();
  const all = async (sql: string) =>
    (await connection.runAndReadAll(sql))
      .getRowObjectsJson()
      .map((row) =>
        Object.fromEntries(Object.entries(row).map(([name, value]) => [name, toCell(value)])),
      );

  await connection.run("SET TimeZone = 'UTC'");

  const present = new Set(
    (await all("SELECT table_name FROM information_schema.tables WHERE table_schema = 'main'")).map(
      (row) => row["table_name"],
    ),
  );
  const tables: Record<string, TableStats | "missing"> = {};

  for (const table of SNAPSHOT_TABLES) {
    const quoted = `"${table}"`;

    tables[table] = present.has(table)
      ? toStats(
          (
            await all(
              `SELECT rows, distinct_ids, CAST(max_cursor AS VARCHAR) AS max_cursor FROM (${statsSql(quoted, cursorOf(table))}) AS counted`,
            )
          )[0],
          await all(loadIdsSql(quoted)),
          table,
        )
      : "missing";
  }

  const snapshot: Snapshot = {
    tables,
    refunded: present.has("orders")
      ? (await all(refundedSql('"orders"'))).map((row) => Number(row["id"]))
      : [],
    orderIds: present.has("orders")
      ? (await all(idsSql('"orders"'))).map((row) => Number(row["id"]))
      : [],
    sample: present.has("orders") ? lines(await all(sampleSql('"orders"'))) : [],
    misparented: present.has("notes")
      ? Number(
          (
            await all(
              misparentedSql(
                '"notes"',
                (
                  await all(
                    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'main' AND table_name = 'notes'",
                  )
                ).some((row) => row["column_name"] === "_customers_id"),
                "IS DISTINCT FROM",
                "//",
              ),
            )
          )[0]?.["n"],
        )
      : 0,
    state: present.has("_datatap_state")
      ? statesOf(
          await all(
            "SELECT table_name, CAST(state AS VARCHAR) AS state FROM _datatap_state ORDER BY table_name",
          ),
        )
      : "missing",
    strays: [],
  };

  connection.closeSync();
  instance.closeSync();

  return snapshot;
};

const snapshotMysql = (url: string, database: string): Promise<Snapshot> =>
  withConnection(url, async (connection) => {
    const all = (sql: string, ...parameters: ReadonlyArray<string>) =>
      mysqlSelect(connection, sql, parameters);
    const schema = mysqlQuoted(database);
    const present = new Set(
      (
        await all(
          "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ?",
          database,
        )
      ).map((row) => row["name"]),
    );
    const tables: Record<string, TableStats | "missing"> = {};

    for (const table of SNAPSHOT_TABLES) {
      const qualified = `${schema}.${mysqlQuoted(table)}`;
      const cursor = keyedById(table)
        ? "CAST(max(id) AS CHAR)"
        : "CONCAT(REPLACE(CAST(max(updated_at) AS CHAR), ' ', 'T'), 'Z')";

      tables[table] = present.has(table)
        ? toStats(
            (
              await all(
                `SELECT count(*) AS \`rows\`, count(DISTINCT id) AS distinct_ids, ${cursor} AS max_cursor FROM ${qualified}`,
              )
            )[0],
            await all(
              `SELECT _datatap_load_id AS load_id, count(*) AS load_rows FROM ${qualified} GROUP BY _datatap_load_id ORDER BY load_id`,
            ),
            table,
          )
        : "missing";
    }

    const orders = `${schema}.${mysqlQuoted("orders")}`;
    const notes = `${schema}.${mysqlQuoted("notes")}`;
    const notesParented =
      present.has("notes") &&
      (
        await all(
          "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = ? AND table_name = 'notes'",
          database,
        )
      ).some((row) => row["name"] === "_customers_id");

    return {
      tables,
      refunded: present.has("orders")
        ? (await all(`SELECT id FROM ${orders} WHERE status = 'refunded' ORDER BY id`)).map((row) =>
            Number(row["id"]),
          )
        : [],
      orderIds: present.has("orders")
        ? (await all(idsSql(orders))).map((row) => Number(row["id"]))
        : [],
      sample: present.has("orders")
        ? lines(
            await all(
              `SELECT CONCAT(id, ' ', status, ' ', updated_at) AS line FROM ${orders} ORDER BY id LIMIT 3`,
            ),
          )
        : [],
      misparented: present.has("notes")
        ? Number(
            (
              await all(
                notesParented
                  ? `SELECT count(*) AS n FROM ${notes} WHERE NOT (_customers_id <=> id DIV 100)`
                  : `SELECT count(*) AS n FROM ${notes}`,
              )
            )[0]?.["n"],
          )
        : 0,
      state: present.has("_datatap_state")
        ? statesOf(
            await all(
              `SELECT table_name AS table_name, CAST(state AS CHAR) AS state FROM ${schema}.${mysqlQuoted("_datatap_state")} ORDER BY table_name`,
            ),
          )
        : "missing",
      strays: [],
    };
  });

export const snapshotOf = async () => {
  if (options.filesystem !== undefined || options.s3 !== undefined) {
    const { filesystemTarget, snapshotFilesystem } = await import("./filesystem.ts");
    const target = filesystemTarget(options);

    if (target !== undefined) {
      return { destination: "filesystem" as const, snapshot: await snapshotFilesystem(target) };
    }
  }

  if (options.sqlite !== undefined) {
    return { destination: "sqlite" as const, snapshot: snapshotSqlite(options.sqlite) };
  }

  if (options.postgres !== undefined) {
    return {
      destination: "postgres" as const,
      snapshot: await snapshotPostgres(options.postgres, options.schema),
    };
  }

  if (options.mysql !== undefined) {
    return {
      destination: "mysql" as const,
      snapshot: await snapshotMysql(options.mysql, options.database),
    };
  }

  if (options.duckdb !== undefined) {
    return { destination: "duckdb" as const, snapshot: await snapshotDuckdb(options.duckdb) };
  }

  if (options.clickhouse !== undefined) {
    const [{ clickhouseTarget }, { snapshotClickhouse }] = await Promise.all([
      import("./clickhouse/target.ts"),
      import("./clickhouse/snapshot.ts"),
    ]);
    const target = clickhouseTarget(options);

    if (target !== undefined) {
      return { destination: "clickhouse" as const, snapshot: await snapshotClickhouse(target) };
    }
  }

  if (options.redis !== undefined) {
    const [{ redisTarget }, { snapshotRedis }] = await Promise.all([
      import("./redis/target.ts"),
      import("./redis/snapshot.ts"),
    ]);
    const target = redisTarget(options);

    if (target !== undefined) {
      return { destination: "redis" as const, snapshot: await snapshotRedis(target) };
    }
  }

  console.error(
    "Pass --sqlite <file>, --postgres <url>, --mysql <url>, --duckdb <file>, --clickhouse <url>, --redis <url>, --filesystem <dir> or --s3 <endpoint> --bucket <name>",
  );
  return process.exit(2);
};
