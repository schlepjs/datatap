import { DescribedError } from "@datatap/core";
import type { TableSchema } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { entry } from "./entry.ts";
import { StagedRowsExpired } from "./failures.ts";
import { DeleteKeyNeedsNonKeyColumn, InvalidKey, MissingKey } from "./key-failures.ts";
import { redis } from "./redis.ts";
import {
  freshPrefix,
  intercepting,
  messageOf,
  snapshot,
  sharedClient,
} from "./redis.test-utils.ts";
import {
  commitRound,
  deleteIds,
  settled,
  signal,
  stageWrites,
  tableOf,
} from "./transactions.test-utils.ts";

const items = tableOf("items", "merge");

const byId = entry({ key: (row) => ["item", row["id"]] });

describe("a Redis transaction's lifecycle", () => {
  const client = sharedClient();

  it.effect("fails and writes nothing when its staged rows are gone between two batches", () =>
    Effect.promise(async () => {
      const keyPrefix = freshPrefix("expired");
      const destination = redis({ client, keyPrefix });

      await commitRound(destination, items, false, [[{ id: 1, v: "kept" }]], "seed");

      const connection = await destination.connect();
      const transaction = await connection.begin();

      await transaction.claim("items", signal);
      await transaction.upsert(items, [{ id: 1, v: "lost" }]);

      const stages = await client.sendCommand(["KEYS", `${keyPrefix}:_datatap:stage:*`]);

      await client.sendCommand(["DEL", String(stages)]);
      await transaction.upsert(items, [{ id: 2, v: "late" }]);
      await transaction.writeState("items", "next");

      const reported = await settled(transaction.commit(signal));

      await connection.close();

      expect({ reported, stored: await snapshot(client, keyPrefix) }).toStrictEqual({
        reported: new StagedRowsExpired({
          table: "items",
          message: "The rows staged for items were gone at the commit.",
        }),
        stored: {
          rows: { "items:1": { id: 1, v: "kept" } },
          expiring: [],
          tables: { items: { version: 1, state: "seed", keys: ["items:1"] } },
          staged: [],
        },
      });
    }),
  );

  it.effect(
    "gives each key of a table with a ttlMs an expiry, and forgets the keys that expired at the next commit",
    () =>
      Effect.promise(async () => {
        const keyPrefix = freshPrefix("ttl");
        const destination = redis({
          client,
          keyPrefix,
          entries: { items: entry({ ...byId, ttlMs: 3_600_000 }) },
        });

        await commitRound(
          destination,
          items,
          false,
          [
            [
              { id: 1, v: "a" },
              { id: 2, v: "b" },
            ],
          ],
          "seed",
        );

        const fresh = await snapshot(client, keyPrefix);

        await client.sendCommand(["DEL", `${keyPrefix}:item:1`]);
        await client.sendCommand([
          "ZADD",
          `${keyPrefix}:_datatap:keys:items`,
          "1",
          `${keyPrefix}:item:1`,
        ]);
        await commitRound(destination, items, true, [[{ id: 3, v: "c" }]], "next");

        expect({ fresh, later: await snapshot(client, keyPrefix) }).toStrictEqual({
          fresh: {
            rows: { "item:1": { id: 1, v: "a" }, "item:2": { id: 2, v: "b" } },
            expiring: ["item:1", "item:2"],
            tables: { items: { version: 1, state: "seed", keys: ["item:1", "item:2"] } },
            staged: [],
          },
          later: {
            rows: { "item:2": { id: 2, v: "b" }, "item:3": { id: 3, v: "c" } },
            expiring: ["item:2", "item:3"],
            tables: { items: { version: 2, state: "next", keys: ["item:2", "item:3"] } },
            staged: [],
          },
        });
      }),
  );

  it.effect("removes the expiry of a key that a table without a ttlMs writes again", () =>
    Effect.promise(async () => {
      const keyPrefix = freshPrefix("persist");
      await commitRound(
        redis({ client, keyPrefix, entries: { items: entry({ ...byId, ttlMs: 3_600_000 }) } }),
        items,
        false,
        [[{ id: 1, v: "a" }]],
        "seed",
      );
      await commitRound(
        redis({ client, keyPrefix, entries: { items: byId } }),
        items,
        true,
        [[{ id: 1, v: "b" }]],
        "next",
      );

      expect(await snapshot(client, keyPrefix)).toStrictEqual({
        rows: { "item:1": { id: 1, v: "b" } },
        expiring: [],
        tables: { items: { version: 2, state: "next", keys: ["item:1"] } },
        staged: [],
      });
    }),
  );

  it.effect(
    "stages a deletion beside the rows, removes nothing until it commits, and leaves the row at a rollback",
    () =>
      Effect.promise(async () => {
        const keyPrefix = freshPrefix("tombstone");
        const destination = redis({ client, keyPrefix });

        await commitRound(destination, items, false, [[{ id: 1, v: "kept" }]], "seed");

        const connection = await destination.connect();
        const transaction = await stageWrites(
          connection,
          items,
          true,
          [[{ id: 2, v: "new" }]],
          "next",
          [1],
        );
        const before = await snapshot(client, keyPrefix);

        await transaction.rollback();
        await connection.close();

        const committed = {
          rows: { "items:1": { id: 1, v: "kept" } },
          expiring: [],
          tables: { items: { version: 1, state: "seed", keys: ["items:1"] } },
        };

        expect({ before, after: await snapshot(client, keyPrefix) }).toStrictEqual({
          before: { ...committed, staged: [{ "items:1": null, "items:2": { id: 2, v: "new" } }] },
          after: { ...committed, staged: [] },
        });
      }),
  );

  it.effect("fails and keeps the row when the staged deletion is gone between two batches", () =>
    Effect.promise(async () => {
      const keyPrefix = freshPrefix("tombstone-expired");
      const destination = redis({ client, keyPrefix });

      await commitRound(destination, items, false, [[{ id: 1, v: "kept" }]], "seed");

      const connection = await destination.connect();
      const transaction = await connection.begin();

      await transaction.claim("items", signal);
      await deleteIds(transaction, items, [1]);

      const stages = await client.sendCommand(["KEYS", `${keyPrefix}:_datatap:stage:*`]);

      await client.sendCommand(["DEL", String(stages)]);
      await deleteIds(transaction, items, [2]);
      await transaction.writeState("items", "next");

      const reported = await settled(transaction.commit(signal));

      await connection.close();

      expect({ reported, stored: await snapshot(client, keyPrefix) }).toStrictEqual({
        reported: new StagedRowsExpired({
          table: "items",
          message: "The rows staged for items were gone at the commit.",
        }),
        stored: {
          rows: { "items:1": { id: 1, v: "kept" } },
          expiring: [],
          tables: { items: { version: 1, state: "seed", keys: ["items:1"] } },
          staged: [],
        },
      });
    }),
  );

  it.effect("removes the row under the key its entry gave it, and the key of an expired row", () =>
    Effect.promise(async () => {
      const keyPrefix = freshPrefix("tombstone-entry");
      const destination = redis({
        client,
        keyPrefix,
        entries: { items: entry({ ...byId, ttlMs: 3_600_000 }) },
      });

      await commitRound(
        destination,
        items,
        false,
        [
          [
            { id: 1, v: "a" },
            { id: 2, v: "b" },
          ],
        ],
        "seed",
      );
      await client.sendCommand(["DEL", `${keyPrefix}:item:2`]);

      const connection = await destination.connect();
      const transaction = await stageWrites(connection, items, true, [], "next", [1, 2, 3]);

      await transaction.commit(signal);
      await connection.close();

      expect(await snapshot(client, keyPrefix)).toStrictEqual({
        rows: {},
        expiring: [],
        tables: { items: { version: 2, state: "next", keys: [] } },
        staged: [],
      });
    }),
  );

  it.effect("sends no command to commit or roll back a transaction that holds no claim", () =>
    Effect.promise(async () => {
      const sent: Array<ReadonlyArray<string>> = [];
      const connection = await redis({
        client: intercepting(client, (args, run) => {
          sent.push(args);

          return run();
        }),
        keyPrefix: freshPrefix("unclaimed"),
      }).connect();
      const unclaimed = await connection.begin();
      const ended = await connection.begin();

      await unclaimed.commit(signal);
      await unclaimed.rollback();
      await ended.claim("items", signal);
      await ended.rollback();
      await ended.rollback();
      await ended.commit(signal);
      await connection.close();

      expect(sent.map(([name]) => name)).toStrictEqual(["HMGET", "UNLINK"]);
    }),
  );

  it.effect("claims one table, once, and writes only after the claim", () =>
    Effect.promise(async () => {
      const connection = await redis({ client, keyPrefix: freshPrefix("claim") }).connect();
      const unclaimed = await connection.begin();
      const claimed = await connection.begin();

      await claimed.claim("items", signal);

      const reported = [
        await settled(unclaimed.insert(items, [{ id: 1, v: "a" }])),
        await settled(claimed.claim("items", signal)),
      ];

      await claimed.rollback();
      await connection.close();

      expect(reported).toStrictEqual([
        new DescribedError({
          message: "A Redis transaction writes only after it claims its table.",
        }),
        new DescribedError({ message: "A Redis transaction claims one table, once." }),
      ]);
    }),
  );
});

