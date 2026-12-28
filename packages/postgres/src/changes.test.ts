import { datatap, memory, RunError } from "@datatap/core";
import type { Resource } from "@datatap/core";
import { SqlReadError } from "@datatap/sql";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { postgresSource } from "./source.ts";

const serverUrl = inject("databaseUrl");

const databaseName = `cdc_${crypto.randomUUID().replaceAll("-", "")}`;

const databaseUrl = (() => {
  const url = new URL(serverUrl);

  url.pathname = `/${databaseName}`;

  return url.toString();
})();

let admin: Pool;
let pool: Pool;

const cleanups: Array<() => PromiseLike<object>> = [];

beforeAll(async () => {
  admin = new Pool({ connectionString: serverUrl, max: 1 });
  await admin.query(`CREATE DATABASE ${databaseName}`);
  pool = new Pool({ connectionString: databaseUrl, max: 2 });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

afterAll(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE ${databaseName}`);
  await admin.end();
});

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

const fixture = async (setup = "") => {
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 20);
  const schema = `cdc_${id}`;
  const publication = `pub_${id}`;
  const slot = `slot_${id}`;

  await pool.query(`CREATE SCHEMA ${quote(schema)}`);
  await pool.query(
    `CREATE TABLE ${quote(schema)}.orders (id bigint PRIMARY KEY, status text NOT NULL, qty int)`,
  );
  await pool.query(`CREATE TABLE ${quote(schema)}.busy (id bigint PRIMARY KEY)`);
  await pool.query(
    `INSERT INTO ${quote(schema)}.orders VALUES (1, 'new', 1), (2, 'new', 2), (3, 'new', 3)`,
  );
  await pool.query(setup.replaceAll("{schema}", quote(schema)));
  await pool.query(
    `CREATE PUBLICATION ${quote(publication)} FOR TABLE ${quote(schema)}.orders, ${quote(schema)}.busy`,
  );
  cleanups.push(
    () =>
      pool.query(
        "SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = $1",
        [slot],
      ),
    () => pool.query(`DROP PUBLICATION IF EXISTS ${quote(publication)}`),
    () => pool.query(`DROP SCHEMA ${quote(schema)} CASCADE`),
  );

  const source = postgresSource({ connectionString: databaseUrl, schema });

  return {
    schema,
    publication,
    slot,
    source,
    exec: (sql: string) => pool.query(sql.replaceAll("{schema}", quote(schema))),
    changes: (
      options: {
        readonly maxChanges?: number;
        readonly pageSize?: number;
        readonly slot?: string;
      } = {},
    ) => source.changes("orders", { primaryKey: "id", publication, slot, ...options }),
    flushed: async () =>
      (
        await pool.query<{ readonly lsn: string }>(
          "SELECT confirmed_flush_lsn::text AS lsn FROM pg_replication_slots WHERE slot_name = $1",
          [slot],
        )
      ).rows[0]?.lsn,
  };
};

const idsAndStatus = (destination: ReturnType<typeof memory>) =>
  destination
    .rows("orders")
    .map((row) => [row["id"], row["status"]])
    .toSorted(([left], [right]) => Number(left) - Number(right));

const runErrorOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error_: unknown) => error_,
  );

  if (!(error instanceof RunError)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return error;
};

const crashingAfterTwoPages = (resource: Resource): Resource => ({
  ...resource,
  async *load(context) {
    let yielded = 0;

    for await (const page of resource.load(context)) {
      if (yielded === 2) {
        throw new Error("The source crashed.");
      }

      yielded += 1;

      yield page;
    }
  },
});

const movedAhead = [
  "data",
  expect.stringContaining("a slot of its own"),
  expect.stringContaining("is ahead of the position this destination stored"),
];

const loadError = async (resource: Resource, lastValue?: string, resumeFrom?: string) => {
  try {
    for await (const page of resource.load({
      lastValue,
      resumeFrom,
      signal: new AbortController().signal,
      setEstimatedTotal: () => {},
    })) {
      expect(page).toBeDefined();
    }
  } catch (error) {
    if (error instanceof SqlReadError) {
      return error;
    }

    throw error;
  }

  throw new Error("Expected the load to fail");
};

describe("postgresSource changes", () => {
  it("loads the existing rows, then applies an insert, an update, a delete and a key change", async () => {
    const shop = await fixture();
    const destination = memory();
    const tap = datatap({ destination });

    await tap.run(shop.changes());

    expect(idsAndStatus(destination)).toStrictEqual([
      [1, "new"],
      [2, "new"],
      [3, "new"],
    ]);

    const created = await shop.flushed();

    await shop.exec("INSERT INTO {schema}.orders VALUES (4, 'new', 4)");
    await shop.exec("UPDATE {schema}.orders SET status = 'paid' WHERE id = 1");
    await shop.exec("DELETE FROM {schema}.orders WHERE id = 2");
    await shop.exec("UPDATE {schema}.orders SET id = 30 WHERE id = 3");

    const run = await tap.run(shop.changes());

    expect(await shop.flushed()).toBe(created);

    expect(idsAndStatus(destination)).toStrictEqual([
      [1, "paid"],
      [4, "new"],
      [30, "new"],
    ]);
    expect(run.resources).toMatchObject([{ status: "loaded", deletedCount: 2 }]);
  });

  it("writes nothing when no change arrived", async () => {
    const shop = await fixture();
    const destination = memory();
    const tap = datatap({ destination });

    await tap.run(shop.changes());

    const before = destination.rows("orders");
    const run = await tap.run(shop.changes());

    expect(run.resources).toMatchObject([{ status: "loaded", rowCount: 0, deletedCount: 0 }]);
    expect(destination.rows("orders")).toStrictEqual(before);
  });

  it("moves the slot of a table that was empty when it was copied", async () => {
    const shop = await fixture("DELETE FROM {schema}.orders");
    const destination = memory();
    const tap = datatap({ destination });

    await tap.run(shop.changes());

    const created = await shop.flushed();

    await shop.exec("INSERT INTO {schema}.busy SELECT generate_series(1, 20)");
    await tap.run(shop.changes());
    await tap.run(shop.changes());

    expect(await shop.flushed()).not.toBe(created);

    await shop.exec("INSERT INTO {schema}.orders VALUES (4, 'late', 4)");
    await tap.run(shop.changes());

    expect(idsAndStatus(destination)).toStrictEqual([[4, "late"]]);
  });

  it("moves the slot of a quiet table past the changes of a busy one on the next run", async () => {
    const shop = await fixture();
    const destination = memory();
    const tap = datatap({ destination });

    await tap.run(shop.changes());

    const before = await shop.flushed();

    await shop.exec("INSERT INTO {schema}.busy SELECT generate_series(1, 20)");
    await tap.run(shop.changes());

    expect(await shop.flushed()).toBe(before);

    await tap.run(shop.changes());

    const after = await shop.flushed();

    await shop.exec("INSERT INTO {schema}.orders VALUES (4, 'late', 4)");
    await tap.run(shop.changes());

    expect(destination.rows("orders").map((row) => row["status"])).toContain("late");

    expect(
      (
        await pool.query<{ readonly ahead: boolean }>("SELECT $1::pg_lsn > $2::pg_lsn AS ahead", [
          after,
          before,
        ])
      ).rows[0]?.ahead,
    ).toBe(true);
  });

  it("moves the slot of a quiet table past the changes of a table outside the publication on the next run", async () => {
    const shop = await fixture("CREATE TABLE {schema}.outside (id bigint PRIMARY KEY)");
    const tap = datatap({ destination: memory() });

    await tap.run(shop.changes());
    await shop.exec("INSERT INTO {schema}.outside SELECT generate_series(1, 20)");

    const written = await pool.query<{ readonly lsn: string }>(
      "SELECT pg_current_wal_flush_lsn()::text AS lsn",
    );

    await tap.run(shop.changes());
    await tap.run(shop.changes());

    expect(
      (
        await pool.query<{ readonly caughtUp: boolean }>(
          'SELECT $1::pg_lsn >= $2::pg_lsn AS "caughtUp"',
          [await shop.flushed(), written.rows[0]?.lsn],
        )
      ).rows[0]?.caughtUp,
    ).toBe(true);
  });

  it("keeps a change made while two first runs overlap", async () => {
    const shop = await fixture();
    const destination = memory();
    const tap = datatap({ destination });
    const resource = shop.changes({ pageSize: 1 });
    const firstPage = Promise.withResolvers<undefined>();
    const secondRun = Promise.withResolvers<undefined>();
    const paused: Resource = {
      ...resource,
      async *load(context) {
        for await (const page of resource.load(context)) {
          yield page;

          firstPage.resolve(undefined);

          await secondRun.promise;
        }
      },
    };
    const first = tap.run(paused);

    await firstPage.promise;
    await shop.exec("UPDATE {schema}.orders SET status = 'paid' WHERE id = 1");
    await datatap({ destination: memory() }).run(shop.changes());
    secondRun.resolve(undefined);
    await first;
    await tap.run(resource);
    await tap.run(resource);

    expect(idsAndStatus(destination)).toStrictEqual([
      [1, "paid"],
      [2, "new"],
      [3, "new"],
    ]);
  });

  it("keeps a change made before a full refresh that fails", async () => {
    const shop = await fixture();
    const destination = memory();
    const tap = datatap({ destination });
    const resource = shop.changes();
    const crashing: Resource = {
      ...resource,
      async *load(context) {
        for await (const page of resource.load(context)) {
          if (Array.isArray(page)) {
            throw new Error("The source crashed.");
          }

          yield page;
        }
      },
    };

    await tap.run(resource);
    await shop.exec("UPDATE {schema}.orders SET status = 'paid' WHERE id = 1");
    await tap.run(crashing, { fullRefresh: true }).catch(() => undefined);
    await tap.run(resource);

    expect(idsAndStatus(destination)).toStrictEqual([
      [1, "paid"],
      [2, "new"],
      [3, "new"],
    ]);
  });

  it("fails a destination whose slot another destination moved, and writes nothing", async () => {
    const shop = await fixture();
    const ours = memory();
    const theirs = datatap({ destination: memory() });

    await datatap({ destination: ours }).run(shop.changes());
    await theirs.run(shop.changes());
    await shop.exec("UPDATE {schema}.orders SET status = 'paid' WHERE id = 1");
    await theirs.run(shop.changes());
    await theirs.run(shop.changes());

    const error = await runErrorOf(datatap({ destination: ours }).run(shop.changes()));

    expect([error.kind, error.hint, error.message]).toStrictEqual(movedAhead);
    expect(idsAndStatus(ours)).toStrictEqual([
      [1, "new"],
      [2, "new"],
      [3, "new"],
    ]);
  });

  it("fails a run on a slot that a failed full refresh created again, until a full refresh finishes", async () => {
    const shop = await fixture();
    const destination = memory();
    const tap = datatap({ destination });
    const resource = shop.changes({ pageSize: 1 });

    await tap.run(resource);
    await pool.query("SELECT pg_drop_replication_slot($1)", [shop.slot]);
    await shop.exec("UPDATE {schema}.orders SET status = 'paid' WHERE id = 1");
    await tap.run(crashingAfterTwoPages(resource), { fullRefresh: true }).catch(() => undefined);

    const error = await runErrorOf(tap.run(resource));

    expect([error.kind, error.hint, error.message]).toStrictEqual(movedAhead);
    expect(idsAndStatus(destination)).toStrictEqual([
      [1, "new"],
      [2, "new"],
      [3, "new"],
    ]);

    await tap.run(resource, { fullRefresh: true });
    await tap.run(resource);

    expect(idsAndStatus(destination)).toStrictEqual([
      [1, "paid"],
      [2, "new"],
      [3, "new"],
    ]);
  });

  it("fails a snapshot that resumes after its slot moved", async () => {
    const shop = await fixture();
    const destination = memory();
    const resource = shop.changes({ pageSize: 1 });

    await datatap({ destination, batchSize: 1 })
      .run(crashingAfterTwoPages(resource))
      .catch(() => undefined);
    await shop.exec("UPDATE {schema}.orders SET status = 'paid' WHERE id = 1");
    await pool.query("SELECT pg_replication_slot_advance($1, pg_current_wal_flush_lsn())", [
      shop.slot,
    ]);

    const error = await runErrorOf(datatap({ destination, batchSize: 1 }).run(resource));

    expect([error.kind, error.hint, error.message]).toStrictEqual(movedAhead);
  });

  it("fails a slot of another database and leaves it in place", async () => {
    const shop = await fixture();
    const slot = `theirs_${shop.slot}`;

    await admin.query("SELECT pg_create_logical_replication_slot($1, 'pgoutput')", [slot]);
    cleanups.push(() => admin.query("SELECT pg_drop_replication_slot($1)", [slot]));

    const error = await runErrorOf(datatap({ destination: memory() }).run(shop.changes({ slot })));
    const kept = await admin.query(
      "SELECT database = current_database() AS kept FROM pg_replication_slots WHERE slot_name = $1",
      [slot],
    );

    expect([error.kind, error.hint, kept.rows]).toStrictEqual([
      "data",
      expect.stringContaining("Pass slot"),
      [{ kept: true }],
    ]);
  });

  it("fails a TRUNCATE with a hint to refresh", async () => {
    const shop = await fixture();
    const tap = datatap({ destination: memory() });

    await tap.run(shop.changes());
    await shop.exec("TRUNCATE {schema}.orders");

    const error = await runErrorOf(tap.run(shop.changes()));

    expect([error.kind, error.hint]).toStrictEqual([
      "data",
      expect.stringContaining("fullRefresh: true"),
    ]);
  });

  it("loads the table again on a full refresh and skips the TRUNCATE on the slot it keeps", async () => {
    const shop = await fixture();
    const destination = memory();
    const tap = datatap({ destination });

    await tap.run(shop.changes());
    await shop.exec("TRUNCATE {schema}.orders");
    await shop.exec("INSERT INTO {schema}.orders VALUES (9, 'again', 9)");
    await tap.run(shop.changes(), { fullRefresh: true });

    expect(idsAndStatus(destination)).toStrictEqual([[9, "again"]]);

    await shop.exec("DELETE FROM {schema}.orders WHERE id = 9");
    await tap.run(shop.changes());

    expect(idsAndStatus(destination)).toStrictEqual([]);
  });

  it("applies the changes of one key in the order of the log when one run reads them all", async () => {
    const shop = await fixture();
    const destination = memory();
    const tap = datatap({ destination });

    await tap.run(shop.changes());
    await shop.exec("INSERT INTO {schema}.orders VALUES (8, 'late', 8)");
    await shop.exec("DELETE FROM {schema}.orders WHERE id = 8");
    await shop.exec("DELETE FROM {schema}.orders WHERE id = 1");
    await shop.exec("INSERT INTO {schema}.orders VALUES (1, 'again', 1)");
    await tap.run(shop.changes());

    const status = new Map(destination.rows("orders").map((row) => [row["id"], row["status"]]));

    expect([status.has(8), status.get(1)]).toStrictEqual([false, "again"]);
  });

  it("fails a source column named _lsn at the first copy, and at the first change that has it", async () => {
    const shop = await fixture();
    const destination = memory();
    const tap = datatap({ destination });
    const refused = [
      "data",
      expect.stringContaining('column named "_lsn"'),
      expect.stringContaining("Rename"),
    ];

    await tap.run(shop.changes());
    await shop.exec("ALTER TABLE {schema}.orders ADD COLUMN _lsn TEXT");
    await shop.exec("INSERT INTO {schema}.orders VALUES (9, 'late', 9, 'mine')");

    const read = await runErrorOf(tap.run(shop.changes()));
    const copy = await runErrorOf(datatap({ destination: memory() }).run(shop.changes()));

    expect([read.kind, read.message, read.hint]).toStrictEqual(refused);
    expect([copy.kind, copy.message, copy.hint]).toStrictEqual(refused);
    expect(destination.rows("orders").map((row) => row["id"])).not.toContain(9);
  });

  it("leaves no temporary slot on a pool that the caller keeps open", async () => {
    const shop = await fixture();
    const changes = postgresSource({ pool, schema: shop.schema }).changes("orders", {
      primaryKey: "id",
      publication: shop.publication,
      slot: shop.slot,
    });
    const tap = datatap({ destination: memory() });

    await tap.run(changes);
    await tap.run(changes, { fullRefresh: true });
    await tap.run(changes, { fullRefresh: true });

    expect(
      (
        await pool.query(
          "SELECT slot_name FROM pg_replication_slots WHERE temporary AND database = current_database()",
        )
      ).rows,
    ).toStrictEqual([]);
  });

  it("fails a missing publication with a hint to create it, before and after the snapshot", async () => {
    const shop = await fixture();
    const tap = datatap({ destination: memory() });

    await shop.exec(`DROP PUBLICATION ${quote(shop.publication)}`);

    const before = await runErrorOf(tap.run(shop.changes()));

    await shop.exec(`CREATE PUBLICATION ${quote(shop.publication)} FOR TABLE {schema}.orders`);
    await tap.run(shop.changes());
    await shop.exec(`DROP PUBLICATION ${quote(shop.publication)}`);
    await shop.exec("INSERT INTO {schema}.orders VALUES (4, 'new', 4)");

    const after = await runErrorOf(tap.run(shop.changes()));

    expect([before.kind, before.hint, after.kind, after.hint]).toStrictEqual([
      "data",
      expect.stringContaining("CREATE PUBLICATION"),
      "data",
      expect.stringContaining("CREATE PUBLICATION"),
    ]);
  });

  it("fails a lost slot with a hint to refresh", async () => {
    const shop = await fixture();
    const tap = datatap({ destination: memory() });

    await tap.run(shop.changes());
    await pool.query("SELECT pg_drop_replication_slot($1)", [shop.slot]);

    const error = await runErrorOf(tap.run(shop.changes()));

    expect([error.kind, error.hint]).toStrictEqual([
      "data",
      expect.stringContaining("fullRefresh: true"),
    ]);
  });

  it("resumes an interrupted snapshot on the same slot", async () => {
    const shop = await fixture();
    const destination = memory();
    const resource = shop.changes({ pageSize: 1 });
    const crashing = crashingAfterTwoPages(resource);

    await datatap({ destination, batchSize: 1 })
      .run(crashing)
      .catch(() => undefined);

    const created = await shop.flushed();

    await shop.exec("UPDATE {schema}.orders SET status = 'paid' WHERE id = 1");
    await shop.exec("INSERT INTO {schema}.orders VALUES (4, 'new', 4)");

    const resumed = await datatap({ destination, batchSize: 1 }).run(resource);

    expect(resumed.resources).toMatchObject([{ status: "loaded", rowCount: 3 }]);
    expect(await shop.flushed()).toBe(created);

    await datatap({ destination, batchSize: 1 }).run(resource);

    expect(idsAndStatus(destination)).toStrictEqual([
      [1, "paid"],
      [2, "new"],
      [3, "new"],
      [4, "new"],
    ]);
    expect(
      destination.rows("orders").filter((row) => !/^\d+\.\d{12}$/.test(String(row["_lsn"]))),
    ).toStrictEqual([]);
  });

  it("fails a snapshot that resumes after its slot was dropped", async () => {
    const shop = await fixture();
    const destination = memory();
    const resource = shop.changes({ pageSize: 1 });
    const crashing = crashingAfterTwoPages(resource);

    await datatap({ destination, batchSize: 1 })
      .run(crashing)
      .catch(() => undefined);
    await pool.query("SELECT pg_drop_replication_slot($1)", [shop.slot]);

    const error = await runErrorOf(datatap({ destination, batchSize: 1 }).run(resource));

    expect([error.kind, error.hint, error.message]).toStrictEqual([
      "data",
      expect.stringContaining("fullRefresh: true"),
      expect.stringContaining("does not exist in this database"),
    ]);
  });

  it("reads a change behind a backlog of another table that fills maxChanges exactly", async () => {
    const shop = await fixture();
    const destination = memory();
    const tap = datatap({ destination });

    await tap.run(shop.changes());
    await shop.exec("INSERT INTO {schema}.busy VALUES (1)");
    await shop.exec("INSERT INTO {schema}.busy VALUES (2)");
    await shop.exec("INSERT INTO {schema}.orders VALUES (4, 'late', 4)");
    await tap.run(shop.changes({ maxChanges: 4 }));
    await tap.run(shop.changes({ maxChanges: 4 }));
    await tap.run(shop.changes({ maxChanges: 4 }));
    await tap.run(shop.changes({ maxChanges: 4 }));

    expect(idsAndStatus(destination)).toContainEqual([4, "late"]);
  });

  it("takes several runs for a backlog larger than maxChanges", async () => {
    const shop = await fixture();
    const destination = memory();
    const tap = datatap({ destination });

    await tap.run(shop.changes({ maxChanges: 2 }));
    await shop.exec("INSERT INTO {schema}.orders VALUES (4, 'new', 4)");
    await shop.exec("INSERT INTO {schema}.orders VALUES (5, 'new', 5)");
    await shop.exec("INSERT INTO {schema}.orders VALUES (6, 'new', 6)");
    await tap.run(shop.changes({ maxChanges: 2 }));

    const afterOne = destination.rows("orders").length;

    for (let run = 0; run < 3; run += 1) {
      await tap.run(shop.changes({ maxChanges: 2 }));
    }

    expect([afterOne < 6, destination.rows("orders").length]).toStrictEqual([true, 6]);
  });

  it("decodes a change row as it decodes a snapshot row", async () => {
    const shop = await fixture();
    const values = String.raw`'2026-03-04 05:06:07.123456+02', 12345.678, true, '{"a": [1, 2]}', '\xdeadbeef', '2026-03-04', 'hello', 9007199254740993`;

    await shop.exec(
      "CREATE TABLE {schema}.typed (id bigint PRIMARY KEY, at timestamptz, amount numeric(12, 3), flag boolean, doc jsonb, raw bytea, born date, label text, big bigint)",
    );
    await shop.exec(`ALTER PUBLICATION ${quote(shop.publication)} ADD TABLE {schema}.typed`);
    await shop.exec(`INSERT INTO {schema}.typed VALUES (1, ${values})`);

    const destination = memory();
    const tap = datatap({ destination });
    const typed = shop.source.changes("typed", {
      primaryKey: "id",
      publication: shop.publication,
      slot: shop.slot,
    });

    await tap.run(typed);
    await shop.exec(`INSERT INTO {schema}.typed VALUES (2, ${values})`);
    await tap.run(typed);

    const [first, second] = destination
      .rows("typed")
      .map(({ id, _lsn, _datatap_load_id, ...rest }) => rest);

    expect(destination.rows("typed")).toHaveLength(2);
    expect(second).toStrictEqual(first);
  });

  it("follows a composite primary key through an update and a delete", async () => {
    const shop = await fixture();

    await shop.exec("CREATE TABLE {schema}.pairs (a int, b text, v text, PRIMARY KEY (a, b))");
    await shop.exec(`ALTER PUBLICATION ${quote(shop.publication)} ADD TABLE {schema}.pairs`);
    await shop.exec("INSERT INTO {schema}.pairs VALUES (1, 'x', 'one'), (2, 'y', 'two')");

    const destination = memory();
    const tap = datatap({ destination });
    const pairs = shop.source.changes("pairs", {
      primaryKey: ["a", "b"],
      publication: shop.publication,
      slot: shop.slot,
    });

    await tap.run(pairs);
    await shop.exec("UPDATE {schema}.pairs SET b = 'z', v = 'moved' WHERE a = 1");
    await shop.exec("DELETE FROM {schema}.pairs WHERE a = 2");
    await tap.run(pairs);

    expect(destination.rows("pairs").map(({ a, b, v }) => [a, b, v])).toStrictEqual([
      [1, "z", "moved"],
    ]);
  });

  it.each([
    ["a slot name Postgres refuses", { slot: "Not-Valid" }, "slot"],
    ["a maxChanges of zero", { maxChanges: 0 }, "maxChanges"],
    ["a fractional pageSize", { pageSize: 1.5 }, "pageSize"],
  ])("throws a TypeError for %s", async (_label, options, mention) => {
    const shop = await fixture();

    expect(() => shop.changes(options)).toThrow(new RegExp(mention));
  });

  it("numbers the rows of a snapshot one after another from the slot's position", async () => {
    const shop = await fixture();
    const destination = memory();

    await datatap({ destination }).run(shop.changes({ pageSize: 2 }));

    const flushed = await pool.query<{ readonly lsn: string }>(
      "SELECT (confirmed_flush_lsn - '0/0'::pg_lsn)::bigint::text AS lsn FROM pg_replication_slots WHERE slot_name = $1",
      [shop.slot],
    );

    expect(destination.rows("orders").map((row) => row["_lsn"])).toStrictEqual(
      ["000000000000", "000000000001", "000000000002"].map(
        (sequence) => `${flushed.rows[0]?.lsn}.${sequence}`,
      ),
    );
  });

  it("fails a stored position that is not the position of a copy", async () => {
    const shop = await fixture();
    const error = await loadError(shop.changes(), undefined, "orders");

    expect([error.kind, error.hint, error.message]).toStrictEqual([
      "data",
      expect.stringContaining("fullRefresh: true"),
      'The stored position "orders" is not a position of a copy of this table.',
    ]);
  });

  it("fails a stored cursor that is not a log position", async () => {
    const shop = await fixture();

    await datatap({ destination: memory() }).run(shop.changes());

    const error = await loadError(shop.changes(), "not-a-position");

    expect([error.kind, error.message]).toStrictEqual([
      "data",
      expect.stringContaining("not a log position"),
    ]);
  });

  it("fails an unclassified Postgres error as unknown", async () => {
    const shop = await fixture();
    const url = new URL(databaseUrl);

    url.pathname = "/no_such_database";

    const error = await runErrorOf(
      datatap({ destination: memory() }).run(
        postgresSource({ connectionString: url.toString(), schema: shop.schema }).changes(
          "orders",
          {
            primaryKey: "id",
            publication: shop.publication,
            slot: shop.slot,
          },
        ),
      ),
    );

    expect([error.kind, error.retryable, error.message]).toStrictEqual([
      "unknown",
      false,
      expect.stringContaining("no_such_database"),
    ]);
  });

  it("keeps the Postgres error of a table it cannot read", async () => {
    const shop = await fixture();
    const error = await runErrorOf(
      datatap({ destination: memory() }).run(
        shop.source.changes("nope", {
          primaryKey: "id",
          publication: shop.publication,
          slot: shop.slot,
        }),
      ),
    );

    expect(error.cause).toMatchObject({
      cause: { cause: { code: "42P01" } },
      kind: "unknown",
    });
  });
});
