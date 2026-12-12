import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import type { FailureClassification } from "./failure.ts";
import {
  attempt,
  attemptPromise,
  DriverError,
  fromEffect,
  hasNoRows,
  observeInState,
} from "./internal.ts";
import type { EffectConnection, EffectTransaction } from "./internal.ts";

const transient = (): FailureClassification => ({ kind: "transient" });

const transactionOver = (overrides: Partial<EffectTransaction>): EffectTransaction => ({
  claim: () => Effect.undefined,
  observe: observeInState,
  hasRows: hasNoRows,
  applySchemaChanges: () => Effect.void,
  truncate: () => Effect.void,
  insert: () => Effect.void,
  upsert: () => Effect.void,
  writeState: () => Effect.void,
  commit: Effect.void,
  rollback: Effect.void,
  ...overrides,
});

const connectionOver = (transaction: EffectTransaction): EffectConnection => ({
  readState: (table) => Effect.succeed(`state of ${table}`),
  observe: observeInState,
  begin: Effect.succeed(transaction),
});

const emptyTable = { name: "t", writeDisposition: "merge", columns: [] } as const;

describe("attempt", () => {
  it.effect("returns what the function returns", () =>
    Effect.gen(function* () {
      expect(yield* attempt(() => 7)).toBe(7);
    }),
  );

  it.effect("wraps a throw as a DriverError holding the cause", () =>
    Effect.gen(function* () {
      const cause = new Error("driver crashed");
      const error = yield* Effect.flip(
        attempt(() => {
          throw cause;
        }),
      );

      expect(error).toBeInstanceOf(DriverError);
      expect(error.cause).toBe(cause);
    }),
  );

  it.effect("wraps a rejected promise as a DriverError holding the cause", () =>
    Effect.gen(function* () {
      const cause = new Error("driver rejected");
      const error = yield* Effect.flip(attemptPromise(() => Promise.reject(cause)));

      expect(error).toBeInstanceOf(DriverError);
      expect(error.cause).toBe(cause);
    }),
  );
});

describe("the answers of a destination that cannot look at its table", () => {
  it.effect("trusts the state and holds no rows", () =>
    Effect.gen(function* () {
      expect(yield* observeInState(emptyTable)).toStrictEqual({ kind: "in-state" });
      expect(yield* hasNoRows("t")).toBe(false);
    }),
  );
});