const keyless: TableSchema = {
  name: "events",
  writeDisposition: "append",
  columns: [{ name: "id", type: "bigint", primaryKey: false }],
};

const REJECTED_KEYS = [
  {
    name: "a table with no primary key and no entry",
    table: keyless,
    entries: {},
    failure: new MissingKey({
      table: "events",
      message: "events has no primary key and no entry, so its rows have no Redis key.",
    }),
  },
  {
    name: "a key part that is null",
    table: items,
    entries: { items: entry({ key: (row) => ["item", row["missing"] ?? null] }) },
    failure: new InvalidKey({ message: "A key part is null. The parts were [item, null]." }),
  },
  {
    name: "a key part that is undefined",
    table: items,
    entries: { items: entry({ key: (row) => ["item", row["missing"]] }) },
    failure: new InvalidKey({
      message: "A key part is undefined. The parts were [item, undefined].",
    }),
  },
  {
    name: "a key that starts with _datatap",
    table: items,
    entries: { items: entry({ key: (row) => ["_datatap", row["id"]] }) },
    failure: new InvalidKey({
      message: "A key starts with _datatap, which datatap keeps for its own keys.",
    }),
  },
  {
    name: "a key with no parts",
    table: items,
    entries: { items: entry({ key: () => [] }) },
    failure: new InvalidKey({ message: "A key has no parts." }),
  },
];

