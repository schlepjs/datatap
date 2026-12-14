import type { TableSchema } from "@datatap/core";
import {
  createStateTable,
  createTable,
  pageStatement,
  readPlan,
  readState,
  writeRows,
  writeState,
} from "@datatap/sql";
import { describe, expect, it } from "vite-plus/test";

import { sqliteDialect } from "./dialect.ts";

const tickets: TableSchema = {
  name: "tickets",
  writeDisposition: "merge",
  columns: [
    { name: "id", type: "bigint", primaryKey: true },
    { name: "title", type: "text", primaryKey: false },
  ],
};

describe("the SQLite dialect", () => {
  it("creates tables and its state table with TEXT and INTEGER columns", () => {
    expect(createTable(sqliteDialect, tickets).sql).toBe(
      'CREATE TABLE "tickets" ("id" INTEGER NOT NULL, "title" TEXT, PRIMARY KEY ("id"))',
    );
    expect(createStateTable(sqliteDialect).sql).toBe(
      'CREATE TABLE IF NOT EXISTS "_datatap_state" (table_name TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL)',
    );
  });

  it("reads its state as text and upserts it by table name", () => {
    expect(sqliteDialect.value("timestamp", "not-a-timestamp")).toBe("not-a-timestamp");
    expect(readState(sqliteDialect, "tickets")).toStrictEqual({
      sql: 'SELECT CAST(state AS TEXT) AS state FROM "_datatap_state" WHERE table_name = ?',
      values: ["tickets"],
    });
    expect(writeState(sqliteDialect, "tickets", "{}", "2026-01-02T03:04:05.000Z")).toStrictEqual({
      sql: 'INSERT INTO "_datatap_state" (table_name, state, updated_at) VALUES (?, ?, ?) ON CONFLICT (table_name) DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at',
      values: ["tickets", "{}", "2026-01-02T03:04:05.000Z"],
    });
  });

  it("upserts rows by key", () => {
    expect(writeRows(sqliteDialect, tickets, [{ id: 1, title: "a" }], "upsert")).toStrictEqual([
      {
        sql: 'INSERT INTO "tickets" ("id", "title") VALUES (?, ?) ON CONFLICT ("id") DO UPDATE SET "title" = EXCLUDED."title"',
        values: [1, "a"],
      },
    ]);
  });

  it("keeps the stored row when a merge table has only key columns", () => {
    const keys: TableSchema = {
      name: "keys",
      writeDisposition: "merge",
      columns: [{ name: "id", type: "bigint", primaryKey: true }],
    };

    expect(writeRows(sqliteDialect, keys, [{ id: 1 }], "upsert")).toStrictEqual([
      {
        sql: 'INSERT INTO "keys" ("id") VALUES (?) ON CONFLICT ("id") DO NOTHING',
        values: [1],
      },
    ]);
  });

  it("rewrites a string only in a timestamp column, and binds a missing value as NULL", () => {
    const offset = "2026-01-02T05:04:05+02:00";

    expect([
      sqliteDialect.value("timestamp", offset),
      sqliteDialect.value("text", offset),
      sqliteDialect.value("timestamp", undefined),
      sqliteDialect.value("timestamp", null),
    ]).toStrictEqual(["2026-01-02T03:04:05.000000Z", offset, null, null]);
  });

  it("sorts a cursor column NULLS FIRST", () => {
    expect(
      pageStatement(
        sqliteDialect,
        readPlan("tickets", { primaryKey: ["id"], cursorField: "at", pageSize: 5 }),
        { kind: "start" },
      ).sql,
    ).toBe('SELECT * FROM "tickets" ORDER BY "at" NULLS FIRST, "id" LIMIT 5');
  });
});
