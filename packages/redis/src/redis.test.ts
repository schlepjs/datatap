import { datatap, DestinationError, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { entry } from "./entry.ts";
import { CommitOutcomeUnknown, StagedRowsExpired, StateConflict } from "./failures.ts";
import { DeleteKeyNeedsNonKeyColumn, InvalidKey, MissingKey } from "./key-failures.ts";
import { redis } from "./redis.ts";
import {
  freshPrefix,
  intercepting,
  messageOf,
  snapshot,
  sharedClient,
} from "./redis.test-utils.ts";
import type { Around } from "./redis.test-utils.ts";
import type { RedisClient } from "./client.ts";
import { commitRound, isCommit, tableOf } from "./transactions.test-utils.ts";

const customers = entry({ key: (row) => ["customer", row["id"]], ttlMs: 3_600_000 });

const orders = entry({ key: (row) => ["customer", row["customer_id"], "order", row["id"]] });

const stateOf = (stored: Awaited<ReturnType<typeof snapshot>>, table: string) =>
  stored.tables[table]?.state ?? null;

describe("redis() as the cache of a database", () => {
  const client = sharedClient();

  it.effect(
    "loads each table under the keys of its entry, replaces a table in full, and reads a row back with the same entry",
    () =>
      Effect.promise(async () => {
        const keyPrefix = freshPrefix("shop");
        const cache = redis({ client, keyPrefix, entries: { customers, orders } });
        const tap = datatap({ destination: cache });
        const load = (orderIds: ReadonlyArray<number>) =>
          tap.run([
            resource("customers", {
              write: "merge",
              primaryKey: "id",
              load: () => [{ id: 42, name: "Ada", tags: ["vip"], spent: 2n ** 60n }],
            }),
            resource("orders", {
              write: "replace",
              primaryKey: "id",
              load: () => orderIds.map((id) => ({ id, customer_id: 42, total: 9.5 })),
            }),
          ]);

        await load([7, 8]);

        const second = await load([8, 9]);
        const stored = await snapshot(client, keyPrefix);
        const read = {
          key: cache.keyOf(orders, { customer_id: 42, id: 9 }),
          customer: await cache.get(customers, { id: 42 }),
          order: await cache.get(orders, { customer_id: 42, id: 9 }),
          removed: await cache.get(orders, { customer_id: 42, id: 7 }),
        };
        const customer = {
          id: 42,
          name: "Ada",
          tags: ["vip"],
          spent: "1152921504606846976",
          _datatap_load_id: second.loadId,
        };
        const order = (id: number) => ({
          id,
          customer_id: 42,
          total: 9.5,
          _datatap_load_id: second.loadId,
        });

        expect({ stored, read }).toStrictEqual({
          stored: {
            rows: {
              "customer:42": customer,
              "customer:42:order:8": order(8),
              "customer:42:order:9": order(9),
            },
            expiring: ["customer:42"],
            tables: {
              customers: {
                version: 2,
                state: stateOf(stored, "customers"),
                keys: ["customer:42"],
              },
              orders: {
                version: 2,
                state: stateOf(stored, "orders"),
                keys: ["customer:42:order:8", "customer:42:order:9"],
              },
            },
            staged: [],
          },
          read: {
            key: `${keyPrefix}:customer:42:order:9`,
            customer,
            order: order(9),
            removed: undefined,
          },
        });
      }),
  );

  it.effect(
    "fails the run as data, with the key rule as the hint, when a key part is missing",
    () =>
      Effect.promise(async () => {
        const keyPrefix = freshPrefix("nokey");
        const cache = redis({ client, keyPrefix, entries: { orders } });
        const failure = await datatap({ destination: cache })
          .run(resource("orders", { primaryKey: "id", load: () => [{ id: 7 }] }))
          .then(
            () => undefined,
            (error: unknown) => (error instanceof Error ? error.cause : error),
          );
        const cause = new InvalidKey({
          message: "A key part is undefined. The parts were [customer, undefined, order, 7].",
        });

        expect({
          failure,
          message: messageOf(failure),
          stored: await snapshot(client, keyPrefix),
        }).toStrictEqual({
          failure: new DestinationError({
            destination: "redis",
            operation: "insert rows",
            message: `redis failed to insert rows: ${cause.message}`,
            kind: "data",
            hint: "A key function must return at least one part, no part may be null or undefined, and the first part must not be _datatap. Build the key only from fields that every row holds.",
            cause,
          }),
          message: `redis failed to insert rows: ${cause.message}`,
          stored: { rows: {}, expiring: [], tables: {}, staged: [] },
        });
      }),
  );

  it.effect(
    "fails the run as data, with the key rule as the hint, when a key function reads a column a delete does not have",
    () =>
      Effect.promise(async () => {
        const keyPrefix = freshPrefix("deletekey");
        const cache = redis({
          client,
          keyPrefix,
          entries: { orders: entry({ key: (row) => ["order", row["id"], row["note"]] }) },
        });
        const failure = await datatap({ destination: cache })
          .run(
            resource("orders", {
              write: "merge",
              primaryKey: "id",
              deleted: (record: { readonly gone: boolean }) => record.gone,
              load: () => [
                { id: 1, gone: false, note: "a" },
                { id: 2, gone: true, note: "b" },
              ],
            }),
          )
          .then(
            () => undefined,
            (error: unknown) => (error instanceof Error ? error.cause : error),
          );
        const cause = new DeleteKeyNeedsNonKeyColumn({
          table: "orders",
          message:
            "The key function of orders reads note, which is not a primary-key column, so a delete cannot tell which key the row was written under.",
        });

        expect({
          failure,
          message: messageOf(failure),
          stored: await snapshot(client, keyPrefix),
        }).toStrictEqual({
          failure: new DestinationError({
            destination: "redis",
            operation: "delete rows",
            message: `redis failed to delete rows: ${cause.message}`,
            kind: "data",
            hint: "A delete knows only the primary-key columns of the row. Make the key function of this table's entry read only the primary-key columns, or stop marking records as deleted.",
            cause,
          }),
          message: `redis failed to delete rows: ${cause.message}`,
          stored: { rows: {}, expiring: [], tables: {}, staged: [] },
        });
      }),
  );

  it.effect("stores a timestamp-shaped string of a text column as it is", () =>
    Effect.promise(async () => {
      const cache = redis({ client, keyPrefix: freshPrefix("text"), entries: { customers } });
      const loaded = await datatap({ destination: cache }).run(
        resource("customers", {
          primaryKey: "id",
          load: () => [
            { id: 1, note: "called" },
            { id: 2, note: "2026-03-01T10:15:30.5+02:00" },
          ],
        }),
      );

      expect(await cache.get(customers, { id: 2 })).toStrictEqual({
        id: 2,
        note: "2026-03-01T10:15:30.5+02:00",
        _datatap_load_id: loaded.loadId,
      });
    }),
  );

  it.each([0, -1, 1.5, Number.NaN])("refuses an entry whose ttlMs is %s", (ttlMs) => {
    expect(() => redis({ client, entries: { customers: entry({ ...customers, ttlMs }) } })).toThrow(
      new TypeError(
        `the ttlMs of the entry for customers must be a whole number of milliseconds above 0, got ${ttlMs}.`,
      ),
    );
  });
});

const untouched: Around = (_args, run) => run();

const FAILED_RUNS: ReadonlyArray<{
  readonly name: string;
  readonly primaryKey: "id" | undefined;
  readonly around: (client: RedisClient, keyPrefix: string) => Around;
  readonly operation: string;
  readonly kind: "transient" | "data";
  readonly hint: string;
  readonly cause: Error;
}> = [
  {
    name: "another run commits the table first",
    primaryKey: "id",
    around: (client, keyPrefix) => async (args, run) => {
      if (isCommit(args)) {
        await commitRound(
          redis({ client, keyPrefix }),
          tableOf("orders", "merge"),
          false,
          [[{ id: 1, v: "theirs" }]],
          "theirs",
        );
      }

      return run();
    },
    operation: "commit",
    kind: "transient",
    hint: "Another run committed the same table while this run was loading it. The rows this run staged were removed. Run again, and do not load one table from two runs at the same time.",
    cause: new StateConflict({
      table: "orders",
      message: "Another run committed version 1 of orders first.",
    }),
  },
  {
    name: "its staged rows are gone at the commit",
    primaryKey: "id",
    around: (client) => async (args, run) => {
      if (isCommit(args)) {
        await client.sendCommand(["DEL", String(args[5])]);
      }

      return run();
    },
    operation: "commit",
    kind: "transient",
    hint: "The rows this run staged were gone before it committed, so nothing was written. Redis removes staged rows one hour after the last batch, and an eviction policy that is not noeviction or volatile can remove them sooner. Run again.",
    cause: new StagedRowsExpired({
      table: "orders",
      message: "The rows staged for orders were gone at the commit.",
    }),
  },
  {
    name: "Redis answers neither the commit nor its resend",
    primaryKey: "id",
    around: () => (args, run) =>
      isCommit(args) ? Promise.reject(new Error("Socket closed unexpectedly")) : run(),
    operation: "commit",
    kind: "transient",
    hint: "Redis did not confirm this commit, so it either landed in full or not at all. The rows and the state agree in both cases. Run again: the next run continues from the state that is stored.",
    cause: new CommitOutcomeUnknown({
      table: "orders",
      message:
        "Redis did not confirm the commit of orders: Error: Socket closed unexpectedly, then Error: Socket closed unexpectedly",
    }),
  },
  {
    name: "its table has no primary key and no entry",
    primaryKey: undefined,
    around: () => untouched,
    operation: "insert rows",
    kind: "data",
    hint: "Redis stores each row under one key. Give the resource a primaryKey, or give redis() an entry for this table whose key function builds the key.",
    cause: new MissingKey({
      table: "orders",
      message: "orders has no primary key and no entry, so its rows have no Redis key.",
    }),
  },
];

describe.each(FAILED_RUNS)(
  "a run into redis() when $name",
  ({ primaryKey, around, operation, kind, hint, cause }) => {
    const client = sharedClient();

    it.effect("fails with the kind and the hint of that failure", () =>
      Effect.promise(async () => {
        const keyPrefix = freshPrefix("failed");
        const cache = redis({ client: intercepting(client, around(client, keyPrefix)), keyPrefix });
        const failure = await datatap({ destination: cache })
          .run(resource("orders", { primaryKey, load: () => [{ id: 7 }] }))
          .then(
            () => undefined,
            (error: unknown) => (error instanceof Error ? error.cause : error),
          );

        expect({ failure, message: messageOf(failure) }).toStrictEqual({
          failure: new DestinationError({
            destination: "redis",
            operation,
            message: `redis failed to ${operation}: ${cause.message}`,
            kind,
            hint,
            cause,
          }),
          message: `redis failed to ${operation}: ${cause.message}`,
        });
      }),
    );
  },
);
