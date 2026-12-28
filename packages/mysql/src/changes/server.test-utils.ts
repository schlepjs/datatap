import { RunError } from "@datatap/core";
import type { Resource, Row, memory } from "@datatap/core";
import { SqlReadError } from "@datatap/sql";
import { Predicate } from "effect";
import type { Pool, PoolConnection } from "mysql2/promise";
import { createServer, connect } from "node:net";
import { expect } from "vite-plus/test";

import { freshName, quoted, select } from "../readback.test-utils.ts";
import { mysqlSource } from "../source.ts";
import type { MysqlChangesOptions } from "./resource.ts";

export const session = async <A>(pool: Pool, work: (connection: PoolConnection) => Promise<A>) => {
  const connection = await pool.getConnection();

  try {
    return await work(connection);
  } finally {
    connection.destroy();
  }
};

export const shop = async (admin: Pool, uri: string, setup: ReadonlyArray<string> = []) => {
  const database = freshName("cdc");
  const exec = (...statements: ReadonlyArray<string>) =>
    session(admin, async (connection) => {
      await connection.query(`USE ${quoted(database)}`);

      for (const statement of statements) {
        await connection.query(statement);
      }
    });

  await admin.query(`CREATE DATABASE ${quoted(database)}`);
  await exec(
    "CREATE TABLE orders (id BIGINT PRIMARY KEY, status VARCHAR(40) NOT NULL, qty INT)",
    "INSERT INTO orders VALUES (1, 'new', 1), (2, 'new', 2), (3, 'new', 3)",
    ...setup,
  );

  const source = mysqlSource({ uri, database });

  return {
    database,
    source,
    exec,
    changes: (options: Partial<MysqlChangesOptions> = {}, table = "orders") =>
      source.changes(table, { primaryKey: "id", ...options }),
    executed: async () =>
      String((await select(admin, "SELECT @@global.gtid_executed AS g"))[0]?.["g"]),
  };
};

export const addressOf = async (route: (connection: number) => Promise<string>) => {
  let opened = 0;
  const server = createServer({ pauseOnConnect: true }, (client) => {
    const connection = opened;

    opened += 1;
    client.on("error", () => client.destroy());
    void route(connection).then((uri) => {
      const target = new URL(uri);
      const upstream = connect(Number(target.port), target.hostname);

      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
      upstream.pipe(client);
      client.pipe(upstream);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  const port = Predicate.isObject(address) ? String(address["port"]) : "";

  return {
    uriFor: (uri: string) =>
      Object.assign(new URL(uri), { hostname: "127.0.0.1", port }).toString(),
    close: () => server.close(),
  };
};

export const idsAndStatus = (destination: ReturnType<typeof memory>) =>
  destination
    .rows("orders")
    .map((row) => [row["id"], row["status"]])
    .toSorted(([left], [right]) => Number(left) - Number(right));

export const INITIAL = [
  [1, "new"],
  [2, "new"],
  [3, "new"],
];

export const withoutRunColumns = (rows: ReadonlyArray<Row>) =>
  rows
    .map(({ _lsn, _datatap_load_id, ...row }) => row)
    .toSorted((left, right) => String(left["id"]).localeCompare(String(right["id"])));

export const runErrorOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error_: unknown) => error_,
  );

  if (!(error instanceof RunError)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return error;
};

export const faultOf = async (run: Promise<unknown>) => {
  const { kind, message, hint } = await runErrorOf(run);

  return { kind, message, hint };
};

export const loadError = async (resource: Resource, lastValue?: string, resumeFrom?: string) => {
  try {
    for await (const page of resource.load({
      lastValue,
      resumeFrom,
      signal: new AbortController().signal,
      setEstimatedTotal: () => {},
    })) {
      expect(page).toBeDefined();
    }
  } catch (error) {
    if (error instanceof SqlReadError) {
      return error;
    }

    throw error;
  }

  throw new Error("Expected the load to fail");
};

export const crashingAfter = (resource: Resource, pages: number): Resource => ({
  ...resource,
  async *load(context) {
    let yielded = 0;

    for await (const page of resource.load(context)) {
      if (yielded === pages) {
        throw new Error("The source crashed.");
      }

      yielded += 1;

      yield page;
    }
  },
});
