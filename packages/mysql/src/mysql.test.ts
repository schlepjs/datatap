import { datatap, resource } from "@datatap/core";
import { createPool } from "mysql2/promise";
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

const columnsOf = async (database: string, table: string) =>
  (
    await select(
      admin,
      "SELECT column_name AS name, data_type AS type FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position",
      [database, table],
    )
  ).map((row) => ({ name: row["name"], type: row["type"] }));

const tablesOf = async (database: string) =>
  (
    await select(
      admin,
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name",
      [database],
    )
  ).map((row) => row["name"]);

const idsOf = async (database: string, table: string) =>
  (await select(admin, `SELECT id FROM ${quoted(database)}.${quoted(table)} ORDER BY id`)).map(
    (row) => String(row["id"]),
  );

const stateOf = async (database: string) =>
  (
    await select(
      admin,
      `SELECT table_name AS name, state FROM ${quoted(database)}.\`_datatap_state\` ORDER BY table_name`,
    )
  ).map((row) => [row["name"], row["state"]]);

describe("mysql destination", () => {
  it("creates a table with native column types in its own database", async () => {
    const database = freshName("types");
    const events = resource("events", {
      load: () => [
        {
          id: 9_007_199_254_740_993n,
          title: "Deploy",
          ok: true,
          score: 1.5,
          at: "2026-01-02T03:04:05Z",
          payload: { tags: ["a"] },
          labels: ["x", "y"],
        },
      ],
    });

    await datatap({ destination: mysql({ uri: mysqlUrl, database }) }).run(events);

    expect(await columnsOf(database, "events")).toStrictEqual([
      { name: "_datatap_load_id", type: "longtext" },
      { name: "id", type: "bigint" },
      { name: "title", type: "longtext" },
      { name: "ok", type: "tinyint" },
      { name: "score", type: "double" },
      { name: "at", type: "datetime" },
      { name: "payload__tags", type: "json" },
      { name: "labels", type: "json" },
    ]);
    expect(
      await select(
        admin,
        `SELECT CAST(id AS CHAR) AS id, ok, score, CAST(at AS CHAR) AS at, CAST(payload__tags AS CHAR) AS tags, CAST(labels AS CHAR) AS labels FROM ${quoted(database)}.events`,
      ),
    ).toStrictEqual([
      {
        id: "9007199254740993",
        ok: true,
        score: 1.5,
        at: "2026-01-02 03:04:05.000000",
        tags: '["a"]',
        labels: '["x", "y"]',
      },
    ]);
  });

  it("upserts merge tables and keeps incremental state between runs", async () => {
    const database = freshName("merge");
    const seen: Array<unknown> = [];
    let run = 0;
    const tickets = resource("tickets", {
      write: "merge",
      primaryKey: "id",
      cursor: { field: "updated_at" },
      load: ({ lastValue }) => {
        seen.push(lastValue);
        run += 1;

        return run === 1
          ? [
              { id: 1, status: "open", updated_at: "2026-01-01T00:00:00Z" },
              { id: 2, status: "open", updated_at: "2026-01-02T00:00:00Z" },
            ]
          : [{ id: 1, status: "closed", updated_at: "2026-01-03T00:00:00Z" }];
      },
    });
    const destination = mysql({ uri: mysqlUrl, database });

    await datatap({ destination }).run(tickets);
    await datatap({ destination }).run(tickets);

    expect(seen).toStrictEqual([undefined, "2026-01-02T00:00:00Z"]);
    expect(
      await select(admin, `SELECT id, status FROM ${quoted(database)}.tickets ORDER BY id`),
    ).toStrictEqual([
      { id: 1n, status: "closed" },
      { id: 2n, status: "open" },
    ]);
    expect(
      await select(
        admin,
        `SELECT table_name AS name, JSON_UNQUOTE(JSON_EXTRACT(state, '$.cursor.value')) AS \`cursor\` FROM ${quoted(database)}.\`_datatap_state\``,
      ),
    ).toStrictEqual([{ name: "tickets", cursor: "2026-01-03T00:00:00Z" }]);
  });

  it("keeps a text merge key whole, case and trailing spaces included", async () => {
    const database = freshName("keys");
    const labels = resource("labels", {
      write: "merge",
      primaryKey: "name",
      load: () => [
        { name: "Ab", size: 1 },
        { name: "ab", size: 2 },
        { name: "ab ", size: 3 },
        { name: "Ab", size: 4 },
      ],
    });

    await datatap({ destination: mysql({ uri: mysqlUrl, database }) }).run(labels);

    expect(
      await select(
        admin,
        `SELECT CONCAT('[', name, ']') AS name, size FROM ${quoted(database)}.labels ORDER BY name`,
      ),
    ).toStrictEqual([
      { name: "[Ab]", size: 4n },
      { name: "[ab ]", size: 3n },
      { name: "[ab]", size: 2n },
    ]);
  });

  it("adds columns and replaces rows across runs", async () => {
    const database = freshName("plans");
    let run = 0;
    const plans = resource("plans", {
      write: "replace",
      load: () => {
        run += 1;

        return run === 1 ? [{ id: 1 }, { id: 2 }] : [{ id: 3, tier: "pro" }];
      },
    });
    const tap = datatap({ destination: mysql({ uri: mysqlUrl, database }) });

    await tap.run(plans);
    await tap.run(plans);

    expect(await select(admin, `SELECT id, tier FROM ${quoted(database)}.plans`)).toStrictEqual([
      { id: 3n, tier: "pro" },
    ]);
  });

  it("rolls back the table, its schema change and the state when a resource fails", async () => {
    const database = freshName("broken");
    const broken = resource("broken", {
      async *load() {
        yield { id: 1 };
        throw new Error("upstream timeout");
      },
    });

    await expect(
      datatap({ destination: mysql({ uri: mysqlUrl, database }) }).run(broken),
    ).rejects.toMatchObject({
      _tag: "RunError",
      message: 'Resource "broken" failed: upstream timeout',
      cause: { _tag: "ExtractError" },
    });
    expect(await tablesOf(database)).toStrictEqual(["_datatap_state"]);
    expect(await stateOf(database)).toStrictEqual([]);
  });

  it("shortens names longer than 64 characters the same way on every run", async () => {
    const database = freshName("long");
    const field =
      "a_very_long_field_name_that_goes_well_beyond_the_mysql_identifier_limit_of_sixty_four";
    const records = resource("records", {
      write: "merge",
      primaryKey: "id",
      load: () => [{ id: 1, [field]: "first" }],
    });
    const tap = datatap({ destination: mysql({ uri: mysqlUrl, database }) });

    await tap.run(records);
    await tap.run(records);

    expect(
      (await columnsOf(database, "records")).map(({ name }) => String(name).length),
    ).toStrictEqual([16, 2, 64]);
    expect(
      await select(admin, `SELECT COUNT(*) AS \`rows\` FROM ${quoted(database)}.records`),
    ).toStrictEqual([{ rows: 1n }]);
  });

  it("leaves a pool you pass in open and gives its connection back", async () => {
    const database = freshName("pool");
    const own = createPool({ uri: mysqlUrl, connectionLimit: 1 });

    try {
      const tap = datatap({ destination: mysql({ pool: own, database }) });

      await tap.run(resource("rows", { load: () => [{ id: 1 }] }));
      await tap.run(resource("rows", { load: () => [{ id: 2 }] }));

      expect(await idsOf(database, "rows")).toStrictEqual(["1", "2"]);
    } finally {
      await own.end();
    }
  });

  it("uses the database in the connection uri when no database option is given", async () => {
    const database = freshName("named");

    await admin.query(`CREATE DATABASE ${quoted(database)}`);

    const uri = new URL(mysqlUrl);

    uri.pathname = `/${database}`;

    await datatap({ destination: mysql({ uri: uri.toString() }) }).run(
      resource("rows", { load: () => [{ id: 1 }] }),
    );

    expect(await idsOf(database, "rows")).toStrictEqual(["1"]);
  });

  it("fails with a message that names the fix when it has no database to write to", async () => {
    const uri = new URL(mysqlUrl);

    uri.pathname = "";

    await expect(
      datatap({ destination: mysql({ uri: uri.toString() }) }).run(
        resource("rows", { load: () => [{ id: 1 }] }),
      ),
    ).rejects.toMatchObject({
      _tag: "RunError",
      message: expect.stringContaining("database option"),
    });
  });

  it("refuses a column whose stored type differs from the one it writes, and stores no row or state", async () => {
    const database = freshName("mismatch");

    await admin.query(`CREATE DATABASE ${quoted(database)}`);
    await admin.query(`CREATE TABLE ${quoted(database)}.\`events\` (\`title\` INT)`);

    await expect(
      datatap({ destination: mysql({ uri: mysqlUrl, database }) }).run(
        resource("events", { load: () => [{ title: "Deploy" }] }),
      ),
    ).rejects.toMatchObject({
      _tag: "RunError",
      message: expect.stringContaining(
        'Column "title" of table "events" has type int, but datatap needs longtext.',
      ),
    });
    expect(
      (await select(admin, `SELECT count(*) AS n FROM ${quoted(database)}.\`events\``)).map((row) =>
        String(row["n"]),
      ),
    ).toStrictEqual(["0"]);
    expect(await stateOf(database)).toStrictEqual([]);
  });

  it("leaves no stage table behind once a run ends", async () => {
    const database = freshName("stage");
    const tap = datatap({ destination: mysql({ uri: mysqlUrl, database }) });

    await tap.run(resource("rows", { load: () => [{ id: 1 }] }));

    expect(await tablesOf(database)).toStrictEqual(["_datatap_state", "rows"]);
  });
});

