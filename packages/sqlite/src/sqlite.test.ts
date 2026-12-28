import { datatap, resource } from "@datatap/core";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { sqlite } from "./sqlite.ts";

let database: DatabaseSync;

beforeEach(() => {
  database = new DatabaseSync(":memory:");
});

afterEach(() => {
  database.close();
});

const plain = (rows: ReadonlyArray<object>) => rows.map((row) => ({ ...row }));

const select = (sql: string) => plain(database.prepare(sql).all());

describe("sqlite destination", () => {
  it("creates tables and writes typed rows", async () => {
    const issues = resource("issues", {
      load: () => [{ id: 1, title: "Crash", open: true, score: 1.5, author: { login: "ada" } }],
    });

    await datatap({ destination: sqlite({ database }) }).run(issues);

    expect(select("SELECT id, title, open, score, author__login FROM issues")).toStrictEqual([
      { id: 1, title: "Crash", open: 1, score: 1.5, author__login: "ada" },
    ]);
  });

  it("deletes marked rows by a composite key, keeping a re-created key", async () => {
    const tap = datatap({ destination: sqlite({ database }) });
    let run = 0;
    const pages = resource("pages", {
      write: "merge",
      primaryKey: ["tenant", "slug"],
      deleted: (record: { readonly gone: boolean }) => record.gone,
      load: () => {
        run += 1;

        return run === 1
          ? [
              { tenant: 9_007_199_254_740_993n, slug: "a", gone: false },
              { tenant: 9_007_199_254_740_993n, slug: "b", gone: false },
              { tenant: 9_007_199_254_740_994n, slug: "a", gone: false },
            ]
          : [
              { tenant: 9_007_199_254_740_993n, slug: "a", gone: true },
              { tenant: 9_007_199_254_740_994n, slug: "b", gone: true },
              { tenant: 9_007_199_254_740_994n, slug: "a", gone: true },
              { tenant: 9_007_199_254_740_994n, slug: "a", gone: false },
            ];
      },
    });

    await tap.run(pages);
    const second = await tap.run(pages);

    expect(second.resources[0]?.deletedCount).toBe(3);
    expect(
      select("SELECT CAST(tenant AS TEXT) AS tenant, slug FROM pages ORDER BY tenant, slug"),
    ).toStrictEqual([
      { tenant: "9007199254740993", slug: "b" },
      { tenant: "9007199254740994", slug: "a" },
    ]);
  });

  it("keeps a new key when the same batch deletes one that the table's collation takes for it", async () => {
    database.exec("CREATE TABLE tags (id TEXT COLLATE NOCASE PRIMARY KEY, n INTEGER)");

    const tags = resource("tags", {
      write: "merge",
      primaryKey: "id",
      deleted: (record: { readonly gone?: boolean }) => record.gone === true,
      load: () => [
        { id: "RED", n: 2 },
        { id: "red", gone: true },
      ],
    });

    await datatap({ destination: sqlite({ database }) }).run(tags);

    expect(select("SELECT id, n FROM tags")).toStrictEqual([{ id: "RED", n: 2 }]);
  });
});

describe("sqlite destination with a file path", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "datatap-sqlite-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("opens and closes its own connection on every run", async () => {
    const path = join(directory, "data.db");
    const tap = datatap({ destination: sqlite({ path }) });
    const rows = resource("rows", { load: () => [{ id: 1 }] });

    await tap.run(rows);
    await tap.run(rows);

    const file = new DatabaseSync(path);

    expect(plain(file.prepare("SELECT id FROM rows").all())).toStrictEqual([{ id: 1 }, { id: 1 }]);
    file.close();
  });

  it("closes its connection so a write-ahead log is cleaned up", async () => {
    const path = join(directory, "wal.db");
    const wal = new DatabaseSync(path);
    wal.exec("PRAGMA journal_mode = WAL");
    wal.close();

    await datatap({ destination: sqlite({ path }) }).run(
      resource("rows", { load: () => [{ id: 1 }] }),
    );

    expect(existsSync(`${path}-wal`)).toBe(false);
  });
});
