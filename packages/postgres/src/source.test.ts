import { datatap, memory, RunError } from "@datatap/core";
import type { Resource } from "@datatap/core";
import { SqlReadError } from "@datatap/sql";
import { DatabaseError, Pool } from "pg";
import { createServer } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { postgresSource } from "./source.ts";

const databaseUrl = inject("databaseUrl");

let pool: Pool;

const owned: Array<Pool> = [];

beforeAll(() => {
  pool = new Pool({ connectionString: databaseUrl, max: 2 });
});

afterEach(async () => {
  await Promise.all(owned.splice(0).map((extra) => extra.end()));
});

afterAll(async () => {
  await pool.end();
});

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

const freshSchema = async () => {
  const schema = `source_${crypto.randomUUID().replaceAll("-", "")}`;

  await pool.query(`CREATE SCHEMA ${quote(schema)}`);
  await pool.query(`CREATE TABLE ${quote(schema)}.items (id bigint PRIMARY KEY)`);
  await pool.query(`INSERT INTO ${quote(schema)}.items VALUES (1), (2), (3), (4), (5), (6)`);

  return schema;
};

const withUrl = (change: (url: URL) => void) => {
  const url = new URL(databaseUrl);

  change(url);

  return url.toString();
};

const closedPort = () =>
  new Promise<string>((resolve, reject) => {
    const server = createServer();

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? String(address.port) : "";

      server.close(() => {
        resolve(port);
      });
    });
  });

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

