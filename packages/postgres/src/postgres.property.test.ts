import { datatap, resource, RunError } from "@datatap/core";
import type { Row } from "@datatap/core";
import { createTable } from "@datatap/sql";
import { describeDestinationContract } from "@datatap/testing";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect, Predicate, Schema } from "effect";
import { Pool } from "pg";
import { inject } from "vite-plus/test";

import { postgresDialect } from "./dialect.ts";
import { statuses } from "./locks.test-utils.ts";
import { postgres } from "./postgres.ts";

const databaseUrl = inject("databaseUrl");

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const freshName = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;

const withPool = async <A>(
  options: ConstructorParameters<typeof Pool>[0],
  work: (pool: Pool) => Promise<A>,
) => {
  const pool = new Pool(options);

  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
};

const CellValue = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.BigInt,
  Schema.Boolean,
  Schema.Null,
]);

const RawRow = Schema.Record(Schema.String, CellValue);

const readPostgresRows = async (
  pool: Pool,
  schema: string,
  table: string,
): Promise<ReadonlyArray<Row>> => {
  const { rows: columns } = await pool.query<{
    readonly column_name: string;
    readonly data_type: string;
  }>(
    "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2",
    [schema, table],
  );

  if (columns.length === 0) {
    return [];
  }

  const bigintColumns = new Set(
    columns.filter(({ data_type }) => data_type === "bigint").map(({ column_name }) => column_name),
  );
  const { rows } = await pool.query(`SELECT * FROM "${schema}"."${table}"`);

  return rows.map((raw): Row => {
    const decoded = Schema.decodeUnknownSync(RawRow)(
      Object.fromEntries(
        Object.entries(raw).map(([name, value]) => [
          name,
          Predicate.isDate(value) ? value.toISOString() : value,
        ]),
      ),
    );

    return Object.fromEntries(
      Object.entries(decoded).map(([name, value]) => [
        name,
        bigintColumns.has(name) && typeof value === "string" ? BigInt(value) : value,
      ]),
    );
  });
};

const readPostgresTimestampColumn = async (
  pool: Pool,
  schema: string,
  table: string,
  column: string,
) => {
  const { rows: columns } = await pool.query<{ readonly data_type: string }>(
    "SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3",
    [schema, table, column],
  );
  const isTimestamp = columns[0]?.data_type === "timestamp with time zone";
  const expr = isTimestamp
    ? `(extract(epoch FROM "${column}") * 1000000)::bigint::text`
    : `"${column}"`;
  const { rows: byId } = await pool.query<{ readonly value: string | null }>(
    `SELECT ${expr} AS value FROM "${schema}"."${table}" ORDER BY id`,
  );
  const { rows: ordered } = await pool.query<{ readonly value: string | null }>(
    `SELECT ${expr} AS value FROM "${schema}"."${table}" ORDER BY "${column}" NULLS LAST`,
  );

  return {
    isTimestamp,
    values: byId.map(({ value }) => value),
    orderedValues: ordered.map(({ value }) => value),
  };
};

describe("postgres conformance", () => {
  let pool: Pool | undefined;

  beforeAll(() => {
    pool = new Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    await pool?.end();
  });

  const requirePool = () => {
    if (pool === undefined) {
      throw new Error("Postgres test pool was not initialized.");
    }

    return pool;
  };

  describeDestinationContract({
    name: "postgres",
    supportsMerge: true,
    supportsDelete: true,
    supportsDrift: true,
    supportsHandEdits: true,
    runs: { differential: 15, text: 20, int64: 20, timestamp: 40, drift: 10 },
    create: async () => {
      const shared = requirePool();
      const schema = freshName("contract");

      return {
        destination: postgres({ pool: shared, schema }),
        readRows: (table) => readPostgresRows(shared, schema, table),
        readStateTables: async () => {
          const { rows } = await shared.query<{ readonly table_name: string }>(
            `SELECT table_name FROM "${schema}"."_datatap_state" ORDER BY table_name`,
          );

          return rows.map(({ table_name }) => table_name);
        },
        readTimestampColumn: (table, column) =>
          readPostgresTimestampColumn(shared, schema, table, column),
        dropTable: async (table) => {
          await shared.query(`DROP TABLE "${schema}"."${table}"`);
        },
        dropState: async (table) => {
          await shared.query(`DELETE FROM "${schema}"."_datatap_state" WHERE table_name = $1`, [
            table,
          ]);
        },
        createTable: async (table, columns, primaryKey) => {
          await shared.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
          await shared.query(
            createTable(postgresDialect(schema), {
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
          await shared.query(`ALTER TABLE "${schema}"."${table}" DROP COLUMN "${column}"`);
        },
      };
    },
  });
});

const Table = Schema.Literals(["a", "b", "c"]);

const Starts = Schema.Array(
  Schema.Array(Table).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
).check(Schema.isMinLength(2), Schema.isMaxLength(8));

describe("runs that start together on a fresh Postgres schema", () => {
  it.effect.prop(
    "all connect and load every table they list, however many start",
    [Starts],
    ([starts]) =>
      Effect.promise(async () => {
        const schema = freshName("setup");
        const outcomes = await Promise.all(
          starts.map((tables) =>
            statuses(
              datatap({ destination: postgres({ connectionString: databaseUrl, schema }) }).run(
                tables.map((table) => resource(table, { load: () => [{ id: 1 }] })),
              ),
            ),
          ),
        );
        const counts = await withPool({ connectionString: databaseUrl }, async (pool) => {
          const totals = await Promise.all(
            [...new Set(starts.flat())].map(async (table) => {
              const { rows } = await pool.query<{ readonly n: string }>(
                `SELECT count(*) AS n FROM "${schema}"."${table}"`,
              );

              return [table, Number(rows[0]?.n)] as const;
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

describe("a Postgres connection the server ends during a run", () => {
  it.effect.prop(
    "fails the run as transient with the server's error, whichever record it ends before, and the next run loads",
    [Drop],
    ([drop]) =>
      Effect.promise(async () => {
        const name = freshName("dropped");
        const schema = freshName("dropped");
        const dropAt = Math.min(drop.dropBefore, drop.records - 1);

        await withPool({ connectionString: databaseUrl }, async (admin) =>
          withPool({ connectionString: databaseUrl, application_name: name }, async (own) => {
            const dropped = Promise.withResolvers<void>();

            own.on("acquire", (client) => {
              client.once("end", () => {
                dropped.resolve();
              });
            });

            const readings = resource("readings", {
              async *load() {
                for (let id = 0; id < drop.records; id += 1) {
                  if (id === dropAt) {
                    await admin.query(
                      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1",
                      [name],
                    );
                    await dropped.promise;
                  }

                  yield { id };
                }
              },
            });
            const tap = datatap({
              destination: postgres({ pool: own, schema }),
              batchSize: drop.batchSize,
            });
            const failure = await tap.run(readings).then(
              () => "loaded",
              (error: unknown) =>
                error instanceof RunError
                  ? {
                      kind: error.kind,
                      retryable: error.retryable,
                      code: Predicate.hasProperty(error.cause.cause, "code")
                        ? error.cause.cause.code
                        : undefined,
                    }
                  : String(error),
            );
            const clientsLeft = own.totalCount;
            const next = await statuses(tap.run(resource("after", { load: () => [{ id: 1 }] })));

            expect({ failure, clientsLeft, next }).toStrictEqual({
              failure: { kind: "transient", retryable: true, code: "57P01" },
              clientsLeft: 0,
              next: [["after", "loaded"]],
            });
          }),
        );
      }),
    { arbitrary: { runs: 10 } },
  );
});
