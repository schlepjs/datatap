import { describeSourceContract } from "@datatap/testing";
import type { SourceColumn, SourceColumnType, SourceRecord } from "@datatap/testing";
import { DatabaseSync } from "node:sqlite";

import { sqliteSource } from "./source.ts";

const AFFINITY: Readonly<Record<SourceColumnType, string>> = {
  int64: "INTEGER",
  double: "REAL",
  text: "TEXT",
  timestamp: "TEXT",
  bool: "INTEGER",
};

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

const insert = (
  database: DatabaseSync,
  verb: string,
  table: string,
  rows: ReadonlyArray<SourceRecord>,
) => {
  for (const row of rows) {
    const columns = Object.keys(row);

    const statement = database.prepare(
      `${verb} INTO ${quote(table)} (${columns.map(quote).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    );

    statement.setReadBigInts(true);
    statement.run(
      ...Object.values(row).map((value) => (typeof value === "boolean" ? Number(value) : value)),
    );
  }
};

describeSourceContract({
  name: "sqlite",
  types: ["int64", "double", "text", "timestamp"],
  create: async () => {
    const database = new DatabaseSync(":memory:");

    return {
      source: sqliteSource({ database }),
      createTable: async (
        table: string,
        columns: ReadonlyArray<SourceColumn>,
        primaryKey: ReadonlyArray<string>,
      ) => {
        database.exec(
          `CREATE TABLE ${quote(table)} (${columns.map(({ name, type, notNull }) => `${quote(name)} ${AFFINITY[type]}${notNull === true ? " NOT NULL" : ""}`).join(", ")}${primaryKey.length === 0 ? "" : `, PRIMARY KEY (${primaryKey.map(quote).join(", ")})`})`,
        );
      },
      insertRows: async (table: string, rows: ReadonlyArray<SourceRecord>) => {
        insert(database, "INSERT", table, rows);
      },
      replaceRows: async (table: string, rows: ReadonlyArray<SourceRecord>) => {
        insert(database, "INSERT OR REPLACE", table, rows);
      },
      close: async () => {
        database.close();
      },
    };
  },
});