const loadError = async (resource: Resource) => {
  try {
    for await (const page of resource.load({
      lastValue: undefined,
      resumeFrom: undefined,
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

const ownedPool = (options: ConstructorParameters<typeof Pool>[0]) => {
  const created = new Pool(options);

  owned.push(created);

  return created;
};

describe("postgres source failures", () => {
  it("rejects a wrong password as auth", async () => {
    const schema = await freshSchema();
    const error = await runErrorOf(
      datatap({ destination: memory() }).run(
        postgresSource({
          connectionString: withUrl((url) => {
            url.password = "not-the-password";
          }),
          schema,
        }).table("items"),
      ),
    );

    expect([error.kind, error.retryable]).toStrictEqual(["auth", false]);
  });

  it("rejects a closed port as transient", async () => {
    const port = await closedPort();
    const error = await runErrorOf(
      datatap({ destination: memory() }).run(
        postgresSource({
          connectionString: withUrl((url) => {
            url.hostname = "127.0.0.1";
            url.port = port;
          }),
        }).table("items"),
      ),
    );

    expect([error.kind, error.retryable]).toStrictEqual(["transient", true]);
  });

  it("keeps the Postgres error as the cause of a missing table", async () => {
    const schema = await freshSchema();
    const error = await loadError(
      postgresSource({ connectionString: databaseUrl, schema }).table("nope"),
    );

    expect(error).toMatchObject({ source: "postgres", table: "nope", kind: "unknown" });
    expect(error.cause).toBeInstanceOf(DatabaseError);
    expect(error.cause).toMatchObject({ code: "42P01" });
  });

  it("fails clearly when the session datestyle is not ISO", async () => {
    const schema = await freshSchema();
    const error = await loadError(
      postgresSource({
        pool: ownedPool({ connectionString: databaseUrl, max: 1, options: "-c datestyle=SQL,DMY" }),
        schema,
      }).table("items"),
    );

    expect(error.message).toContain("DateStyle");
  });
});

describe("the reader connection", () => {
  it("is returned to the pool when a load ends", async () => {
    const schema = await freshSchema();
    const own = ownedPool({ connectionString: databaseUrl, max: 2 });

    await datatap({ destination: memory() }).run(
      postgresSource({ pool: own, schema }).table("items", { primaryKey: "id", pageSize: 2 }),
    );

    expect([own.idleCount, own.totalCount]).toStrictEqual([1, 1]);
  });

  it("is released when a load fails", async () => {
    const schema = await freshSchema();
    const own = ownedPool({ connectionString: databaseUrl, max: 2 });

    await runErrorOf(
      datatap({ destination: memory() }).run(postgresSource({ pool: own, schema }).table("nope")),
    );

    expect([own.idleCount, own.totalCount]).toStrictEqual([0, 0]);
  });

  it("is released when the run's signal aborts mid-load", async () => {
    const schema = await freshSchema();
    const own = ownedPool({ connectionString: databaseUrl, max: 1 });
    const controller = new AbortController();
    const inner = postgresSource({ pool: own, schema }).table("items", {
      primaryKey: "id",
      pageSize: 2,
    });
    const aborting: Resource = {
      ...inner,
      async *load(context) {
        for await (const page of inner.load(context)) {
          yield page;
          controller.abort();
        }
      },
    };
    const error = await runErrorOf(
      datatap({ destination: memory(), batchSize: 1 }).run(aborting, {
        signal: controller.signal,
      }),
    );

    expect(error.kind).toBe("cancelled");

    const probe = await own.connect();

    probe.release();
    expect(own.waitingCount).toBe(0);
  });
});

describe("postgresSource", () => {
  it("lists a partitioned table once and loads each row once, without its partitions", async () => {
    const schema = await freshSchema();
    const destination = memory();

    await pool.query(
      `CREATE TABLE ${quote(schema)}.events (id int NOT NULL, at date NOT NULL, PRIMARY KEY (id, at)) PARTITION BY RANGE (at)`,
    );
    await pool.query(
      `CREATE TABLE ${quote(schema)}.events_2026 PARTITION OF ${quote(schema)}.events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')`,
    );
    await pool.query(
      `INSERT INTO ${quote(schema)}.events VALUES (1, '2026-02-01'), (2, '2026-03-01')`,
    );

    const resources = await postgresSource({ connectionString: databaseUrl, schema }).tables();

    await datatap({ destination }).run(resources);

    expect(resources.map(({ name }) => name)).toStrictEqual(["events", "items"]);
    expect(destination.rows("events")).toHaveLength(2);
  });

  it("reads with a role that can only SELECT and creates nothing", async () => {
    const schema = await freshSchema();
    const role = `reader_${crypto.randomUUID().replaceAll("-", "")}`;

    await pool.query(`CREATE ROLE ${quote(role)} LOGIN PASSWORD 'pw'`);

    try {
      await pool.query(`GRANT USAGE ON SCHEMA ${quote(schema)} TO ${quote(role)}`);
      await pool.query(`GRANT SELECT ON ${quote(schema)}.items TO ${quote(role)}`);

      const destination = memory();

      await datatap({ destination }).run(
        postgresSource({
          connectionString: withUrl((url) => {
            url.username = role;
            url.password = "pw";
          }),
          schema,
        }).table("items", { primaryKey: "id" }),
      );

      expect(destination.rows("items")).toHaveLength(6);
      expect(
        (
          await pool.query<{ readonly table_name: string }>(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = $1",
            [schema],
          )
        ).rows,
      ).toStrictEqual([{ table_name: "items" }]);
    } finally {
      await pool.query(`REVOKE ALL ON ${quote(schema)}.items FROM ${quote(role)}`);
      await pool.query(`REVOKE ALL ON SCHEMA ${quote(schema)} FROM ${quote(role)}`);
      await pool.query(`DROP ROLE ${quote(role)}`);
    }
  });

  it("rejects a role without SELECT as auth with a hint that names SELECT", async () => {
    const schema = await freshSchema();
    const role = `denied_${crypto.randomUUID().replaceAll("-", "")}`;

    await pool.query(`CREATE ROLE ${quote(role)} LOGIN PASSWORD 'pw'`);

    try {
      await pool.query(`GRANT USAGE ON SCHEMA ${quote(schema)} TO ${quote(role)}`);

      const error = await runErrorOf(
        datatap({ destination: memory() }).run(
          postgresSource({
            connectionString: withUrl((url) => {
              url.username = role;
              url.password = "pw";
            }),
            schema,
          }).table("items"),
        ),
      );

      expect([error.kind, error.retryable]).toStrictEqual(["auth", false]);
      expect(error.hint).toContain("SELECT");
    } finally {
      await pool.query(`REVOKE ALL ON SCHEMA ${quote(schema)} FROM ${quote(role)}`);
      await pool.query(`DROP ROLE ${quote(role)}`);
    }
  });

  it("reads from the public schema by default", async () => {
    const name = `default_${crypto.randomUUID().replaceAll("-", "")}`;

    await pool.query(`CREATE TABLE public.${quote(name)} (id bigint PRIMARY KEY)`);
    await pool.query(`INSERT INTO public.${quote(name)} VALUES (7)`);

    try {
      const destination = memory();

      await datatap({ destination }).run(
        postgresSource({ connectionString: databaseUrl }).table(name),
      );

      expect(destination.rows(name).map((row) => row["id"])).toStrictEqual([7]);
    } finally {
      await pool.query(`DROP TABLE public.${quote(name)}`);
    }
  });
});
