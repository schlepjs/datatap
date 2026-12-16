import { attempt, attemptPromise, decodeOrFail } from "@datatap/core/internal";
import { createStateTable, SqlDriver } from "@datatap/sql";
import type { OpenTransaction, SqlStatement } from "@datatap/sql";
import { Effect, Exit, Layer, Schema, Scope } from "effect";

import { appendWriter } from "./append.ts";
import { DuckdbConnection } from "./connection.ts";
import type { DuckdbLocation } from "./connection.ts";
import { duckdbCatalog, duckdbDialect } from "./dialect.ts";
import { locksOf } from "./locks.ts";

const DatabaseFile = Schema.Tuple([Schema.Struct({ path: Schema.NullOr(Schema.String) })]);

const decodeDatabaseFile = decodeOrFail(DatabaseFile);

export const duckdbDriver = (location: DuckdbLocation) =>
  Layer.effect(
    SqlDriver,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const { instance, connection } = yield* DuckdbConnection;

      const execute = (statement: SqlStatement) =>
        attemptPromise(() => connection.run(statement.sql, [...statement.values])).pipe(
          Effect.asVoid,
        );
      const query = (statement: SqlStatement) =>
        attemptPromise(() => connection.runAndReadAll(statement.sql, [...statement.values])).pipe(
          Effect.flatMap((result) => attempt(() => result.getRowObjectsJson())),
        );

      const databaseRows = yield* query({
        sql: "SELECT path FROM duckdb_databases() WHERE database_name = current_database()",
        values: [],
      });
      const [{ path: file }] = yield* decodeDatabaseFile(databaseRows);
      const locks = yield* locksOf(instance, file);

      yield* locks.setup.withPermit(execute(createStateTable(duckdbDialect)));

      const open = (table: string) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const held = yield* Scope.fork(scope);
            const end = Scope.close(held, Exit.void);
            let endedByCommit = false;
            const transaction: OpenTransaction = {
              commit: Effect.ensuring(
                Effect.suspend(() => {
                  endedByCommit = true;

                  return execute({ sql: "COMMIT", values: [] });
                }),
                end,
              ),
              rollback: Effect.ensuring(
                Effect.suspend(() =>
                  endedByCommit ? Effect.void : execute({ sql: "ROLLBACK", values: [] }),
                ),
                end,
              ),
            };

            yield* restore(Scope.provide(held)(locks.table(table).takeScoped(1))).pipe(
              Effect.andThen(execute({ sql: "BEGIN TRANSACTION", values: [] })),
              Effect.onError(() => end),
            );

            return transaction;
          }),
        );

      return SqlDriver.of({
        dialect: duckdbDialect,
        catalog: duckdbCatalog,
        execute,
        write: appendWriter(connection),
        query,
        open,
      });
    }),
  ).pipe(Layer.provide(DuckdbConnection.layer(location)));