describe.each(REJECTED_KEYS)("a batch with $name", ({ table, entries, failure }) => {
  const client = sharedClient();

  it.effect("fails as data and stages nothing", () =>
    Effect.promise(async () => {
      const keyPrefix = freshPrefix("key");
      const connection = await redis({ client, keyPrefix, entries }).connect();
      const reported = await settled(
        stageWrites(connection, table, false, [[{ id: 1, v: "a" }]], "s"),
      );

      await connection.close();

      expect({
        reported,
        message: messageOf(reported),
        kind: failure.kind,
        stored: await snapshot(client, keyPrefix),
      }).toStrictEqual({
        reported: failure,
        message: failure.message,
        kind: "data",
        stored: { rows: {}, expiring: [], tables: {}, staged: [] },
      });
    }),
  );
});

describe("a deletion under an entry whose key function reads a column outside the primary key", () => {
  const client = sharedClient();

  it.effect("writes the row, fails as data on the deletion, and stages no tombstone", () =>
    Effect.promise(async () => {
      const keyPrefix = freshPrefix("tombstone-key");
      const connection = await redis({
        client,
        keyPrefix,
        entries: { items: entry({ key: (row) => ["item", row["id"], row["v"]] }) },
      }).connect();
      const transaction = await connection.begin();

      await transaction.claim("items", signal);
      await transaction.upsert(items, [{ id: 1, v: "a" }]);

      const reported = await settled(deleteIds(transaction, items, [1]));
      const failure = new DeleteKeyNeedsNonKeyColumn({
        table: "items",
        message:
          "The key function of items reads v, which is not a primary-key column, so a delete cannot tell which key the row was written under.",
      });

      await transaction.rollback();
      await connection.close();

      expect({ reported, message: messageOf(reported), kind: failure.kind }).toStrictEqual({
        reported: failure,
        message: failure.message,
        kind: "data",
      });
      expect(await snapshot(client, keyPrefix)).toStrictEqual({
        rows: {},
        expiring: [],
        tables: {},
        staged: [],
      });
    }),
  );
});
