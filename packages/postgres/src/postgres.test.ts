import { datatap, resource } from "@datatap/core";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vite-plus/test";

import { identifier } from "./identifiers.ts";
import { postgres } from "./postgres.ts";

const databaseUrl = inject("databaseUrl");

let pool: Pool;

beforeAll(() => {
  pool = new Pool({ connectionString: databaseUrl });
});

afterAll(async () => {
  await pool.end();
});

const freshSchema = () => `test_${crypto.randomUUID().replaceAll("-", "")}`;

type Json =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<Json>
  | { readonly [key: string]: Json };

interface ResultRow {
  readonly [column: string]: Json | Date;
}

const select = async (sql: string, values: ReadonlyArray<string> = []) =>
  (await pool.query<ResultRow>(sql, [...values])).rows;

describe("postgres destination", () => {
  it("creates a table with native column types in its own schema", async () => {
    const schema = freshSchema();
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

    await datatap({ destination: postgres({ connectionString: databaseUrl, schema }) }).run(events);

    expect(
      await select(
        "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'events' ORDER BY ordinal_position",
        [schema],
      ),
    ).toStrictEqual([
      { column_name: "_datatap_load_id", data_type: "text" },
      { column_name: "id", data_type: "bigint" },
      { column_name: "title", data_type: "text" },
      { column_name: "ok", data_type: "boolean" },
      { column_name: "score", data_type: "double precision" },
      { column_name: "at", data_type: "timestamp with time zone" },
      { column_name: "payload__tags", data_type: "jsonb" },
      { column_name: "labels", data_type: "jsonb" },
    ]);
    expect(
      await select(
        `SELECT id::text AS id, ok, score, at, payload__tags, labels FROM "${schema}".events`,
      ),
    ).toStrictEqual([
      {
        id: "9007199254740993",
        ok: true,
        score: 1.5,
        at: new Date("2026-01-02T03:04:05Z"),
        payload__tags: ["a"],
        labels: ["x", "y"],
      },
    ]);
  });

  it("upserts merge tables and keeps incremental state between runs", async () => {
    const schema = freshSchema();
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
    const destination = postgres({ connectionString: databaseUrl, schema });

    await datatap({ destination }).run(tickets);
    await datatap({ destination }).run(tickets);

    expect(seen).toStrictEqual([undefined, "2026-01-02T00:00:00Z"]);
    expect(await select(`SELECT id, status FROM "${schema}".tickets ORDER BY id`)).toStrictEqual([
      { id: "1", status: "closed" },
      { id: "2", status: "open" },
    ]);
    expect(
      await select(
        `SELECT table_name, state #>> '{cursor,value}' AS cursor FROM "${schema}"._datatap_state`,
      ),
    ).toStrictEqual([{ table_name: "tickets", cursor: "2026-01-03T00:00:00Z" }]);
  });

  it("deletes marked rows by a composite key, keeping a re-created key", async () => {
    const schema = freshSchema();
    const tap = datatap({ destination: postgres({ connectionString: databaseUrl, schema }) });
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
      await select(
        `SELECT tenant::text AS tenant, slug FROM "${schema}".pages ORDER BY tenant, slug`,
      ),
    ).toStrictEqual([
      { tenant: "9007199254740993", slug: "b" },
      { tenant: "9007199254740994", slug: "a" },
    ]);
  });

  it("adds columns and replaces rows across runs", async () => {
    const schema = freshSchema();
    let run = 0;
    const plans = resource("plans", {
      write: "replace",
      load: () => {
        run += 1;

        return run === 1 ? [{ id: 1 }, { id: 2 }] : [{ id: 3, tier: "pro" }];
      },
    });
    const tap = datatap({ destination: postgres({ connectionString: databaseUrl, schema }) });

    await tap.run(plans);
    await tap.run(plans);

    expect(await select(`SELECT id, tier FROM "${schema}".plans`)).toStrictEqual([
      { id: "3", tier: "pro" },
    ]);
  });

  it("rolls back the table, its schema change and the state when a resource fails", async () => {
    const schema = freshSchema();
    const broken = resource("broken", {
      async *load() {
        yield { id: 1 };
        throw new Error("upstream timeout");
      },
    });

    await expect(
      datatap({ destination: postgres({ connectionString: databaseUrl, schema }) }).run(broken),
    ).rejects.toMatchObject({
      _tag: "RunError",
      message: 'Resource "broken" failed: upstream timeout',
      cause: { _tag: "ExtractError" },
    });
    expect(
      await select(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name",
        [schema],
      ),
    ).toStrictEqual([{ table_name: "_datatap_state" }]);
    expect(await select(`SELECT * FROM "${schema}"._datatap_state`)).toStrictEqual([]);
  });

  it("shortens names longer than 63 characters the same way on every run", async () => {
    const schema = freshSchema();
    const field = "a_very_long_field_name_that_goes_well_beyond_the_postgres_identifier_limit";
    const records = resource("records", {
      write: "merge",
      primaryKey: "id",
      load: () => [{ id: 1, [field]: "first" }],
    });
    const tap = datatap({ destination: postgres({ connectionString: databaseUrl, schema }) });

    await tap.run(records);
    await tap.run(records);

    expect(
      await select(
        "SELECT length(column_name)::int AS length FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'records' ORDER BY ordinal_position",
        [schema],
      ),
    ).toStrictEqual([{ length: 16 }, { length: 2 }, { length: 63 }]);
    expect(await select(`SELECT count(*)::int AS rows FROM "${schema}".records`)).toStrictEqual([
      { rows: 1 },
    ]);
  });

  it("names a lost column by its own long name, not the shortened one", async () => {
    const schema = freshSchema();
    const field = "a_very_long_field_name_that_goes_well_beyond_the_postgres_identifier_limit";
    const records = resource("records", {
      write: "merge",
      primaryKey: "id",
      load: () => [{ id: 1, [field]: "first" }],
    });
    const tap = datatap({ destination: postgres({ connectionString: databaseUrl, schema }) });

    await tap.run(records);

    await select(`ALTER TABLE "${schema}".records DROP COLUMN "${identifier(field)}"`);

    await expect(tap.run(records)).rejects.toThrow(field);
  });

  it("answers absent, not an error, when the schema it works in is gone", async () => {
    const schema = freshSchema();
    const connection = await postgres({ pool, schema }).connect();

    await select(`DROP SCHEMA "${schema}" CASCADE`);

    expect(
      await connection.observe(
        {
          name: "records",
          writeDisposition: "append",
          columns: [{ name: "id", type: "bigint", primaryKey: false }],
        },
        new AbortController().signal,
      ),
    ).toStrictEqual({ kind: "absent" });

    await connection.close();
  });

  it("leaves a pool you pass in open", async () => {
    const schema = freshSchema();

    await datatap({ destination: postgres({ pool, schema }) }).run(
      resource("rows", { load: () => [{ id: 1 }] }),
    );

    expect(await select(`SELECT id FROM "${schema}".rows`)).toStrictEqual([{ id: "1" }]);
  });

  it("rolls back on a pool you pass in before the connection is reused", async () => {
    const schema = freshSchema();
    const single = new Pool({ connectionString: databaseUrl, max: 1 });

    await expect(
      datatap({ destination: postgres({ pool: single, schema }) }).run(
        resource("broken", {
          async *load() {
            yield { id: 1 };
            throw new Error("upstream timeout");
          },
        }),
      ),
    ).rejects.toMatchObject({ _tag: "RunError" });

    const tables = await single.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'broken'",
      [schema],
    );
    await single.end();

    expect(tables.rows).toStrictEqual([]);
  });
});
