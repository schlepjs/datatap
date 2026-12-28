import { datatap, memory } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { Pool } from "pg";
import { afterAll, beforeAll, inject } from "vite-plus/test";

import { Identity, Op } from "./fold.test-utils.ts";
import { postgresSource } from "./source.ts";

const serverUrl = inject("databaseUrl");

const databaseName = `cdcprop_${crypto.randomUUID().replaceAll("-", "")}`;

const databaseUrl = (() => {
  const url = new URL(serverUrl);

  url.pathname = `/${databaseName}`;

  return url.toString();
})();

let admin: Pool;
let pool: Pool;

beforeAll(async () => {
  admin = new Pool({ connectionString: serverUrl, max: 1 });
  await admin.query(`CREATE DATABASE ${databaseName}`);
  pool = new Pool({ connectionString: databaseUrl, max: 2 });
});

afterAll(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE ${databaseName}`);
  await admin.end();
});

const Step = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("transaction"),
    ops: Schema.Array(Op).check(Schema.isMaxLength(4)),
  }),
  Schema.Struct({ kind: Schema.Literal("run") }),
]);

const Scenario = Schema.Struct({
  steps: Schema.Array(Step).check(Schema.isMaxLength(6)),
  identity: Identity,
  maxChanges: Schema.Literals([1, 4, 10_000]),
});

const STATEMENTS = {
  insert:
    "INSERT INTO {schema}.orders VALUES ($1::bigint, $2) ON CONFLICT (id) DO UPDATE SET v = excluded.v",
  update:
    "UPDATE {schema}.orders SET id = $3::bigint, v = $2 WHERE id = $1::bigint AND ($3::bigint = $1::bigint OR NOT EXISTS (SELECT 1 FROM {schema}.orders WHERE id = $3::bigint))",
  delete: "DELETE FROM {schema}.orders WHERE id = $1::bigint",
  elsewhere: "INSERT INTO {schema}.busy DEFAULT VALUES",
} satisfies Record<Op["kind"], string>;

const valuesOf = (op: Op) => {
  switch (op.kind) {
    case "insert":
      return [op.key, op.value];
    case "update":
      return [op.key, op.value, op.moveTo ?? op.key];
    case "delete":
      return [op.key];
    case "elsewhere":
      return [];
  }
};

const transact = async (schema: string, ops: ReadonlyArray<Op>) => {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    for (const op of ops) {
      await client.query(STATEMENTS[op.kind].replaceAll("{schema}", schema), valuesOf(op));
    }

    await client.query("COMMIT");
  } finally {
    client.release();
  }
};

describe("postgresSource changes", () => {
  it.effect.prop(
    "leave the destination equal to the table after any transactions and runs, and then load nothing",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const id = crypto.randomUUID().replaceAll("-", "").slice(0, 20);
        const schema = `p_${id}`;
        const slot = `slot_${id}`;

        await pool.query(`CREATE SCHEMA ${schema}`);
        await pool.query(`CREATE TABLE ${schema}.orders (id bigint PRIMARY KEY, v text)`);
        await pool.query(`CREATE TABLE ${schema}.busy (id bigserial PRIMARY KEY)`);
        await pool.query(
          `ALTER TABLE ${schema}.orders REPLICA IDENTITY ${scenario.identity.toUpperCase()}`,
        );
        await pool.query(`INSERT INTO ${schema}.orders VALUES (1, 'seed')`);
        await pool.query(`CREATE PUBLICATION pub_${id} FOR TABLE ${schema}.orders, ${schema}.busy`);

        try {
          const destination = memory();
          const tap = datatap({ destination });
          const orders = postgresSource({ connectionString: databaseUrl, schema }).changes(
            "orders",
            { primaryKey: "id", publication: `pub_${id}`, slot, maxChanges: scenario.maxChanges },
          );
          const transactions = scenario.steps.filter((step) => step.kind === "transaction");

          for (const step of scenario.steps) {
            if (step.kind === "transaction") {
              await transact(schema, step.ops);
            } else {
              await tap.run(orders);
            }
          }

          for (let run = 0; run < transactions.length + 2; run += 1) {
            await tap.run(orders);
          }

          const source = await pool.query<{ readonly id: number; readonly v: string }>(
            `SELECT id::int AS id, v FROM ${schema}.orders ORDER BY id`,
          );
          const again = await tap.run(orders);

          expect({
            rows: (destination.tables().length === 0 ? [] : destination.rows("orders"))
              .map((row) => ({ id: row["id"], v: row["v"] }))
              .toSorted((left, right) => Number(left.id) - Number(right.id)),
            again: again.resources[0]?.rowCount,
          }).toStrictEqual({ rows: source.rows, again: 0 });
        } finally {
          await pool.query(
            "SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = $1",
            [slot],
          );
          await pool.query(`DROP PUBLICATION IF EXISTS pub_${id}`);
          await pool.query(`DROP SCHEMA ${schema} CASCADE`);
        }
      }),
    { arbitrary: { runs: 8 }, timeout: 60_000 },
  );
});
