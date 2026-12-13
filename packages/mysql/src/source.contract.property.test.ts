import { describeSourceContract } from "@datatap/testing";
import type { SourceColumn, SourceColumnType, SourceRecord } from "@datatap/testing";
import { createConnection } from "mysql2/promise";
import type { Connection } from "mysql2/promise";
import { inject } from "vite-plus/test";

import { quoted } from "./readback.test-utils.ts";
import { mysqlSource } from "./source.ts";

const mysqlUrl = inject("mysqlUrl");

const TYPES: Readonly<Record<SourceColumnType, string>> = {
  int64: "BIGINT",
  double: "DOUBLE",
  text: "LONGTEXT CHARACTER SET utf8mb4",
  timestamp: "TIMESTAMP(6) NULL",
  bool: "BOOLEAN",
};

const KEY_TYPES: Readonly<Record<SourceColumnType, string>> = {
  ...TYPES,
  text: "VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin",
};

const datetimeOf = (value: string) => value.replace("T", " ").replace("Z", "");

const insert = async (
  connection: Connection,
  database: string,
  suffix: string,
  table: string,
  types: ReadonlyMap<string, SourceColumnType>,
  rows: ReadonlyArray<SourceRecord>,
) => {
  for (const row of rows) {
    const columns = Object.keys(row);

    await connection.query(
      `INSERT INTO ${quoted(database)}.${quoted(table)} (${columns.map(quoted).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})${suffix}`,
      Object.entries(row).map(([name, value]) =>
        typeof value === "bigint"
          ? value.toString()
          : types.get(name) === "timestamp" && typeof value === "string"
            ? datetimeOf(value)
            : value,
      ),
    );
  }
};

describeSourceContract({
  name: "mysql",
  types: ["int64", "double", "text", "timestamp", "bool"],
  runs: { full: 15, incremental: 15, resume: 15, keys: 20, types: 15, discovery: 6 },
  create: async () => {
    const database = `source_${crypto.randomUUID().replaceAll("-", "")}`;
    const connection = await createConnection({ uri: mysqlUrl });
    const columnTypes = new Map<string, Map<string, SourceColumnType>>();
    const primaryKeys = new Map<string, ReadonlyArray<string>>();

    await connection.query("SET time_zone = '+00:00'");
    await connection.query(`CREATE DATABASE ${quoted(database)}`);

    return {
      source: mysqlSource({ uri: mysqlUrl, database }),
      createTable: async (
        table: string,
        columns: ReadonlyArray<SourceColumn>,
        primaryKey: ReadonlyArray<string>,
      ) => {
        columnTypes.set(table, new Map(columns.map(({ name, type }) => [name, type])));
        primaryKeys.set(table, primaryKey);
        await connection.query(
          `CREATE TABLE ${quoted(database)}.${quoted(table)} (${columns.map(({ name, type, notNull }) => `${quoted(name)} ${(primaryKey.includes(name) ? KEY_TYPES : TYPES)[type]}${notNull === true ? " NOT NULL" : ""}`).join(", ")}${primaryKey.length === 0 ? "" : `, PRIMARY KEY (${primaryKey.map(quoted).join(", ")})`})`,
        );
      },
      insertRows: async (table: string, rows: ReadonlyArray<SourceRecord>) => {
        await insert(connection, database, "", table, columnTypes.get(table) ?? new Map(), rows);
      },
      replaceRows: async (table: string, rows: ReadonlyArray<SourceRecord>) => {
        const primary = primaryKeys.get(table) ?? [];
        const updates = Object.keys(rows[0] ?? {}).filter((column) => !primary.includes(column));
        const assigned = (updates.length === 0 ? primary : updates).map(
          (column) => `${quoted(column)} = new.${quoted(column)}`,
        );

        await insert(
          connection,
          database,
          ` AS new ON DUPLICATE KEY UPDATE ${assigned.join(", ")}`,
          table,
          columnTypes.get(table) ?? new Map(),
          rows,
        );
      },
      close: async () => {
        await connection.query(`DROP DATABASE ${quoted(database)}`);
        await connection.end();
      },
    };
  },
});
