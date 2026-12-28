import { DatabaseSync } from "node:sqlite";

import { options } from "../options.ts";
import { select } from "../mysql/target.ts";
import { customers, order } from "../shop.fixture.ts";
import { fileRowCounts, seedFiles } from "./files.ts";

export type SourceTarget = DatabaseTarget | { readonly kind: "files"; readonly directory: string };

export type DatabaseTarget =
  | { readonly kind: "sqlite"; readonly path: string }
  | { readonly kind: "postgres"; readonly url: string; readonly schema: string }
  | { readonly kind: "mysql"; readonly url: string; readonly database: string }
  | { readonly kind: "duckdb"; readonly path: string };

type Value = string | number | null;

interface Database {
  readonly run: (sql: string, parameters?: ReadonlyArray<Value>) => Promise<void>;
  readonly firstColumn: (sql: string) => Promise<ReadonlyArray<string>>;
  readonly close: () => Promise<void>;
}

const GROWN_START = Date.parse("2026-09-01T00:00:00Z");

const MINUTE = 60_000;

export const sourceTarget = (): SourceTarget | undefined => {
  const given = [
    options["source-sqlite"],
    options["source-postgres"],
    options["source-mysql"],
    options["source-duckdb"],
    options["source-files"],
  ].filter((value) => value !== undefined);

  if (given.length > 1) {
    console.error(
      "Pass at most one of --source-sqlite, --source-postgres, --source-mysql, --source-duckdb and --source-files",
    );
    process.exit(2);
  }

  if (options["source-sqlite"] !== undefined) {
    return { kind: "sqlite", path: options["source-sqlite"] };
  }

  if (options["source-postgres"] !== undefined) {
    return {
      kind: "postgres",
      url: options["source-postgres"],
      schema: options["source-schema"] ?? "public",
    };
  }

  if (options["source-mysql"] !== undefined) {
    return {
      kind: "mysql",
      url: options["source-mysql"],
      database: options["source-schema"] ?? "verify",
    };
  }

  if (options["source-files"] !== undefined) {
    return { kind: "files", directory: options["source-files"] };
  }

  return options["source-duckdb"] === undefined
    ? undefined
    : { kind: "duckdb", path: options["source-duckdb"] };
};

const openSqlite = (path: string): Database => {
  const database = new DatabaseSync(path);

  return {
    run: (sql, parameters = []) => {
      database.prepare(sql).run(...parameters);
      return Promise.resolve();
    },
    firstColumn: (sql) =>
      Promise.resolve(
        database
          .prepare(sql)
          .all()
          .map((row) => String(Object.values(row)[0])),
      ),
    close: () => {
      database.close();
      return Promise.resolve();
    },
  };
};

const openPostgres = async (url: string): Promise<Database> => {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: url });

  await client.connect();

  return {
    run: async (sql, parameters = []) => {
      await client.query(sql, [...parameters]);
    },
    firstColumn: async (sql) =>
      (await client.query<Array<unknown>>({ text: sql, rowMode: "array" })).rows.map((row) =>
        String(row[0]),
      ),
    close: () => client.end(),
  };
};

const openMysql = async (url: string): Promise<Database> => {
  const { createConnection } = await import("mysql2/promise");
  const connection = await createConnection({ uri: url });

  await connection.query("SET time_zone = '+00:00', autocommit = 0");

  return {
    run: async (sql, parameters = []) => {
      await connection.query(sql, [...parameters]);
    },
    firstColumn: async (sql) =>
      (await select(connection, sql)).map((row) => String(Object.values(row)[0])),
    close: () => connection.end(),
  };
};

const isLake = (target: SourceTarget | undefined) =>
  target?.kind === "duckdb" && target.path.startsWith("ducklake:");

