import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import type { Destination, DestinationTransaction } from "./destination.ts";
import { memory } from "./memory.ts";
import { datatap } from "./datatap.ts";
import { resource } from "./resource.ts";
import { RunError } from "./run-error.ts";

const Operation = Schema.Literals(["claim", "applySchemaChanges", "insert", "writeState"]);

type Operation = typeof Operation.Type;

const Settles = Schema.Literals(["resolves", "rejects"]);

type Settles = typeof Settles.Type;

const rows = resource("rows", { load: () => [{ id: 1 }] });

const runErrorOf = (run: Promise<unknown>) =>
  Effect.promise(() =>
    run.then(
      () => undefined,
      (error: unknown) => error,
    ),
  ).pipe(
    Effect.filterOrElse(
      (error) => error instanceof RunError,
      (error) => Effect.die(error),
    ),
  );

const slowDestination = (operation: Operation, settles: Settles) => {
  const cancel = new AbortController();
  const inner = memory();
  const calls: Array<string> = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let inFlight = false;
  let slowed = false;

  const call = <A>(name: Operation, run: () => Promise<A>): Promise<A> => {
    calls.push(name);

    if (name !== operation || slowed) {
      return run();
    }

    slowed = true;
    inFlight = true;
    started.resolve();

    return release.promise.then(() => {
      inFlight = false;
      calls.push(`${name} ${settles}`);

      if (settles === "resolves") {
        return run();
      }

      throw new Error(`${name} failed`);
    });
  };

  const wrap = (transaction: DestinationTransaction): DestinationTransaction => ({
    claim: (table, signal) => call("claim", () => transaction.claim(table, signal)),
    observe: (expected) => transaction.observe(expected),
    hasRows: (table) => transaction.hasRows(table),
    applySchemaChanges: (changes) =>
      call("applySchemaChanges", () => transaction.applySchemaChanges(changes)),
    truncate: (table) => transaction.truncate(table),
    insert: (table, batch) => call("insert", () => transaction.insert(table, batch)),
    upsert: (table, batch) => transaction.upsert(table, batch),
    writeState: (table, state) => call("writeState", () => transaction.writeState(table, state)),
    commit: (signal) => transaction.commit(signal),
    rollback: () => {
      calls.push(inFlight ? "rollback while an operation is in flight" : "rollback");

      return transaction.rollback();
    },
  });

  const destination: Destination = {
    name: "slow",
    connect: async () => {
      const connection = await inner.connect();

      return { ...connection, begin: async () => wrap(await connection.begin()) };
    },
  };

  return {
    destination,
    cancel,
    calls,
    started: started.promise,
    release: () => release.resolve(),
    inFlight: () => inFlight,
  };
};

const committingDestination = () => {
  const cancel = new AbortController();
  const inner = memory();
  const seen: Array<AbortSignal> = [];
  const destination: Destination = {
    name: "committing",
    connect: async () => {
      const connection = await inner.connect();

      return {
        ...connection,
        begin: async () => ({
          ...(await connection.begin()),
          commit: (signal) => {
            const stopped = new Promise<void>((_resolve, reject) => {
              signal.addEventListener("abort", () => {
                reject(new Error("Stopped waiting to commit."));
              });
            });

            seen.push(signal);
            cancel.abort();

            return stopped;
          },
        }),
      };
    },
  };

  return { destination, cancel, inner, seen };
};

describe("cancelling a run while a destination call is in flight", () => {
  it.effect.prop(
    "rolls back only after that call settles, whichever call it is and however it settles",
    [Operation, Settles],
    ([operation, settles]) =>
      Effect.gen(function* () {
        const slow = slowDestination(operation, settles);
        const run = datatap({ destination: slow.destination }).run(rows, {
          signal: slow.cancel.signal,
        });

        yield* Effect.promise(() => slow.started);
        slow.cancel.abort();
        yield* Effect.yieldNow;
        slow.release();

        const error = yield* runErrorOf(run);

        expect(error.kind).toBe("cancelled");
        expect(slow.inFlight()).toBe(false);
        expect(slow.calls.slice(-2)).toStrictEqual([`${operation} ${settles}`, "rollback"]);
      }),
  );

  it.effect("passes commit a signal that fires when the run is cancelled", () =>
    Effect.gen(function* () {
      const { destination, cancel, inner, seen } = committingDestination();
      const error = yield* runErrorOf(
        datatap({ destination }).run(rows, { signal: cancel.signal }),
      );

      expect(error.kind).toBe("cancelled");
      expect(seen.map((signal) => signal.aborted)).toStrictEqual([true]);
      expect(inner.tables()).toStrictEqual([]);
    }),
  );
});
