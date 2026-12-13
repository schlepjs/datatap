import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { sqliteSource } from "./source.ts";

let database: DatabaseSync;

beforeEach(() => {
  database = new DatabaseSync(":memory:");
});

afterEach(() => {
  database.close();
});

const discovered = async () => {
  const seen: Array<{
    name: string;
    primaryKey: ReadonlyArray<string>;
    nullable: ReadonlyArray<string>;
  }> = [];

  await sqliteSource({ database }).tables({
    configure: (table) => {
      seen.push({
        name: table.name,
        primaryKey: table.primaryKey,
        nullable: table.columns.filter(({ nullable }) => nullable).map(({ name }) => name),
      });

      return false;
    },
  });

  return seen;
};

describe("sqliteSource.tables", () => {
  it.each([
    [
      "an INTEGER PRIMARY KEY (the rowid alias)",
      "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)",
      ["v"],
    ],
    [
      "a TEXT PRIMARY KEY, which SQLite lets hold NULL",
      "CREATE TABLE t (id TEXT PRIMARY KEY, v TEXT)",
      ["id", "v"],
    ],
    [
      "a composite key with an INTEGER column",
      "CREATE TABLE t (a INTEGER, b INTEGER, PRIMARY KEY (a, b))",
      ["a", "b"],
    ],
    ["a WITHOUT ROWID table", "CREATE TABLE t (id TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID", ["v"]],
    ["a declared NOT NULL", "CREATE TABLE t (id TEXT NOT NULL PRIMARY KEY, v TEXT NOT NULL)", []],
  ])("marks nullable columns of %s", async (_name, ddl, nullable) => {
    database.exec(ddl);

    expect((await discovered()).map((table) => table.nullable)).toStrictEqual([nullable]);
  });

  it("lists base tables only, without views, datatap tables or SQLite internals", async () => {
    database.exec(
      "CREATE TABLE b (id INTEGER PRIMARY KEY); CREATE TABLE a (x TEXT); CREATE VIEW v AS SELECT * FROM a; CREATE TABLE _datatap_state (k TEXT); CREATE TABLE s (id INTEGER PRIMARY KEY AUTOINCREMENT)",
    );

    expect((await discovered()).map((table) => table.name)).toStrictEqual(["a", "b", "s"]);
  });

  it("rejects with a SqlReadError that names no table when the catalog cannot be read", async () => {
    const closed = new DatabaseSync(":memory:");

    closed.close();

    await expect(sqliteSource({ database: closed }).tables()).rejects.toMatchObject({
      _tag: "SqlReadError",
      table: "*",
      message: expect.stringContaining("Listing the tables from sqlite failed"),
    });
  });
});
