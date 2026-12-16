import { Context, Effect, Exit, Layer, Schema } from "effect";
import { constVoid } from "effect/Function";

import type { Destination, DestinationTransaction, Row, SchemaChange } from "../destination.ts";
import { whenCancelled } from "../abort.ts";
import { DestinationError } from "../errors.ts";
import { classifyCause, describeCause } from "../failure.ts";
import type { FailureClassification } from "../failure.ts";
import type { ObservedTable } from "../observed.ts";
import type { CancelledError } from "../run-error.ts";
import type { TableSchema } from "../schema/types.ts";

class CallFailure extends Schema.TaggedError<CallFailure, { readonly brand: unique symbol }>()(
  "CallFailure",
  {
    cause: Schema.Defect(),
  },
) {}

const untilSettled = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.callback<A, CallFailure>((resume, signal) => {
    const pending = new Promise<A>((resolve) => {
      resolve(run(signal));
    });

    pending.then(
      (value) => {
        resume(Effect.succeed(value));
      },
      (error: unknown) => {
        resume(Effect.fail(new CallFailure({ cause: error })));
      },
    );

    return Effect.promise(() => pending.then(constVoid, constVoid));
  });

const destinationError = (destination: Destination, operation: string, cause: unknown) => {
  const classified = (classification: FailureClassification) =>
    new DestinationError({
      destination: destination.name,
      operation,
      message: `${destination.name} failed to ${operation}: ${describeCause(cause)}`,
      ...classification,
      cause,
    });

  return Effect.try({
    try: () => classified(destination.classify?.(cause) ?? classifyCause(cause)),
    catch: describeCause,
  }).pipe(
    Effect.tapError((reason) =>
      Effect.logWarning("classify threw; the default classification applies", reason),
    ),
    Effect.orElseSucceed(() => classified(classifyCause(cause))),
  );
};

const callDestination = <A>(
  destination: Destination,
  operation: string,
  run: (signal: AbortSignal) => Promise<A>,
) =>
  untilSettled(run).pipe(
    Effect.catch(({ cause }) =>
      Effect.flatMap(destinationError(destination, operation, cause), Effect.fail),
    ),
    Effect.withSpan(`DestinationClient.${operation}`),
  );

export interface TransactionClient {
  readonly claim: (table: string) => Effect.Effect<string | undefined, DestinationError>;
  readonly observe: (expected: TableSchema) => Effect.Effect<ObservedTable, DestinationError>;
  readonly hasRows: (table: string) => Effect.Effect<boolean, DestinationError>;
  readonly applySchemaChanges: (
    changes: ReadonlyArray<SchemaChange>,
  ) => Effect.Effect<void, DestinationError>;
  readonly truncate: (table: TableSchema) => Effect.Effect<void, DestinationError>;
  readonly insert: (
    table: TableSchema,
    rows: ReadonlyArray<Row>,
  ) => Effect.Effect<void, DestinationError>;
  readonly upsert: (
    table: TableSchema,
    rows: ReadonlyArray<Row>,
  ) => Effect.Effect<void, DestinationError>;
  readonly delete?:
    | ((table: TableSchema, keys: ReadonlyArray<Row>) => Effect.Effect<void, DestinationError>)
    | undefined;
  readonly writeState: (table: string, state: string) => Effect.Effect<void, DestinationError>;
}

export class DestinationClient extends Context.Service<
  DestinationClient,
  {
    readonly destination: string;
    readonly readState: (table: string) => Effect.Effect<string | undefined, DestinationError>;
    readonly observe: (expected: TableSchema) => Effect.Effect<ObservedTable, DestinationError>;
    readonly transaction: <A, E, R>(
      signal: AbortSignal,
      work: (transaction: TransactionClient) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | DestinationError | CancelledError, R>;
  }
>()("@datatap/core/engine/client/DestinationClient") {
  static readonly layer = (destination: Destination) =>
    Layer.effect(
      DestinationClient,
      Effect.gen(function* () {
        const connection = yield* Effect.acquireRelease(
          callDestination(destination, "connect", () => destination.connect()),
          (open) =>
            callDestination(destination, "close", () => open.close()).pipe(
              Effect.ignore({ log: "Warn", message: "Closing the destination failed" }),
            ),
        );

        const wrap = (transaction: DestinationTransaction): TransactionClient => {
          const remove = transaction.delete?.bind(transaction);

          return {
            claim: (table) =>
              callDestination(destination, "claim a table", (signal) =>
                transaction.claim(table, signal),
              ),
            observe: (expected) =>
              callDestination(destination, "observe a table", () => transaction.observe(expected)),
            hasRows: (table) =>
              callDestination(destination, "check a table for rows", () =>
                transaction.hasRows(table),
              ),
            applySchemaChanges: (changes) =>
              callDestination(destination, "apply schema changes", () =>
                transaction.applySchemaChanges(changes),
              ),
            truncate: (table) =>
              callDestination(destination, "truncate a table", () => transaction.truncate(table)),
            insert: (table, rows) =>
              callDestination(destination, "insert rows", () => transaction.insert(table, rows)),
            upsert: (table, rows) =>
              callDestination(destination, "upsert rows", () => transaction.upsert(table, rows)),
            delete:
              remove === undefined
                ? undefined
                : (table, keys) =>
                    callDestination(destination, "delete rows", () => remove(table, keys)),
            writeState: (table, state) =>
              callDestination(destination, "write state", () =>
                transaction.writeState(table, state),
              ),
          };
        };

        const transaction = <A, E, R>(
          signal: AbortSignal,
          work: (client: TransactionClient) => Effect.Effect<A, E, R>,
        ) => {
          const cancelled = whenCancelled(signal);
          const commit = (open: DestinationTransaction) =>
            callDestination(destination, "commit", () => open.commit(signal)).pipe(
              Effect.catchIf(
                () => signal.aborted,
                () => cancelled,
              ),
            );

          return Effect.acquireUseRelease(
            callDestination(destination, "begin a transaction", () => connection.begin()),
            (open) =>
              work(wrap(open)).pipe(
                Effect.raceFirst(cancelled),
                Effect.tap(() => commit(open)),
              ),
            (open, exit) =>
              Exit.isSuccess(exit)
                ? Effect.void
                : callDestination(destination, "roll back", () => open.rollback()).pipe(
                    Effect.ignore({
                      log: "Warn",
                      message: "Rolling back the transaction failed",
                    }),
                  ),
          );
        };

        return DestinationClient.of({
          destination: destination.name,
          readState: (table) =>
            callDestination(destination, "read state", (signal) =>
              connection.readState(table, signal),
            ),
          observe: (expected) =>
            callDestination(destination, "observe a table", (signal) =>
              connection.observe(expected, signal),
            ),
          transaction,
        });
      }),
    );
}
