import { describe, expect, it } from "vite-plus/test";

import type { Destination } from "./destination.ts";
import { datatap } from "./datatap.ts";
import { memory } from "./memory.ts";
import { resource } from "./resource.ts";
import type { Resource } from "./resource.ts";
import { RunError } from "./run-error.ts";

const runErrorOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error_: unknown) => error_,
  );

  if (!(error instanceof RunError)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return error;
};

const withoutDelete = (inner: Destination): Destination => ({
  name: "append-only-store",
  connect: async () => {
    const connection = await inner.connect();

    return {
      ...connection,
      begin: async () => {
        const { delete: _unsupported, ...transaction } = await connection.begin();

        return transaction;
      },
    };
  },
});

const failingDelete = (inner: Destination): Destination => ({
  name: "broken-store",
  connect: async () => {
    const connection = await inner.connect();

    return {
      ...connection,
      begin: async () => ({
        ...(await connection.begin()),
        delete: async () => {
          throw new Error("delete refused");
        },
      }),
    };
  },
});

interface Call {
  readonly call: "upsert" | "delete";
  readonly keys: ReadonlyArray<unknown>;
}

const recording = (inner: Destination, calls: Array<Call>): Destination => ({
  name: inner.name,
  connect: async () => {
    const connection = await inner.connect();

    return {
      ...connection,
      begin: async () => {
        const transaction = await connection.begin();

        return {
          ...transaction,
          upsert: async (table, rows) => {
            calls.push({ call: "upsert", keys: rows.map((row) => row["id"]) });
            await transaction.upsert(table, rows);
          },
          delete: async (table, keys) => {
            calls.push({ call: "delete", keys });
            await transaction.delete?.(table, keys);
          },
        };
      },
    };
  },
});

const callsFor = async (orders: ReadonlyArray<Order>, batchSize = 10) => {
  const calls: Array<Call> = [];

  await datatap({ destination: recording(memory(), calls), batchSize }).run(
    resource("orders", {
      write: "merge",
      primaryKey: "id",
      deleted: (order: Order) => order.gone,
      load: () => orders.map((order) => ({ ...order, note: `note ${order.id}` })),
    }),
  );

  return calls;
};

interface Order {
  readonly id: number;
  readonly gone: boolean;
}

describe("a resource with a deleted function", () => {
  it("fails before pulling a record or writing when the destination cannot delete", async () => {
    const inner = memory();
    let pulled = false;
    const orders = resource("orders", {
      write: "merge",
      primaryKey: "id",
      deleted: (order: Order) => order.gone,
      async *load() {
        pulled = true;
        yield { id: 1, gone: false };
      },
    });

    const error = await runErrorOf(datatap({ destination: withoutDelete(inner) }).run(orders));

    expect(error.cause).toMatchObject({
      _tag: "DataError",
      resource: "orders",
      message:
        'Resource "orders" marks records as deleted, but destination "append-only-store" does not support deletes.',
    });
    expect([error.kind, error.retryable, pulled, inner.tables()]).toStrictEqual([
      "data",
      false,
      false,
      [],
    ]);
  });

  it("names the destination operation when a delete fails", async () => {
    const orders = resource("orders", {
      write: "merge",
      primaryKey: "id",
      deleted: (order: Order) => order.gone,
      load: () => [{ id: 1, gone: true }],
    });

    const error = await runErrorOf(datatap({ destination: failingDelete(memory()) }).run(orders));

    expect(error.cause).toMatchObject({
      _tag: "DestinationError",
      destination: "broken-store",
      operation: "delete rows",
      message: "broken-store failed to delete rows: delete refused",
    });
  });

  it("fails the resource as data when the function throws, keeping earlier rows out of the table", async () => {
    const destination = memory();
    const orders = resource("orders", {
      write: "merge",
      primaryKey: "id",
      deleted: (order: Order) => {
        if (order.id === 2) {
          throw new Error("no gone flag");
        }

        return order.gone;
      },
      load: () => [
        { id: 1, gone: false },
        { id: 2, gone: false },
      ],
    });

    const error = await runErrorOf(datatap({ destination }).run(orders));

    expect(error.cause).toMatchObject({
      _tag: "DataError",
      resource: "orders",
      message: 'The deleted function of resource "orders" failed: no gone flag',
    });
    expect(destination.tables()).toStrictEqual([]);
  });

  it("fails the resource as data when the function does not return a boolean", async () => {
    const orders = Object.assign(
      resource("orders", {
        write: "merge",
        primaryKey: "id",
        deleted: (order: Order) => order.gone,
        load: () => [{ id: 1, gone: false }],
      }),
      { deleted: () => undefined },
    );

    const error = await runErrorOf(datatap({ destination: memory() }).run(orders));

    expect(error.cause).toMatchObject({
      _tag: "DataError",
      message:
        'The deleted function of resource "orders" failed: it returned undefined, not a boolean',
    });
  });
});

interface LooseOptions {
  readonly write?: string | undefined;
  readonly deleted?: unknown;
  readonly load?: unknown;
}

interface UntypedResources {
  make(name: string, options: LooseOptions): Resource;
}

const untyped: UntypedResources = { make: resource };

describe("the calls a batch makes", () => {
  it("deletes the deleted keys and then upserts the live rows, each key reduced to its primary key", async () => {
    expect(
      await callsFor([
        { id: 1, gone: false },
        { id: 2, gone: true },
        { id: 3, gone: false },
      ]),
    ).toStrictEqual([
      { call: "delete", keys: [{ id: 2 }] },
      { call: "upsert", keys: [1, 3] },
    ]);
  });

  it("makes no upsert when every record is deleted", async () => {
    expect(
      await callsFor([
        { id: 1, gone: true },
        { id: 2, gone: true },
      ]),
    ).toStrictEqual([{ call: "delete", keys: [{ id: 1 }, { id: 2 }] }]);
  });

  it("makes no delete when no record is deleted", async () => {
    expect(
      await callsFor([
        { id: 1, gone: false },
        { id: 2, gone: false },
      ]),
    ).toStrictEqual([{ call: "upsert", keys: [1, 2] }]);
  });

  it("lets the last record of a key in a batch decide between an upsert and a delete", async () => {
    expect(
      await callsFor([
        { id: 1, gone: false },
        { id: 1, gone: true },
        { id: 2, gone: true },
        { id: 2, gone: false },
      ]),
    ).toStrictEqual([
      { call: "delete", keys: [{ id: 1 }] },
      { call: "upsert", keys: [2] },
    ]);
  });

  it("calls the destination once per batch", async () => {
    expect(
      await callsFor(
        [
          { id: 1, gone: false },
          { id: 1, gone: true },
        ],
        1,
      ),
    ).toStrictEqual([
      { call: "upsert", keys: [1] },
      { call: "delete", keys: [{ id: 1 }] },
    ]);
  });
});

describe("resource", () => {
  it.each(["append", "replace", undefined] as const)("rejects deleted with write: %s", (write) => {
    expect(() => untyped.make("orders", { write, deleted: () => false, load: () => [] })).toThrow(
      `Resource "orders" sets deleted, which needs write: "merge", not "${write ?? "append"}".`,
    );
  });
});
