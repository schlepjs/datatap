import { datatap, memory } from "@datatap/core";
import type { Destination } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import { duckdb } from "../duckdb.ts";
import { lake, openConnection, openInstance, pausedAfter, runErrorOf } from "./lake.test-utils.ts";

const Key = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 }));

const Op = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("insert"), key: Key }),
  Schema.Struct({ kind: Schema.Literal("update"), key: Key, moveTo: Key }),
  Schema.Struct({ kind: Schema.Literal("delete"), key: Key }),
]);

const Writes = Schema.Array(
  Schema.Array(Op).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
).check(Schema.isMinLength(1), Schema.isMaxLength(2));

const Maintenance = Schema.Literals([
  "ducklake_merge_adjacent_files(current_database())",
  "ducklake_rewrite_data_files(current_database(), delete_threshold => 0)",
  "ducklake_flush_inlined_data(current_database())",
  "ducklake_cleanup_old_files(current_database(), cleanup_all => true)",
  "expire read",
  "expire unread",
]);

const Step = Schema.Struct({
  writes: Writes,
  maintenance: Maintenance,
  run: Schema.Literals(["whole", "crash", "overlap", "none"]),
  pages: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
  during: Writes,
});

const Scenario = Schema.Struct({
  steps: Schema.Array(Step).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
  copiedFirst: Schema.Boolean,
  inlined: Schema.Boolean,
  maxChanges: Schema.Literals([1, 3, 10_000]),
  destination: Schema.Literals(["memory", "duckdb"]),
});

type Lake = Effect.Success<ReturnType<typeof lake>>;

const statementOf = (writer: number, op: typeof Op.Type) => {
  const key = writer * 10 + op.key;

  switch (op.kind) {
    case "insert":
      return `INSERT INTO orders SELECT ${key}, 'new', 1 WHERE NOT EXISTS (SELECT 1 FROM orders WHERE id = ${key})`;
    case "update": {
      const moveTo = writer * 10 + op.moveTo;

      return `UPDATE orders SET id = ${moveTo}, qty = qty + 1, status = 'moved' WHERE id = ${key} AND (${moveTo} = ${key} OR NOT EXISTS (SELECT 1 FROM orders WHERE id = ${moveTo}))`;
    }
    case "delete":
      return `DELETE FROM orders WHERE id = ${key}`;
  }
};

const write = async (orders: Lake, writes: typeof Writes.Type) => {
  await Promise.all(
    writes.map(async (ops, writer) => {
      const connection = await orders.instance.connect();
      const attempt = async (left: number): Promise<void> => {
        try {
          await connection.run("BEGIN");

          for (const op of ops) {
            await connection.run(statementOf(writer, op));
          }

          await connection.run("COMMIT");
        } catch (error) {
          await connection.run("ROLLBACK").catch(() => undefined);

          if (left === 0 || !String(error).includes("onflict")) {
            throw error;
          }

          await attempt(left - 1);
        }
      };

      try {
        await attempt(10);
      } finally {
        connection.closeSync();
      }
    }),
  );
};

const snapshotsOf = async (orders: Lake) =>
  (await orders.rows("SELECT snapshot_id AS id FROM ducklake_snapshots(current_database())")).map(
    (row) => Number(row["id"]),
  );

const positionIn = async (destination: Destination) => {
  const connection = await destination.connect();
  const state = await connection.readState("orders", new AbortController().signal);

  await connection.close();

  const positions = [...(state ?? "").matchAll(/(\d{20})\|/g)].map(([, id]) => Number(id));

  return positions.length === 0 ? undefined : Math.min(...positions);
};

const missesSnapshots = async (orders: Lake, destination: Destination) => {
  const position = await positionIn(destination);

  if (position === undefined) {
    return false;
  }

  const kept = new Set(await snapshotsOf(orders));

  for (let id = position; id <= (await orders.snapshot()); id += 1) {
    if (!kept.has(id)) {
      return true;
    }
  }

  return false;
};

