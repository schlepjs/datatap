import { describeSourceContract } from "@datatap/testing";
import type { SourceColumn, SourceColumnType, SourceRecord } from "@datatap/testing";
import { Pool } from "pg";
import { inject } from "vite-plus/test";

import { postgresSource } from "./source.ts";

const databaseUrl = inject("databaseUrl");

const TYPES: Readonly<Record<SourceColumnType, string>> = {
  int64: "bigint",
  double: "double precision",
  text: "text",
  timestamp: "timestamptz",
  bool: "boolean",
};

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

const insert = async (
  pool: Pool,
  schema: string,
  suffix: string,
  table: string,
  rows: ReadonlyArray<SourceRecord>,
) => {
  for (const row of rows) {
    const columns = Object.keys(row);

    await pool.query(
      `INSERT INTO ${quote(schema)}.${quote(table)} (${columns.map(quote).join(", ")}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(", ")}) ${suffix}`,
      Object.values(row).map((value) => (typeof value === "bigint" ? value.toString() : value)),
    );
  }
};

describeSourceContract({
  name: "postgres",
  types: ["int64", "double", "text", "timestamp", "bool"],
  runs: { full: 15, incremental: 15, resume: 15, keys: 20, types: 15, discovery: 10 },
  create: async () => {
    const schema = `source_${crypto.randomUUID().replaceAll("-", "")}`;
    const pool = new Pool({ connectionString: databaseUrl, max: 2 });

    await pool.query(`CREATE SCHEMA ${quote(schema)}`);

    return {
      source: postgresSource({ connectionString: databaseUrl, schema }),
      createTable: async (
        table: string,
        columns: ReadonlyArray<SourceColumn>,
        primaryKey: ReadonlyArray<string>,
      ) => {
        await pool.query(
          `CREATE TABLE ${quote(schema)}.${quote(table)} (${columns.map(({ name, type, notNull }) => `${quote(name)} ${TYPES[type]}${notNull === true ? " NOT NULL" : ""}`).join(", ")}${primaryKey.length === 0 ? "" : `, PRIMARY KEY (${primaryKey.map(quote).join(", ")})`})`,
        );
      },
      insertRows: async (table: string, rows: ReadonlyArray<SourceRecord>) => {
        await insert(pool, schema, "", table, rows);
      },
      replaceRows: async (table: string, rows: ReadonlyArray<SourceRecord>) => {
        const primary = (
          await pool.query<{ readonly attname: string }>(
            "SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) WHERE i.indrelid = $1::regclass AND i.indisprimary",
            [`${quote(schema)}.${quote(table)}`],
          )
        ).rows.map((row) => row.attname);
        const updates = Object.keys(rows[0] ?? {})
          .filter((column) => !primary.includes(column))
          .map((column) => `${quote(column)} = EXCLUDED.${quote(column)}`);

        await insert(
          pool,
          schema,
          primary.length === 0
            ? ""
            : `ON CONFLICT (${primary.map(quote).join(", ")}) ${updates.length === 0 ? "DO NOTHING" : `DO UPDATE SET ${updates.join(", ")}`}`,
          table,
          rows,
        );
      },
      close: async () => {
        await pool.query(`DROP SCHEMA ${quote(schema)} CASCADE`);
        await pool.end();
      },
    };
  },
});