describe("fromEffect", () => {
  it.effect("forwards a transaction's delete, bound to the transaction", () =>
    Effect.gen(function* () {
      const deleted: Array<unknown> = [];
      const destination = fromEffect(
        "deleting",
        Effect.succeed(
          connectionOver(
            transactionOver({
              delete: (_table, keys) => Effect.sync(() => void deleted.push(keys)),
            }),
          ),
        ),
      );
      const connection = yield* Effect.promise(() => destination.connect());
      const transaction = yield* Effect.promise(() => connection.begin());

      yield* Effect.promise(async () => {
        await transaction.delete?.(emptyTable, [{ id: 7 }]);
      });

      expect(deleted).toStrictEqual([[{ id: 7 }]]);
    }),
  );

  it.effect("leaves delete off a transaction that has none", () =>
    Effect.gen(function* () {
      const destination = fromEffect("plain", Effect.succeed(connectionOver(transactionOver({}))));
      const connection = yield* Effect.promise(() => destination.connect());
      const transaction = yield* Effect.promise(() => connection.begin());

      expect(transaction.delete).toBeUndefined();
    }),
  );
  it("forwards observe and hasRows of the connection and of a transaction", async () => {
    const present = { kind: "present", drift: [{ kind: "missing", column: "a" }] } as const;
    const asked: Array<string> = [];
    const destination = fromEffect(
      "observing",
      Effect.succeed({
        ...connectionOver(
          transactionOver({
            observe: (expected) =>
              Effect.sync(() => {
                asked.push(`transaction observes ${expected.name}`);

                return present;
              }),
            hasRows: (table) =>
              Effect.sync(() => {
                asked.push(`transaction asks rows of ${table}`);

                return true;
              }),
          }),
        ),
        observe: (expected: { readonly name: string }) =>
          Effect.sync(() => {
            asked.push(`connection observes ${expected.name}`);

            return { kind: "absent" } as const;
          }),
      }),
    );
    const connection = await destination.connect();
    const transaction = await connection.begin();

    expect(await connection.observe(emptyTable, new AbortController().signal)).toStrictEqual({
      kind: "absent",
    });
    expect(await transaction.observe(emptyTable)).toStrictEqual(present);
    expect(await transaction.hasRows("t")).toBe(true);
    expect(asked).toStrictEqual([
      "connection observes t",
      "transaction observes t",
      "transaction asks rows of t",
    ]);
  });

  it("rejects with the cause and closes the scope when connecting fails", async () => {
    const cause = new Error("no route to host");
    const closed: Array<string> = [];
    const destination = fromEffect(
      "driver",
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed.push("connect scope");
          }),
        );

        return yield* new DriverError({ cause });
      }),
    );

    await expect(destination.connect()).rejects.toBe(cause);
    expect(destination.name).toBe("driver");
    expect(closed).toStrictEqual(["connect scope"]);
  });

  it("puts the classify function on the destination it returns", () => {
    expect(fromEffect("driver", Effect.never, transient).classify).toBe(transient);
    expect(fromEffect("driver", Effect.never).classify).toBeUndefined();
  });

  it("closes the scope when the connection closes", async () => {
    const closed: Array<string> = [];
    const connection = await fromEffect(
      "driver",
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed.push("connection");
          }),
        );

        return connectionOver(transactionOver({}));
      }),
    ).connect();

    expect(closed).toStrictEqual([]);

    await connection.close();

    expect(closed).toStrictEqual(["connection"]);
  });

  it("rejects with the driver's own error when an operation fails", async () => {
    const cause = new Error("deadlock");
    const connection = await fromEffect(
      "driver",
      Effect.succeed(
        connectionOver(
          transactionOver({
            insert: () => attemptPromise(() => Promise.reject(cause)),
          }),
        ),
      ),
    ).connect();
    const transaction = await connection.begin();

    await expect(
      transaction.insert({ name: "t", writeDisposition: "append", columns: [] }, []),
    ).rejects.toBe(cause);
  });

  it("passes the arguments of each operation to the driver", async () => {
    const seen: Array<unknown> = [];
    const record =
      (operation: string) =>
      (...args: ReadonlyArray<unknown>) =>
        Effect.sync(() => {
          seen.push([operation, ...args]);
        });
    const table = { name: "t", writeDisposition: "append", columns: [] } as const;
    const connection = await fromEffect(
      "driver",
      Effect.succeed(
        connectionOver(
          transactionOver({
            claim: (table) => Effect.succeed(`claimed ${table}`),
            applySchemaChanges: record("applySchemaChanges"),
            truncate: record("truncate"),
            insert: record("insert"),
            upsert: record("upsert"),
            writeState: record("writeState"),
          }),
        ),
      ),
    ).connect();
    const transaction = await connection.begin();
    const signal = new AbortController().signal;

    expect(await transaction.claim("t", signal)).toBe("claimed t");
    await transaction.applySchemaChanges([{ kind: "create-table", table }]);
    await transaction.truncate(table);
    await transaction.insert(table, [{ id: 1 }]);
    await transaction.upsert(table, [{ id: 2 }]);
    await transaction.writeState("t", "{}");
    await transaction.commit(signal);
    await transaction.rollback();

    expect(await connection.readState("t", signal)).toBe("state of t");
    expect(seen).toStrictEqual([
      ["applySchemaChanges", [{ kind: "create-table", table }]],
      ["truncate", table],
      ["insert", table, [{ id: 1 }]],
      ["upsert", table, [{ id: 2 }]],
      ["writeState", "t", "{}"],
    ]);
  });

  it.each([
    ["claim", "for a lock"],
    ["commit", "to commit"],
    ["readState", "to read state"],
    ["observe", "to observe a table"],
  ] as const)("stops waiting in %s when the signal aborts", async (operation, waitingFor) => {
    const reason = new Error("run cancelled");
    const controller = new AbortController();
    const connection = await fromEffect(
      "driver",
      Effect.succeed({
        ...connectionOver(
          transactionOver({
            claim: () => Effect.never,
            commit: Effect.interruptible(Effect.never),
          }),
        ),
        readState: () => Effect.never,
        observe: () => Effect.never,
      }),
    ).connect();
    const transaction = await connection.begin();
    const waiting = {
      claim: () => transaction.claim("t", controller.signal),
      commit: () => transaction.commit(controller.signal),
      readState: () => connection.readState("t", controller.signal),
      observe: () => connection.observe(emptyTable, controller.signal),
    }[operation]();

    controller.abort(reason);

    await expect(waiting).rejects.toMatchObject({
      message: `Cancelled while waiting ${waitingFor}.`,
      cause: reason,
    });
  });

  it("finishes a commit the signal fires during unless the commit marks its wait interruptible", async () => {
    const controller = new AbortController();
    const sent = Promise.withResolvers<void>();
    const committed: Array<string> = [];
    const connection = await fromEffect(
      "driver",
      Effect.succeed(
        connectionOver(
          transactionOver({
            commit: attemptPromise(async () => {
              sent.resolve();
              await Promise.resolve();
              committed.push("COMMIT");
            }),
          }),
        ),
      ),
    ).connect();
    const transaction = await connection.begin();
    const committing = transaction.commit(controller.signal);

    await sent.promise;
    controller.abort(new Error("run cancelled"));

    await expect(committing).resolves.toBeUndefined();
    expect(committed).toStrictEqual(["COMMIT"]);
  });
});