const seeded = async (database: string) => {
  const tap = datatap({ destination: mysql({ uri: mysqlUrl, database }), batchSize: 1 });

  await tap.run(resource("things", { write: "replace", load: () => [{ id: 1 }, { id: 2 }] }));

  return tap;
};

const untouched = async (database: string, stateBefore: ReturnType<typeof stateOf>) => ({
  ids: await idsOf(database, "things"),
  columns: (await columnsOf(database, "things")).map(({ name }) => name),
  state: await stateOf(database),
  stateBefore: await stateBefore,
});

const widening = (failure: () => Promise<void>) =>
  resource("things", {
    write: "replace",
    async *load() {
      yield { id: 3 };
      yield { id: 4, extra: "x" };
      await failure();
      yield { id: 5, extra: "y" };
    },
  });

it("keeps the earlier rows, columns and state when a later batch adds a column and the run then fails", async () => {
  const database = freshName("widen");
  const tap = await seeded(database);
  const stateBefore = stateOf(database);

  await expect(
    tap.run(
      widening(async () => {
        throw new Error("upstream timeout");
      }),
    ),
  ).rejects.toMatchObject({ _tag: "RunError" });

  const after = await untouched(database, stateBefore);

  expect({ ids: after.ids, columns: after.columns, stateKept: after.state }).toStrictEqual({
    ids: ["1", "2"],
    columns: ["_datatap_load_id", "id"],
    stateKept: after.stateBefore,
  });
});

