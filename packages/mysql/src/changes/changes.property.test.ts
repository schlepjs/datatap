import { datatap, RunError } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Predicate, Schema } from "effect";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, inject } from "vite-plus/test";

import { mysql } from "../mysql.ts";
import { freshName, quoted, readbackPool, select } from "../readback.test-utils.ts";
import { session, shop } from "./server.test-utils.ts";

const url = inject("mysqlUrl");

let admin: Pool;

beforeAll(() => {
  admin = readbackPool(url);
});

afterAll(async () => {
  await admin.end();
});

const Key = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 6 }));

const Status = Schema.Literals(["new", "paid", "PAID", "sent"]);

const Op = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("insert"), key: Key, status: Status }),
  Schema.Struct({ kind: Schema.Literal("update"), key: Key, status: Status, moveTo: Key }),
  Schema.Struct({ kind: Schema.Literal("delete"), key: Key }),
]);

type Op = typeof Op.Type;

const Writer = Schema.Struct({
  compressed: Schema.Boolean,
  transactions: Schema.Array(
    Schema.Struct({
      ops: Schema.Array(Op).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
      rollback: Schema.Boolean,
    }),
  ).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
});

const Lane = Schema.Array(
  Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30 }))),
).check(Schema.isMinLength(2), Schema.isMaxLength(3));

const Scenario = Schema.Struct({
  writers: Schema.Array(Writer).check(Schema.isMinLength(2), Schema.isMaxLength(3)),
  lanes: Schema.Array(Lane).check(Schema.isMinLength(2), Schema.isMaxLength(2)),
  copiedFirst: Schema.Boolean,
  maxChanges: Schema.Literals([1, 3, 10_000]),
});

const statementOf = (op: Op): [string, ReadonlyArray<number | string>] => {
  switch (op.kind) {
    case "insert":
      return [
        "INSERT INTO orders VALUES (?, ?, 1) ON DUPLICATE KEY UPDATE status = VALUES(status)",
        [op.key, op.status],
      ];
    case "update":
      return [
        "UPDATE IGNORE orders SET id = ?, status = ?, qty = qty + 1 WHERE id = ?",
        [op.moveTo, op.status, op.key],
      ];
    case "delete":
      return ["DELETE FROM orders WHERE id = ?", [op.key]];
  }
};

const isLockFailure = (error: unknown) =>
  Predicate.hasProperty(error, "errno") && (error.errno === 1205 || error.errno === 1213);

const write = (database: string, writer: typeof Writer.Type) =>
  session(admin, async (connection) => {
    await connection.query(`USE ${quoted(database)}`);
    await connection.query(
      `SET SESSION binlog_transaction_compression = ${writer.compressed ? "ON" : "OFF"}`,
    );

    for (const { ops, rollback } of writer.transactions) {
      await connection.beginTransaction();

      try {
        for (const op of ops) {
          const [sql, values] = statementOf(op);

          await connection.query(sql, [...values]);
        }

        await (rollback ? connection.rollback() : connection.commit());
      } catch (error) {
        await connection.rollback();

        if (!isLockFailure(error)) {
          throw error;
        }
      }
    }
  });

const abortAfter = async (controller: AbortController, roundTrips: number): Promise<void> => {
  if (roundTrips === 0) {
    controller.abort();

    return;
  }

  await admin.query("SELECT 1");

  return abortAfter(controller, roundTrips - 1);
};

const unlessCancelled = (error: unknown) => {
  if (!(Schema.is(RunError)(error) && error.kind === "cancelled")) {
    throw error;
  }
};

describe("mysqlSource changes convergence property", () => {
  it.effect.prop(
    "leaves the destination equal to the table after concurrent writers, overlapping runs and crashes",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const orders = await shop(admin, url);
        const copy = freshName("copy");

        await admin.query(`CREATE DATABASE ${quoted(copy)}`);

        const tap = datatap({ destination: mysql({ uri: url, database: copy }), batchSize: 2 });
        const changes = orders.changes({ maxChanges: scenario.maxChanges, pageSize: 2 });

        if (scenario.copiedFirst) {
          await tap.run(changes);
        }

        const lane = async (aborts: typeof Lane.Type) => {
          for (const roundTrips of aborts) {
            const controller = new AbortController();
            const run = tap.run(changes, { signal: controller.signal }).catch(unlessCancelled);

            await Promise.all([
              run,
              roundTrips === null ? undefined : abortAfter(controller, roundTrips),
            ]);
          }
        };

        await Promise.all([
          ...scenario.writers.map((writer) => write(orders.database, writer)),
          ...scenario.lanes.map(lane),
        ]);

        const settle = async (runsLeft: number): Promise<void> => {
          const result = await tap.run(changes);

          if (result.resources[0]?.rowCount === 0 && result.resources[0].deletedCount === 0) {
            return;
          }

          expect(runsLeft).toBeGreaterThan(0);

          return settle(runsLeft - 1);
        };

        await tap.run(changes);
        await settle(40);

        const rowsOf = (database: string) =>
          select(
            admin,
            `SELECT CAST(id AS CHAR) AS id, status, CAST(qty AS CHAR) AS qty FROM ${quoted(database)}.orders ORDER BY CAST(id AS SIGNED)`,
          );

        expect(await rowsOf(copy)).toStrictEqual(await rowsOf(orders.database));

        await admin.query(`DROP DATABASE ${quoted(orders.database)}`);
        await admin.query(`DROP DATABASE ${quoted(copy)}`);
      }),
    { arbitrary: { runs: 4 }, timeout: 60_000 },
  );
});
