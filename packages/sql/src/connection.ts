import { DriverError } from "@datatap/core/internal";
import type { EffectConnection, EffectTransaction } from "@datatap/core/internal";
import { DateTime, Effect, Schema } from "effect";

import { SqlDriver } from "./driver.ts";
import type { OpenTransaction } from "./driver.ts";
import type { SqlStatement } from "./statement.ts";
import { observeTable, tableHasRows } from "./observe.ts";
import { readState, writeState } from "./state.ts";
import { deleteRows } from "./delete.ts";
import { schemaChange, truncate } from "./tables.ts";

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "open"; readonly transaction: OpenTransaction }
  | { readonly kind: "closed" };

const StateRows = Schema.Array(Schema.Struct({ state: Schema.String }));

const decodeStateRows = Schema.decodeUnknownEffect(StateRows);

export const sqlConnection = Effect.gen(function* () {
  const driver = yield* SqlDriver;
  const { dialect } = driver;

  const executeAll = (statements: ReadonlyArray<SqlStatement>) =>
    Effect.forEach(statements, (statement) => driver.execute(statement), {
      concurrency: 1,
      discard: true,
    });

  const storedState = (table: string) =>
    driver.query(readState(dialect, table)).pipe(
      Effect.flatMap((rows) =>
        decodeStateRows(rows).pipe(Effect.mapError((cause) => new DriverError({ cause }))),
      ),
      Effect.map((rows) => rows[0]?.state),
    );

  const transaction = (): EffectTransaction => {
    let phase: Phase = { kind: "idle" };

    const open = (table: string) =>
      Effect.uninterruptibleMask((restore) =>
        restore(driver.open(table)).pipe(
          Effect.tap((opened) =>
            Effect.sync(() => {
              phase = { kind: "open", transaction: opened };
            }),
          ),
        ),
      );

    const finish = (end: (open: OpenTransaction) => Effect.Effect<void, DriverError>) =>
      Effect.suspend(() =>
        phase.kind === "open"
          ? end(phase.transaction).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  phase = { kind: "closed" };
                }),
              ),
            )
          : Effect.void,
      );

    return {
      claim: (table) =>
        Effect.suspend(() => (phase.kind === "idle" ? open(table) : Effect.void)).pipe(
          Effect.andThen(storedState(table)),
        ),
      observe: (expected) => observeTable(driver, expected),
      hasRows: (table) => tableHasRows(driver, table),
      applySchemaChanges: (changes) =>
        executeAll(changes.flatMap((change) => schemaChange(dialect, change))),
      truncate: (table) => driver.execute(truncate(dialect, table)),
      insert: (table, rows) => driver.write(table, rows, "insert"),
      upsert: (table, rows) => driver.write(table, rows, "upsert"),
      delete: (table, keys) => executeAll(deleteRows(dialect, table, keys)),
      writeState: (table, state) =>
        Effect.flatMap(DateTime.now, (now) =>
          driver.execute(writeState(dialect, table, state, DateTime.formatIso(now))),
        ),
      commit: finish(({ commit }) => commit),
      rollback: finish(({ rollback }) => rollback),
    };
  };

  const connection: EffectConnection = {
    observe: (expected) => observeTable(driver, expected),
    readState: (table) =>
      driver
        .query(dialect.stateTableExists)
        .pipe(
          Effect.flatMap((rows) => (rows.length === 0 ? Effect.undefined : storedState(table))),
        ),
    begin: Effect.sync(transaction),
  };

  return connection;
});
