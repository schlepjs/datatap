import { datatap, resource, RunError } from "@datatap/core";
import { createTable } from "@datatap/sql";
import { describeDestinationContract } from "@datatap/testing";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect, Predicate, Schema } from "effect";
import { createPool } from "mysql2/promise";
import type { Pool } from "mysql2/promise";
import { inject } from "vite-plus/test";

import { mysqlDialect } from "./dialect.ts";
import { statuses } from "./locks.test-utils.ts";
import { mysql } from "./mysql.ts";
import {
  freshName,
  quoted,
  readbackPool,
  readStateTables,
  readTableRows,
  readTimestampColumn,
  select,
  withPool,
} from "./readback.test-utils.ts";

const mysqlUrl = inject("mysqlUrl");

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const LOST_CONNECTION: ReadonlySet<unknown> = new Set([
  "PROTOCOL_CONNECTION_LOST",
  "ECONNRESET",
  "EPIPE",
]);

const inDatabase = (uri: string, database: string) => {
  const url = new URL(uri);

  url.pathname = `/${database}`;

  return url.toString();
};

describe("mysql conformance", () => {
  let pool: Pool | undefined;

  beforeAll(() => {
    pool = readbackPool(mysqlUrl);
  });

  afterAll(async () => {
    await pool?.end();
  });

  const requirePool = () => {
    if (pool === undefined) {
      throw new Error("MySQL test pool was not initialized.");
    }

    return pool;
  };

  describeDestinationContract({
    name: "mysql",
    supportsMerge: true,
    supportsDelete: true,
    supportsDrift: true,
    supportsHandEdits: true,
    runs: { differential: 15, text: 20, int64: 20, timestamp: 40, drift: 10 },
    create: async () => {
      const shared = requirePool();
      const database = freshName("contract");

      return {
        destination: mysql({ uri: mysqlUrl, database }),
        readRows: (table) => readTableRows(shared, database, table),
        readStateTables: () => readStateTables(shared, database),
        readTimestampColumn: (table, column) =>
          readTimestampColumn(shared, database, table, column),
        dropTable: async (table) => {
          await shared.query(`DROP TABLE ${quoted(database)}.${quoted(table)}`);
        },
        dropState: async (table) => {
          await shared.query(
            `DELETE FROM ${quoted(database)}.\`_datatap_state\` WHERE table_name = ?`,
            [table],
          );
        },
        createTable: async (table, columns, primaryKey) => {
          await shared.query(`CREATE DATABASE IF NOT EXISTS ${quoted(database)}`);
          await shared.query(
            createTable(mysqlDialect(database), {
              name: table,
              writeDisposition: primaryKey.length > 0 ? "merge" : "append",
              columns: columns.map((name) => ({
                name,
                type: "bigint",
                primaryKey: primaryKey.includes(name),
              })),
            }).sql,
          );
        },
        dropColumn: async (table, column) => {
          await shared.query(
            `ALTER TABLE ${quoted(database)}.${quoted(table)} DROP COLUMN ${quoted(column)}`,
          );
        },
      };
    },
  });
});

const Table = Schema.Literals(["a", "b", "c"]);

const Starts = Schema.Array(
  Schema.Array(Table).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
).check(Schema.isMinLength(2), Schema.isMaxLength(8));

describe("runs that start together on a fresh MySQL database", () => {
  it.effect.prop(
    "all connect and load every table they list, however many start",
    [Starts],
    ([starts]) =>
      Effect.promise(async () => {
        const database = freshName("setup");
        const outcomes = await Promise.all(
          starts.map((tables) =>
            statuses(
              datatap({ destination: mysql({ uri: mysqlUrl, database }) }).run(
                tables.map((table) => resource(table, { load: () => [{ id: 1 }] })),
              ),
            ),
          ),
        );
        const counts = await withPool(mysqlUrl, async (admin) => {
          const totals = await Promise.all(
            [...new Set(starts.flat())].map(async (table) => {
              const [row] = await select(
                admin,
                `SELECT COUNT(*) AS n FROM ${quoted(database)}.${quoted(table)}`,
              );

              return [table, Number(row?.["n"])] as const;
            }),
          );

          return Object.fromEntries(totals);
        });
        const listed = starts.flat();

        expect({ outcomes, counts }).toStrictEqual({
          outcomes: starts.map((tables) => tables.map((table) => [table, "loaded"])),
          counts: Object.fromEntries(
            [...new Set(listed)].map((table) => [
              table,
              listed.filter((entry) => entry === table).length,
            ]),
          ),
        });
      }),
    { arbitrary: { runs: 12 } },
  );
});

const Drop = Schema.Struct({
  records: intBetween(1, 4),
  dropBefore: intBetween(0, 3),
  batchSize: intBetween(1, 2),
});

describe("a MySQL connection the server ends during a run", () => {
  it.effect.prop(
    "fails the run as transient with a lost connection, whichever record it ends before, and the next run loads",
    [Drop],
    ([drop]) =>
      Effect.promise(async () => {
        const database = freshName("dropped");
        const dropAt = Math.min(drop.dropBefore, drop.records - 1);

        await withPool(mysqlUrl, async (admin) => {
          await admin.query(`CREATE DATABASE ${quoted(database)}`);

          const own = createPool({ uri: inDatabase(mysqlUrl, database), connectionLimit: 1 });

          try {
            const readings = resource("readings", {
              async *load() {
                for (let id = 0; id < drop.records; id += 1) {
                  if (id === dropAt) {
                    const [target] = await select(
                      admin,
                      "SELECT id FROM performance_schema.processlist WHERE db = ?",
                      [database],
                    );

                    await admin.query(`KILL CONNECTION ${String(target?.["id"])}`);
                  }

                  yield { id };
                }
              },
            });
            const tap = datatap({
              destination: mysql({ pool: own, database }),
              batchSize: drop.batchSize,
            });
            const failure = await tap.run(readings).then(
              () => "loaded",
              (error: unknown) =>
                error instanceof RunError
                  ? {
                      kind: error.kind,
                      retryable: error.retryable,
                      lost:
                        Predicate.hasProperty(error.cause.cause, "code") &&
                        LOST_CONNECTION.has(error.cause.cause.code),
                    }
                  : String(error),
            );
            const next = await statuses(tap.run(resource("after", { load: () => [{ id: 1 }] })));

            expect({ failure, next }).toStrictEqual({
              failure: { kind: "transient", retryable: true, lost: true },
              next: [["after", "loaded"]],
            });
          } finally {
            await own.end();
          }
        });
      }),
    { arbitrary: { runs: 10 } },
  );
});