const createOrders = (database: Pick<Database, "run">, target: DatabaseTarget) => {
  const sqlite = target.kind === "sqlite";
  const key = isLake(target) ? "" : " PRIMARY KEY";

  return database.run(
    `CREATE TABLE ${qualify(target, "orders")} (id integer${key}, customer_id integer NOT NULL, status text NOT NULL, total_cents integer NOT NULL, items ${sqlite ? "text" : "json"} NOT NULL, updated_at ${sqlite ? "text" : target.kind === "mysql" ? "timestamp(6)" : "timestamptz"} NOT NULL)`,
  );
};

const flush = async (database: Pick<Database, "run">, target: SourceTarget) => {
  if (isLake(target)) {
    await database.run("CALL ducklake_flush_inlined_data(current_database())");
  }
};

const openDuckdb = async (path: string): Promise<Database> => {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const instance = await DuckDBInstance.create(path);
  const connection = await instance.connect();

  await connection.run("SET TimeZone = 'UTC'");

  return {
    run: async (sql, parameters = []) => {
      await connection.run(sql, [...parameters]);
    },
    firstColumn: async (sql) =>
      (await connection.runAndReadAll(sql)).getRows().map((row) => String(row[0])),
    close: () => {
      connection.closeSync();
      instance.closeSync();
      return Promise.resolve();
    },
  };
};

const open = (target: DatabaseTarget) =>
  target.kind === "sqlite"
    ? Promise.resolve(openSqlite(target.path))
    : target.kind === "postgres"
      ? openPostgres(target.url)
      : target.kind === "mysql"
        ? openMysql(target.url)
        : openDuckdb(target.path);

const quoted = (target: DatabaseTarget, name: string) =>
  target.kind === "mysql" ? `\`${name}\`` : `"${name}"`;

const qualify = (target: DatabaseTarget, table: string) =>
  target.kind === "postgres"
    ? `${quoted(target, target.schema)}.${quoted(target, table)}`
    : target.kind === "mysql"
      ? `${quoted(target, target.database)}.${quoted(target, table)}`
      : quoted(target, table);

const placeholder = (target: DatabaseTarget, index: number) =>
  target.kind === "postgres" ? `$${index}` : "?";

const timestamp = (target: DatabaseTarget, index: number) =>
  target.kind === "sqlite"
    ? placeholder(target, index)
    : target.kind === "mysql"
      ? `STR_TO_DATE(${placeholder(target, index)}, '%Y-%m-%dT%H:%i:%s.%fZ')`
      : `${placeholder(target, index)}::timestamptz`;

const jsonText = (target: DatabaseTarget, index: number) =>
  target.kind === "postgres" || target.kind === "duckdb"
    ? `${placeholder(target, index)}::json`
    : placeholder(target, index);

const create = async (
  database: Database,
  target: DatabaseTarget,
  total: number,
  publish: boolean,
) => {
  const key = isLake(target) ? "" : " PRIMARY KEY";
  const insertCustomer = `INSERT INTO ${qualify(target, "customers")} VALUES (${[1, 2, 3, 4].map((index) => placeholder(target, index)).join(", ")})`;

  if (target.kind === "postgres") {
    await database.run(`CREATE SCHEMA IF NOT EXISTS ${quoted(target, target.schema)}`);
  }

  if (target.kind === "mysql") {
    await database.run(`CREATE DATABASE IF NOT EXISTS ${quoted(target, target.database)}`);
  }

  await database.run(
    `CREATE TABLE ${qualify(target, "customers")} (id integer${key}, name text NOT NULL, address_city text NOT NULL, address_zip text NOT NULL)`,
  );
  await createOrders(database, target);

  for (const customer of customers) {
    await database.run(insertCustomer, [
      customer.id,
      customer.name,
      customer.address.city,
      customer.address.zip,
    ]);
  }

  for (let id = 1; id <= total; id += 1) {
    await insertOrder(database, target, order(id, 0, 0));
  }

  if (publish && target.kind === "postgres") {
    await database.run(
      `CREATE PUBLICATION ${quoted(target, target.schema)} FOR TABLE ${qualify(target, "orders")}`,
    );
  }
};