const maintain = async (
  orders: Lake,
  destination: Destination,
  maintenance: typeof Maintenance.Type,
) => {
  if (maintenance === "expire read" || maintenance === "expire unread") {
    const position = await positionIn(destination);
    const current = await orders.snapshot();
    const expired = (await snapshotsOf(orders)).filter(
      (id) =>
        position !== undefined &&
        (maintenance === "expire read" ? id < position : id > position && id < current),
    );

    if (expired.length > 0) {
      await orders.exec(
        `CALL ducklake_expire_snapshots(current_database(), versions => [${expired.join(", ")}])`,
      );
    }

    return;
  }

  await orders.exec(`CALL ${maintenance}`);
};

const unlessCrashed = (error: unknown) => {
  if (!String(error).includes("crash")) {
    throw error;
  }
};

const followed = Effect.fnUntraced(function* (kind: (typeof Scenario.Type)["destination"]) {
  if (kind === "memory") {
    const destination = memory();

    return {
      destination,
      rows: async () =>
        destination
          .rows("orders")
          .map((row) => [row["id"], row["status"], row["qty"]].map(String).join(" "))
          .toSorted((left, right) => left.localeCompare(right)),
    };
  }

  const instance = yield* openInstance(":memory:");
  const connection = yield* openConnection(instance);

  return {
    destination: duckdb({ instance }),
    rows: async () =>
      (await connection.runAndReadAll("SELECT id, status, qty FROM orders"))
        .getRowsJson()
        .map((row) => row.map(String).join(" "))
        .toSorted((left, right) => left.localeCompare(right)),
  };
});

describe("duckdbSource changes convergence property", () => {
  it.effect.prop(
    "follows writers, overlapping runs, crashes and maintenance, or fails when an unread snapshot expired",
    [Scenario],
    ([scenario]) =>
      Effect.gen(function* () {
        const orders = yield* lake(
          scenario.inlined
            ? []
            : ["CALL ducklake_set_option(current_database(), 'data_inlining_row_limit', 0)"],
        );
        const copy = yield* followed(scenario.destination);

        yield* Effect.promise(async () => {
          const tap = datatap({ destination: copy.destination, batchSize: 2 });
          const changes = orders.changes({ maxChanges: scenario.maxChanges, pageSize: 2 });

          const faults: Array<string> = [];
          const refreshAfterExpiry = async () => {
            if (await missesSnapshots(orders, copy.destination)) {
              faults.push((await runErrorOf(tap.run(changes))).message);
              await tap.run(changes, { fullRefresh: true });
            }
          };

          if (scenario.copiedFirst) {
            await tap.run(changes);
          }

          for (const step of scenario.steps) {
            await write(orders, step.writes);
            await maintain(orders, copy.destination, step.maintenance);

            if (step.run !== "none") {
              await refreshAfterExpiry();
            }

            const paused = pausedAfter(changes, step.pages, () =>
              step.run === "crash"
                ? Promise.reject(new Error("crash"))
                : write(orders, step.during),
            );

            if (step.run === "overlap" && scenario.destination === "duckdb") {
              await Promise.all([tap.run(paused), tap.run(changes)]);
            } else if (step.run !== "none") {
              await tap.run(paused).catch(unlessCrashed);
            }
          }

          const settle = async (runsLeft: number): Promise<void> => {
            const [result] = (await tap.run(changes)).resources;

            if (result?.rowCount === 0 && result.deletedCount === 0) {
              return;
            }

            expect(runsLeft).toBeGreaterThan(0);

            return settle(runsLeft - 1);
          };

          await refreshAfterExpiry();
          await tap.run(changes);
          await settle(60);

          expect(faults.filter((message) => !message.includes("has expired"))).toStrictEqual([]);
          expect(await copy.rows()).toStrictEqual(
            (await orders.rows("SELECT id, status, qty FROM orders"))
              .map((row) => [row["id"], row["status"], row["qty"]].map(String).join(" "))
              .toSorted((left, right) => left.localeCompare(right)),
          );
        });
      }),
    { arbitrary: { runs: 3 }, timeout: 60_000 },
  );
});
