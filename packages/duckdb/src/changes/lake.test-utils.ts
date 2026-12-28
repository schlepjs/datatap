import { RunError } from "@datatap/core";
import type { Resource, memory } from "@datatap/core";
import { SqlReadError } from "@datatap/sql";
import type { DuckDBConnection } from "@duckdb/node-api";
import { DuckDBInstance } from "@duckdb/node-api";
import { Effect, Schema } from "effect";
import { join } from "node:path";
import { expect } from "vite-plus/test";

import { temporaryDirectory } from "../duckdb.test-utils.ts";
import { duckdbSource } from "../source.ts";
import type { DuckdbChangesOptions } from "../source.ts";

export const openInstance = (path: string, options?: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.promise(() => DuckDBInstance.create(path, options)),
    (instance) => Effect.sync(() => instance.closeSync()),
  );

export const openConnection = (instance: DuckDBInstance) =>
  Effect.acquireRelease(
    Effect.promise(() => instance.connect()),
    (connection) => Effect.sync(() => connection.closeSync()),
  );

export const lakeOn = Effect.fnUntraced(function* (
  instance: DuckDBInstance,
  setup: ReadonlyArray<string> = [],
) {
  const connection = yield* openConnection(instance);
  const exec = async (...statements: ReadonlyArray<string>) => {
    for (const statement of statements) {
      await connection.run(statement);
    }
  };
  const rows = async (sql: string) => (await connection.runAndReadAll(sql)).getRowObjectsJson();
  const snapshot = async () =>
    Number((await rows("SELECT id FROM ducklake_current_snapshot(current_database())"))[0]?.["id"]);
  const source = duckdbSource({ instance });

  yield* Effect.promise(() =>
    exec(
      "CREATE TABLE orders (id BIGINT, status VARCHAR, qty INTEGER)",
      "INSERT INTO orders VALUES (1, 'new', 1), (2, 'new', 2), (3, 'new', 3)",
      ...setup,
    ),
  );

  return {
    instance,
    source,
    exec,
    rows,
    snapshot,
    changes: (options: Partial<DuckdbChangesOptions> = {}, table = "orders") =>
      source.changes(table, { primaryKey: "id", ...options }),
    expire: (from: number, to: number) =>
      exec(
        `CALL ducklake_expire_snapshots(current_database(), versions => [${Array.from({ length: to - from + 1 }, (_, at) => from + at).join(", ")}])`,
        "CALL ducklake_cleanup_old_files(current_database(), cleanup_all => true)",
      ),
  };
});

export const lake = Effect.fnUntraced(function* (setup: ReadonlyArray<string> = []) {
  const directory = yield* temporaryDirectory;
  const file = join(directory, "meta.ducklake");
  const instance = yield* openInstance(`ducklake:${file}`);

  return { directory, file, ...(yield* lakeOn(instance, setup)) };
});

export const idsAndStatus = (destination: ReturnType<typeof memory>, table = "orders") =>
  destination
    .rows(table)
    .map((row) => [row["id"], row["status"]])
    .toSorted(([left], [right]) => Number(left) - Number(right));

export const INITIAL = [
  [1, "new"],
  [2, "new"],
  [3, "new"],
];

export const runErrorOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error_: unknown) => error_,
  );

  if (!Schema.is(RunError)(error)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return error;
};

export const faultOf = async (run: Promise<unknown>) => {
  const { kind, message, hint } = await runErrorOf(run);

  return { kind, message, hint };
};

export const REFRESH: unknown = expect.stringContaining("fullRefresh: true");

export const loadError = async (resource: Resource, lastValue?: string, resumeFrom?: string) => {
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
    if (Schema.is(SqlReadError)(error)) {
      return error;
    }

    throw error;
  }

  throw new Error("Expected load to fail");
};

export const beforeQuery = (
  instance: DuckDBInstance,
  query: number,
  between: (own: DuckDBConnection) => Promise<void>,
) => {
  const connect = instance.connect.bind(instance);

  return Object.assign(instance, {
    connect: async () => {
      const connection = await connect();
      const read = connection.runAndReadAll.bind(connection);
      let count = 0;

      return Object.assign(connection, {
        runAndReadAll: async (...sent: Parameters<typeof read>) => {
          if (count === query) {
            await between(connection);
          }

          count += 1;

          return read(...sent);
        },
      });
    },
  });
};

export const pausedAfter = (
  resource: Resource,
  pages: number,
  between: () => Promise<void>,
): Resource => ({
  ...resource,
  async *load(context) {
    let count = 0;

    for await (const page of resource.load(context)) {
      yield page;
      count += 1;

      if (count === pages) {
        await between();
      }
    }
  },
});
