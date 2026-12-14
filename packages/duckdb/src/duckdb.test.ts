import { datatap, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { join } from "node:path";

import { duckdb } from "./duckdb.ts";
import {
  fileDatabase,
  memoryDatabase,
  select,
  selectInOtherProcess,
  temporaryDirectory,
} from "./duckdb.test-utils.ts";

describe("duckdb destination", () => {
  it.effect("creates tables with native column types and writes typed rows", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const events = resource("events", {
        load: () => [
          {
            id: 9_007_199_254_740_993n,
            title: "Deploy",
            ok: true,
            score: 1.5,
            at: "2026-01-02T03:04:05.123456Z",
            payload: { tags: ["a"] },
            labels: ["x", "y"],
          },
        ],
      });

      yield* Effect.promise(() => datatap({ destination: duckdb({ instance }) }).run(events));

      expect(
        yield* Effect.promise(() =>
          select(
            connection,
            "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'events' ORDER BY ordinal_position",
          ),
        ),
      ).toStrictEqual([
        { column_name: "_datatap_load_id", data_type: "VARCHAR" },
        { column_name: "id", data_type: "BIGINT" },
        { column_name: "title", data_type: "VARCHAR" },
        { column_name: "ok", data_type: "BOOLEAN" },
        { column_name: "score", data_type: "DOUBLE" },
        { column_name: "at", data_type: "TIMESTAMP WITH TIME ZONE" },
        { column_name: "payload__tags", data_type: "JSON" },
        { column_name: "labels", data_type: "JSON" },
      ]);
      expect(
        yield* Effect.promise(() =>
          select(
            connection,
            'SELECT id, ok, score, epoch_us("at") AS at_us, CAST(payload__tags AS TEXT) AS tags, CAST(labels AS TEXT) AS labels FROM events',
          ),
        ),
      ).toStrictEqual([
        {
          id: "9007199254740993",
          ok: true,
          score: 1.5,
          at_us: "1767323045123456",
          tags: '["a"]',
          labels: '["x","y"]',
        },
      ]);
    }),
  );

  it.effect("deletes marked rows by a composite key, keeping a re-created key", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const tap = datatap({ destination: duckdb({ instance }) });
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

      yield* Effect.promise(() => tap.run(pages));
      const second = yield* Effect.promise(() => tap.run(pages));

      expect(second.resources[0]?.deletedCount).toBe(3);
      expect(
        yield* Effect.promise(() =>
          select(
            connection,
            "SELECT CAST(tenant AS VARCHAR) AS tenant, slug FROM pages ORDER BY tenant, slug",
          ),
        ),
      ).toStrictEqual([
        { tenant: "9007199254740993", slug: "b" },
        { tenant: "9007199254740994", slug: "a" },
      ]);
    }),
  );

  it.effect("rejects a NULL primary key in merge tables", () =>
    Effect.gen(function* () {
      const { instance, connection } = yield* memoryDatabase;
      const tags = resource("tags", {
        write: "merge",
        primaryKey: "slug",
        load: () => [{ slug: "a" }],
      });

      yield* Effect.promise(() => datatap({ destination: duckdb({ instance }) }).run(tags));

      yield* Effect.promise(() =>
        expect(connection.run("INSERT INTO tags (slug) VALUES (NULL)")).rejects.toThrow(
          /NOT NULL constraint failed: tags\.slug/,
        ),
      );
    }),
  );
});

describe("duckdb destination with a file path", () => {
  it.effect("stores data in the file across runs and destinations", () =>
    Effect.gen(function* () {
      const { path, connection } = yield* fileDatabase;
      const rows = resource("rows", { load: () => [{ id: 1 }] });

      yield* Effect.promise(() => datatap({ destination: duckdb({ path }) }).run(rows));
      yield* Effect.promise(() => datatap({ destination: duckdb({ path }) }).run(rows));

      expect(yield* Effect.promise(() => select(connection, "SELECT id FROM rows"))).toStrictEqual([
        { id: "1" },
        { id: "1" },
      ]);
      expect(
        yield* Effect.promise(() => select(connection, "SELECT table_name FROM _datatap_state")),
      ).toStrictEqual([{ table_name: "rows" }]);
    }),
  );

  it.effect("lets another process open the file once the run resolves", () =>
    Effect.gen(function* () {
      const path = join(yield* temporaryDirectory, "freed.duckdb");

      yield* Effect.promise(() =>
        datatap({ destination: duckdb({ path }) }).run(
          resource("rows", { load: () => [{ id: 1 }] }),
        ),
      );

      expect(yield* selectInOtherProcess(path, "SELECT id FROM rows")).toStrictEqual([{ id: "1" }]);
    }),
  );
});
