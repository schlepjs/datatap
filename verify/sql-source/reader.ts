import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { isString, read } from "../read.ts";
import { select, withConnection } from "../mysql/target.ts";
import type { SourceTarget } from "./database.ts";

const VOLATILE = new Set(["gtid_executed", "gtid_owned", "gtid_purged"]);

const mysqlOf = (target: SourceTarget | undefined) => {
  if (target?.kind !== "mysql") {
    throw new TypeError("Pass --source-mysql <url> --source-schema <name>");
  }

  return target;
};

export const createReader = async (target: SourceTarget, reader: string) => {
  const { url, database } = mysqlOf(target);

  await withConnection(url, async (connection) => {
    const user = connection.escape(reader);

    await connection.query(`CREATE USER ${user}@'%' IDENTIFIED BY 'verify'`);
    await connection.query(`GRANT SELECT ON \`${database}\`.* TO ${user}@'%'`);
    await connection.query(`GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO ${user}@'%'`);
  });
};

const grants = async (target: SourceTarget | undefined, reader: string | undefined) => {
  const { url } = mysqlOf(target);

  return withConnection(url, async (connection) =>
    (await select(connection, `SHOW GRANTS FOR ${connection.escape(reader)}@'%'`))
      .map((row) => String(Object.values(row)[0]).replace(/ TO .*$/, ""))
      .toSorted(),
  );
};

const lakeFingerprint = async (path: string) => {
  const directory = dirname(path.slice("ducklake:".length));
  const files = readdirSync(directory, { recursive: true, encoding: "utf8" })
    .toSorted()
    .filter((name) => statSync(join(directory, name)).isFile())
    .map((name) => ({
      name,
      checksum: createHash("sha256")
        .update(readFileSync(join(directory, name)))
        .digest("hex"),
    }));
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const instance = await DuckDBInstance.create(path, { access_mode: "READ_ONLY" });
  const connection = await instance.connect();
  const rows = async (sql: string) => (await connection.runAndReadAll(sql)).getRowObjectsJson();

  try {
    const [current] = await rows("SELECT current_database() AS name");
    const metadata = `"__ducklake_metadata_${read(isString, current, "name")}"`;
    const names = await rows(
      "SELECT table_name AS name, sql FROM duckdb_tables() WHERE database_name = current_database() ORDER BY name",
    );
    const tables = [];

    for (const { name, sql } of names) {
      tables.push({
        create: sql,
        rows: await rows(`SELECT * FROM "${read(isString, name)}" ORDER BY ALL`),
      });
    }

    return JSON.stringify(
      {
        files,
        tables,
        settings: await rows(`SELECT * FROM ${metadata}.ducklake_metadata ORDER BY ALL`),
        snapshots: await rows(`SELECT * FROM ${metadata}.ducklake_snapshot ORDER BY ALL`),
      },
      null,
      1,
    );
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
};

const fingerprint = async (target: SourceTarget | undefined) => {
  if (target?.kind === "duckdb") {
    return lakeFingerprint(target.path);
  }

  const { url, database } = mysqlOf(target);

  return withConnection(url, async (connection) => {
    const variables = (await select(connection, "SHOW GLOBAL VARIABLES")).filter(
      (row) => !VOLATILE.has(String(row["Variable_name"])),
    );
    const names = await select(
      connection,
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name",
      [database],
    );
    const tables = [];

    for (const { name } of names) {
      const table = `\`${database}\`.\`${String(name)}\``;

      tables.push({
        create: (await select(connection, `SHOW CREATE TABLE ${table}`))[0],
        checksum: (await select(connection, `CHECKSUM TABLE ${table}`))[0],
      });
    }

    return JSON.stringify({ variables, tables }, null, 1);
  });
};

export const sourceCommand = async (
  command: "source-fingerprint" | "source-grants",
  target: SourceTarget | undefined,
  reader: string | undefined,
) => {
  console.log(
    command === "source-grants"
      ? JSON.stringify(await grants(target, reader))
      : await fingerprint(target),
  );
};
