import { DriverError, attemptPromise } from "@datatap/core/internal";
import type { SqlValue } from "@datatap/sql";
import { Context, Effect, Exit, Layer } from "effect";
import { Pool } from "pg";
import type { CustomTypesConfig, PoolClient, QueryResult, QueryResultRow } from "pg";

export type PostgresLocation = { readonly connectionString: string } | { readonly pool: Pool };

export class PostgresClient extends Context.Service<
  PostgresClient,
  {
    readonly run: <R extends QueryResultRow = QueryResultRow>(
      sql: string,
      values?: ReadonlyArray<SqlValue>,
      types?: CustomTypesConfig,
    ) => Effect.Effect<QueryResult<R>, DriverError>;
    readonly destroy: Effect.Effect<void>;
    readonly destroyed: Effect.Effect<boolean>;
  }
>()("@datatap/postgres/connection/PostgresClient") {
  static readonly layer = (location: PostgresLocation) =>
    Layer.effect(
      PostgresClient,
      Effect.gen(function* () {
        const pool =
          "pool" in location
            ? location.pool
            : yield* Effect.acquireRelease(
                Effect.sync(
                  () => new Pool({ connectionString: location.connectionString, max: 1 }),
                ),
                (owned) => Effect.promise(() => owned.end()),
              );
        let released: "no" | "returned" | "destroyed" = "no";
        let connectionError: Error | undefined;
        const recordConnectionError = (error: Error) => {
          connectionError ??= error;
        };
        const release = (connected: PoolClient, destroy: boolean) => {
          if (released === "no") {
            released = destroy ? "destroyed" : "returned";
            connected.off("error", recordConnectionError);
            connected.release(destroy);
          }
        };
        const client = yield* Effect.acquireRelease(
          attemptPromise(() => pool.connect()).pipe(
            Effect.tap((connected) =>
              Effect.sync(() => {
                connected.on("error", recordConnectionError);
              }),
            ),
          ),
          (connected, exit) => Effect.sync(() => release(connected, Exit.isFailure(exit))),
        );

        return PostgresClient.of({
          run: <R extends QueryResultRow = QueryResultRow>(
            sql: string,
            values: ReadonlyArray<SqlValue> = [],
            types?: CustomTypesConfig,
          ) =>
            attemptPromise(() =>
              types === undefined
                ? client.query<R>(sql, [...values])
                : client.query<R>({ text: sql, values: [...values], types }),
            ).pipe(
              Effect.mapError((error) =>
                connectionError === undefined ? error : new DriverError({ cause: connectionError }),
              ),
            ),
          destroy: Effect.sync(() => release(client, true)),
          destroyed: Effect.sync(() => released === "destroyed"),
        });
      }),
    );
}