const insertOrder = (database: Database, target: DatabaseTarget, row: ReturnType<typeof order>) =>
  database.run(
    `INSERT INTO ${qualify(target, "orders")} VALUES (${placeholder(target, 1)}, ${placeholder(target, 2)}, ${placeholder(target, 3)}, ${placeholder(target, 4)}, ${jsonText(target, 5)}, ${timestamp(target, 6)})`,
    [
      row.id,
      row.customer_id,
      row.status,
      row.total_cents,
      JSON.stringify(row.items),
      row.updated_at,
    ],
  );

const touch = async (database: Database, target: DatabaseTarget, count: number) => {
  for (let id = 1; id <= count; id += 1) {
    const row = order(id, count, 0);

    await database.run(
      `UPDATE ${qualify(target, "orders")} SET status = ${placeholder(target, 1)}, updated_at = ${timestamp(target, 2)} WHERE id = ${placeholder(target, 3)}`,
      [row.status, row.updated_at, id],
    );
  }
};

const churn = async (database: Database, target: DatabaseTarget) => {
  await database.run(
    `UPDATE ${qualify(target, "orders")} SET status = 'refunded' WHERE id = ${placeholder(target, 1)}`,
    [1],
  );
  await database.run(
    `DELETE FROM ${qualify(target, "orders")} WHERE id = ${placeholder(target, 1)}`,
    [2],
  );
  await grow(database, target, 1);
};

const grow = async (database: Database, target: DatabaseTarget, count: number) => {
  const [newest] = await database.firstColumn(`SELECT max(id) FROM ${qualify(target, "orders")}`);
  const first = Number(newest) + 1;

  for (let index = 0; index < count; index += 1) {
    await insertOrder(database, target, {
      ...order(first + index, 0, 0),
      updated_at: new Date(GROWN_START + (index + 1) * MINUTE).toISOString(),
    });
  }
};

export const seedSource = async (
  target: SourceTarget,
  total: number,
  touched: number,
  grown: number,
  changes: { readonly publish: boolean; readonly churn: boolean },
) => {
  if (target.kind === "files") {
    return seedFiles(target.directory, total, touched, grown);
  }

  const database = await open(target);

  try {
    await database.run("BEGIN");

    if (changes.churn) {
      await churn(database, target);
    } else if (touched === 0 && grown === 0) {
      await create(database, target, total, changes.publish);
    } else {
      await touch(database, target, touched);
      await grow(database, target, grown);
    }

    await database.run("COMMIT");

    await flush(database, target);
  } finally {
    await database.close();
  }
};

export const connect = async (target: DatabaseTarget) => {
  const database = await open(target);

  return {
    ...database,
    table: (name: string) => qualify(target, name),
    marker: (index: number) => placeholder(target, index),
    timestamp: (index: number) => timestamp(target, index),
    json: (index: number) => jsonText(target, index),
    createOrders: () => createOrders(database, target),
    flush: () => flush(database, target),
    insert: (row: ReturnType<typeof order>) => insertOrder(database, target, row),
  };
};

const tableNamesSql = (target: DatabaseTarget) =>
  target.kind === "sqlite"
    ? "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    : `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = '${target.kind === "postgres" ? target.schema.replaceAll("'", "''") : target.kind === "mysql" ? target.database.replaceAll("'", "''") : "main"}'${target.kind === "duckdb" ? " AND table_catalog = current_database()" : ""} ORDER BY table_name`;

export const sourceRowCounts = async (target: SourceTarget) => {
  if (target.kind === "files") {
    return fileRowCounts(target.directory);
  }

  const database = await open(target);

  try {
    const counts: Record<string, number> = {};

    for (const name of await database.firstColumn(tableNamesSql(target))) {
      const [counted] = await database.firstColumn(`SELECT count(*) FROM ${qualify(target, name)}`);

      counts[name] = Number(counted);
    }

    return counts;
  } finally {
    await database.close();
  }
};
