import { Cause, Effect, Exit, Option, Random, Schema, Scope } from "effect";

import type { Destination, Row, SchemaChange } from "./destination.ts";
import { DescribedError } from "./errors.ts";
import type { FailureClassification } from "./failure.ts";
import type { ObservedTable } from "./observed.ts";
import type { TableSchema } from "./schema/types.ts";

export { compare as compareCursorValues, cursorMark } from "./engine/incremental.ts";
export { positionOf } from "./position.ts";
export { MAX_NESTING_DEPTH } from "./schema/naming.ts";
export {
  DELETED_COLUMN,
  LOAD_ID_COLUMN,
  STAGE_ROW_COLUMN,
  VERSION_COLUMN,
} from "./schema/reserved.ts";
export {
  formatUtcTimestampMicros,
  parseIsoTimestampMicros,
  toUtcTimestamp,
} from "./schema/timestamp.ts";

const HEX_HALF = 0x1_00_00_00;

const hexChunk = Random.nextIntBetween(0, HEX_HALF).pipe(
  Effect.map((part) => part.toString(16).padStart(6, "0")),
);

export const newTransactionId = Effect.all([hexChunk, hexChunk], { concurrency: 1 }).pipe(
  Effect.map(([left, right]) => `${left}${right}`),
);

export const decodeOrFail = <A, I>(schema: Schema.Codec<A, I>) => {
  const decode = Schema.decodeUnknownEffect(schema);

  return (value: unknown) =>
    decode(value).pipe(Effect.mapError((cause) => new DriverError({ cause })));
};

export class DriverError extends Schema.TaggedError<
  DriverError,
  { readonly brand: unique symbol }
>()("DriverError", { cause: Schema.Defect() }) {}

export const attempt = <A>(run: () => A) =>
  Effect.try({ try: run, catch: (cause) => new DriverError({ cause }) });

export const attemptPromise = <A>(run: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new DriverError({ cause }) });

type Operation<A> = Effect.Effect<A, DriverError>;

export const observeInState = (_expected: TableSchema): Operation<ObservedTable> =>
  Effect.succeed({ kind: "in-state" });

export const hasNoRows = (_table: string): Operation<boolean> => Effect.succeed(false);

export interface EffectTransaction {
  readonly claim: (table: string) => Operation<string | undefined>;
  readonly observe: (expected: TableSchema) => Operation<ObservedTable>;
  readonly hasRows: (table: string) => Operation<boolean>;
  readonly applySchemaChanges: (changes: ReadonlyArray<SchemaChange>) => Operation<void>;
  readonly truncate: (table: TableSchema) => Operation<void>;
  readonly insert: (table: TableSchema, rows: ReadonlyArray<Row>) => Operation<void>;
  readonly upsert: (table: TableSchema, rows: ReadonlyArray<Row>) => Operation<void>;
  readonly delete?: ((table: TableSchema, keys: ReadonlyArray<Row>) => Operation<void>) | undefined;
  readonly writeState: (table: string, state: string) => Operation<void>;
  readonly commit: Operation<void>;
  readonly rollback: Operation<void>;
}

export interface EffectConnection {
  readonly readState: (table: string) => Operation<string | undefined>;
  readonly observe: (expected: TableSchema) => Operation<ObservedTable>;
  readonly begin: Operation<EffectTransaction>;
}

const unwrapExit = <A>(exit: Exit.Exit<A, DriverError>): A => {
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }

  const failure = Cause.findErrorOption(exit.cause);

  if (Option.isSome(failure)) {
    throw failure.value.cause;
  }

  throw Cause.squash(exit.cause);
};

export const run = <A>(operation: Operation<A>) =>
  Effect.runPromiseExit(operation).then(unwrapExit);

const untilAborted = async <A>(
  waitingFor: string,
  operation: Operation<A>,
  signal: AbortSignal,
  options?: { readonly uninterruptible: boolean },
) => {
  const exit = await Effect.runPromiseExit(operation, { signal, ...options });

  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
    throw new DescribedError({
      message: `Cancelled while waiting ${waitingFor}.`,
      cause: signal.reason,
    });
  }

  return unwrapExit(exit);
};

export const fromEffect = (
  name: string,
  connect: Effect.Effect<EffectConnection, DriverError, Scope.Scope>,
  classify?: (error: unknown) => FailureClassification | undefined,
): Destination => ({
  name,
  classify,
  connect: async () => {
    const scope = Scope.makeUnsafe();
    const connection = await run(
      Scope.provide(scope)(connect).pipe(
        Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
      ),
    );

    return {
      readState: (table, signal) =>
        untilAborted("to read state", connection.readState(table), signal),
      observe: (expected, signal) =>
        untilAborted("to observe a table", connection.observe(expected), signal),
      begin: async () => {
        const transaction = await run(connection.begin);
        const remove = transaction.delete?.bind(transaction);

        return {
          claim: (table, signal) => untilAborted("for a lock", transaction.claim(table), signal),
          observe: (expected) => run(transaction.observe(expected)),
          hasRows: (table) => run(transaction.hasRows(table)),
          applySchemaChanges: (changes) => run(transaction.applySchemaChanges(changes)),
          truncate: (table) => run(transaction.truncate(table)),
          insert: (table, rows) => run(transaction.insert(table, rows)),
          upsert: (table, rows) => run(transaction.upsert(table, rows)),
          delete: remove === undefined ? undefined : (table, keys) => run(remove(table, keys)),
          writeState: (table, state) => run(transaction.writeState(table, state)),
          commit: (signal) =>
            untilAborted("to commit", transaction.commit, signal, { uninterruptible: true }),
          rollback: () => run(transaction.rollback),
        };
      },
      close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
    };
  },
});
