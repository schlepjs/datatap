import { describeSourceContract } from "@datatap/testing";
import type { SourceColumn, SourceColumnType, SourceRecord } from "@datatap/testing";
import { DuckDBInstance } from "@duckdb/node-api";

import { duckdbSource } from "./source.ts";

const TYPES: Readonly<Record<SourceColumnType, string>> = {
  int64: "BIGINT",
  double: "DOUBLE",
  text: "VARCHAR",
  timestamp: "TIMESTAMPTZ",
  bool: "BOOLEAN",
};

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

describeSourceContract({
  name: "duckdb",
  types: ["int64", "double", "text", "timestamp", "bool"],
  runs: { full: 15, incremental: 15, resume: 15, keys: 20, types: 15 },
  create: async () => {
    const instance = await DuckDBInstance.create(":memory:", { threads: "1" });
    const connection = await instance.connect();
    const keyless = new Set<string>();

    const insert = async (verb: string, table: string, rows: ReadonlyArray<SourceRecord>) => {
      for (const row of rows) {
        const columns = Object.keys(row);

        await connection.run(
          `${verb} INTO ${quote(table)} (${columns.map(quote).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          Object.values(row),
        );
      }
    };

    return {
      source: duckdbSource({ instance }),
      createTable: async (
        table: string,
        columns: ReadonlyArray<SourceColumn>,
        primaryKey: ReadonlyArray<string>,
      ) => {
        if (primaryKey.length === 0) {
          keyless.add(table);
        }

        await connection.run(
          `CREATE TABLE ${quote(table)} (${columns.map(({ name, type, notNull }) => `${quote(name)} ${TYPES[type]}${notNull === true ? " NOT NULL" : ""}`).join(", ")}${primaryKey.length === 0 ? "" : `, PRIMARY KEY (${primaryKey.map(quote).join(", ")})`})`,
        );
      },
      insertRows: (table: string, rows: ReadonlyArray<SourceRecord>) =>
        insert("INSERT", table, rows),
      replaceRows: (table: string, rows: ReadonlyArray<SourceRecord>) =>
        insert(keyless.has(table) ? "INSERT" : "INSERT OR REPLACE", table, rows),
      close: async () => {
        connection.closeSync();
        instance.closeSync();
      },
    };
  },
});
