import { datatap, resource } from "@datatap/core";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { mysql } from "./mysql.ts";
import { freshName, quoted, readbackPool, select } from "./readback.test-utils.ts";

const mysqlUrl = inject("mysqlUrl");

let admin: Pool;

beforeAll(() => {
  admin = readbackPool(mysqlUrl);
});

afterAll(async () => {
  await admin.end();
});

const column = async (database: string, table: string, name: string) =>
  (
    await select(
      admin,
      "SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?",
      [database, table, name],
    )
  ).map((row) => row["type"]);

const names = async (database: string, table: string) =>
  (await select(admin, `SELECT name FROM ${quoted(database)}.${quoted(table)} ORDER BY name`)).map(
    (row) => String(row["name"]),
  );

const forgetTables = async (database: string) => {
  await admin.query(`DELETE FROM ${quoted(database)}.\`_datatap_state\``);
  await admin.query(`DELETE FROM ${quoted(database)}.labels`);
  await admin.query(`DELETE FROM ${quoted(database)}.tags`);
};

describe("the mysql destination meeting tables that already exist", () => {
  it("accepts the stored types it chose itself, for key and other columns of every write mode", async () => {
    const database = freshName("again");
    const labels = resource("labels", {
      write: "merge",
      primaryKey: "name",
      load: () => [{ name: "a", note: "x" }],
    });
    const tags = resource("tags", {
      write: "append",
      primaryKey: "name",
      load: () => [{ name: "a", note: "x" }],
    });
    const tap = datatap({ destination: mysql({ uri: mysqlUrl, database }) });

    await tap.run(labels);
    await tap.run(tags);
    await forgetTables(database);
    await tap.run(labels);
    await tap.run(tags);

    expect([await names(database, "labels"), await names(database, "tags")]).toStrictEqual([
      ["a"],
      ["a"],
    ]);
    expect([
      await column(database, "labels", "name"),
      await column(database, "labels", "note"),
      await column(database, "tags", "name"),
    ]).toStrictEqual([["varchar"], ["longtext"], ["longtext"]]);
  });

  it("runs as a user who may read and write the tables but not create them", async () => {
    const database = freshName("limited");
    const events = resource("events", { load: () => [{ name: "a" }] });

    await datatap({ destination: mysql({ uri: mysqlUrl, database }) }).run(events);

    const user = `u${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;

    await admin.query("CREATE USER ?@'%' IDENTIFIED BY 'limited'", [user]);

    try {
      await admin.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE TEMPORARY TABLES ON ${quoted(database)}.* TO ?@'%'`,
        [user],
      );

      const uri = new URL(mysqlUrl);

      uri.username = user;
      uri.password = "limited";
      uri.pathname = `/${database}`;

      await datatap({ destination: mysql({ uri: uri.toString(), database }) }).run(
        resource("events", { load: () => [{ name: "b" }] }),
      );
    } finally {
      await admin.query("DROP USER ?@'%'", [user]);
    }

    expect(await names(database, "events")).toStrictEqual(["a", "b"]);
  });
});