describe("what a failed or killed MySQL run leaves in the table", () => {
  it("keeps the earlier rows, columns and state when the server ends the connection after that batch", async () => {
    const database = freshName("widen");
    const tap = await seeded(database);
    const stateBefore = stateOf(database);
    const own = createPool({
      uri: Object.assign(new URL(mysqlUrl), { pathname: `/${database}` }).toString(),
      connectionLimit: 1,
    });

    try {
      const killing = datatap({ destination: mysql({ pool: own, database }), batchSize: 1 });

      await expect(
        killing.run(
          widening(async () => {
            const [target] = await select(
              admin,
              "SELECT id FROM performance_schema.processlist WHERE db = ?",
              [database],
            );

            await admin.query(`KILL CONNECTION ${String(target?.["id"])}`);
          }),
        ),
      ).rejects.toMatchObject({ _tag: "RunError", kind: "transient" });
    } finally {
      await own.end();
    }

    const after = await untouched(database, stateBefore);

    expect({ ids: after.ids, columns: after.columns, stateKept: after.state }).toStrictEqual({
      ids: ["1", "2"],
      columns: ["_datatap_load_id", "id"],
      stateKept: after.stateBefore,
    });

    await tap.run(widening(async () => {}));

    expect(await idsOf(database, "things")).toStrictEqual(["3", "4", "5"]);
    expect((await columnsOf(database, "things")).map(({ name }) => name)).toStrictEqual([
      "_datatap_load_id",
      "id",
      "extra",
    ]);
  });
});
