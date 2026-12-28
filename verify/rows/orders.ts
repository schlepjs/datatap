import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { types } from "node:util";

import { options } from "../options.ts";
import { isObject, isString, read } from "../read.ts";
import { select, withConnection } from "../mysql/target.ts";
import type { DatabaseTarget, SourceTarget } from "../sql-source/database.ts";

const INSTANT = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.(\d+))?(?:Z|\+00(?::00)?)?$/;

const instant = (value: unknown) => {
  const text = types.isDate(value) ? value.toISOString() : String(value);
  const [, day, time, fraction = ""] = INSTANT.exec(text) ?? [];

  return day === undefined ? text : `${day}T${time}.${fraction.padEnd(6, "0")}`;
};

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }

  return isObject(value)
    ? `{${Object.entries(value)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([name, item]: [string, unknown]) => `${JSON.stringify(name)}:${canonical(item)}`)
        .join(",")}}`
    : JSON.stringify(value);
};

const json = (value: unknown) => {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;

  return canonical(parsed);
};

type Cell = string | number | bigint | boolean | object | null;

const isPresent = (value: unknown): value is Cell => value !== undefined;

const lineOf = (row: unknown) => {
  const field = (name: string) => read(isPresent, row, name);

  return JSON.stringify([
    Number(field("id")),
    Number(field("customer_id")),
    field("status"),
    Number(field("total_cents")),
    json(field("items")),
    instant(field("updated_at")),
  ]);
};

const lines = (rows: ReadonlyArray<unknown>) => rows.map(lineOf).toSorted();

const COLUMNS = "id, customer_id, status, total_cents";

const MYSQL_ROWS = `SELECT ${COLUMNS}, CAST(items AS CHAR) AS items, CAST(updated_at AS CHAR) AS updated_at FROM`;

const mysqlRows = (url: string, table: string) =>
  withConnection(url, async (connection) => {
    await connection.query("SET time_zone = '+00:00'");

    return lines(await select(connection, `${MYSQL_ROWS} ${table}`));
  });

const sqliteRows = (path: string) => {
  const database = new DatabaseSync(path);

  try {
    return lines(database.prepare("SELECT * FROM orders").all());
  } finally {
    database.close();
  }
};

const postgresRows = async (url: string, schema: string) => {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: url });

  await client.connect();

  try {
    await client.query("SET TimeZone = 'UTC'");

    return lines(
      (
        await client.query(
          `SELECT ${COLUMNS}, items::text AS items, updated_at::text AS updated_at FROM "${schema}".orders`,
        )
      ).rows,
    );
  } finally {
    await client.end();
  }
};

const duckdbRows = async (path: string) => {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const instance = await DuckDBInstance.create(path);
  const connection = await instance.connect();

  try {
    await connection.run("SET TimeZone = 'UTC'");

    return lines(
      (
        await connection.runAndReadAll(
          `SELECT ${COLUMNS}, CAST(items AS VARCHAR) AS items, CAST(updated_at AS VARCHAR) AS updated_at FROM orders`,
        )
      ).getRowObjectsJson(),
    );
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
};

const sourceOrders = async (target: DatabaseTarget) => {
  if (target.kind === "mysql") {
    return mysqlRows(target.url, `\`${target.database}\`.orders`);
  }

  if (target.kind === "duckdb") {
    return duckdbRows(target.path);
  }

  throw new TypeError("A changes journey reads a MySQL or DuckLake source");
};

const storedOrders = async (): Promise<ReadonlyArray<string>> => {
  if (options.sqlite !== undefined) {
    return sqliteRows(options.sqlite);
  }

  if (options.postgres !== undefined) {
    return postgresRows(options.postgres, options.schema);
  }

  if (options.mysql !== undefined) {
    return mysqlRows(options.mysql, `\`${options.database}\`.orders`);
  }

  if (options.duckdb !== undefined) {
    return duckdbRows(options.duckdb);
  }

  if (options.clickhouse !== undefined) {
    const [{ createClient }, { select: query }, { databaseUrl }] = await Promise.all([
      import("@clickhouse/client"),
      import("../clickhouse/query.ts"),
      import("../clickhouse/target.ts"),
    ]);
    const client = createClient({
      url: databaseUrl({ url: options.clickhouse, database: options.database }),
    });

    try {
      return lines(
        await query(
          client,
          `SELECT toString(id) AS id, toString(customer_id) AS customer_id, status, toString(total_cents) AS total_cents, items, toString(updated_at) AS updated_at FROM orders FINAL`,
        ),
      );
    } finally {
      await client.close();
    }
  }

  if (options.redis !== undefined) {
    const { openClient } = await import("../redis/target.ts");
    const client = await openClient(options.redis).connect();

    try {
      const keys = await client.zRange(`${options["key-prefix"]}:_datatap:keys:orders`, 0, -1);
      const values = keys.length === 0 ? [] : await client.mGet(keys);

      return values.map((value) => lineOf(JSON.parse(value ?? "null"))).toSorted();
    } finally {
      await client.close();
    }
  }

  const { committedRows, filesystemTarget } = await import("../filesystem.ts");
  const target = filesystemTarget(options);

  if (target === undefined) {
    throw new TypeError("Pass a destination");
  }

  return lines(await committedRows(target, "orders"));
};

export const ordersEvidence = async (
  step: string,
  evidence: string,
  source: SourceTarget | undefined,
) => {
  const rowsFile = (name: string) => join(evidence, `${name.replace("/", "-")}.rows.json`);
  const previousOrders = (previous: string) => {
    const path = rowsFile(previous);
    const rows: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;

    return (read(Array.isArray, rows, "stored") ?? []).filter(isString);
  };

  if (!step.startsWith("sql-source-changes-") || source === undefined || source.kind === "files") {
    return { orders: undefined, previousOrders };
  }

  const orders = { source: await sourceOrders(source), stored: await storedOrders() };

  writeFileSync(rowsFile(step), JSON.stringify(orders, null, 1));

  return { orders, previousOrders };
};
