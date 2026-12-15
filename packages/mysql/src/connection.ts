import { DescribedError } from "@datatap/core";
import { DriverError, attemptPromise } from "@datatap/core/internal";
import type { SqlValue } from "@datatap/sql";
import { Context, Effect, Exit, Layer, Predicate, Schema } from "effect";
import { createPool } from "mysql2/promise";
import type {
  Pool,
  PoolConnection,
  QueryResult,
  ResultSetHeader,
  RowDataPacket,
  TypeCast,
} from "mysql2/promise";

export type MysqlLocation = { readonly uri: string } | { readonly pool: Pool };

const SESSION =
  "SET autocommit = 1, time_zone = '+00:00', sql_mode = 'STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION', default_storage_engine = 'InnoDB'";

const FOUND_SESSION =
  "SELECT @@session.autocommit AS autocommit, @@session.time_zone AS zone, @@session.sql_mode AS mode, @@session.default_storage_engine AS engine";

const RESTORE_SESSION =
  "SET autocommit = ?, time_zone = ?, sql_mode = ?, default_storage_engine = ?";

const FoundSession = Schema.Tuple([
  Schema.Struct({
    autocommit: Schema.Finite,
    zone: Schema.String,
    mode: Schema.String,
    engine: Schema.String,
  }),
]);

const decodeFoundSession = Schema.decodeUnknownEffect(FoundSession);

export class MysqlClient extends Context.Service<
  MysqlClient,
  {
    readonly database: string;
    readonly execute: (
      sql: string,
      values?: ReadonlyArray<SqlValue>,
    ) => Effect.Effect<void, DriverError>;
    readonly query: (
      sql: string,
      values?: ReadonlyArray<SqlValue>,
      typeCast?: TypeCast,
    ) => Effect.Effect<ReadonlyArray<RowDataPacket>, DriverError>;
    readonly destroy: Effect.Effect<void>;
    readonly destroyed: Effect.Effect<boolean>;
  }
>()("@datatap/mysql/connection/MysqlClient") {
  static readonly layer = (location: MysqlLocation, database: string | undefined) =>
    Layer.effect(
      MysqlClient,
      Effect.gen(function* () {
        const pool =
          "pool" in location
            ? location.pool
            : yield* Effect.acquireRelease(
                Effect.sync(() => createPool({ uri: location.uri, connectionLimit: 1 })),
                (owned) => Effect.promise(() => owned.end()),
              );
        let released: "no" | "returned" | "destroyed" = "no";
        let found: ReadonlyArray<SqlValue> | undefined = undefined;
        let connectionError: Error | undefined;
        const recordConnectionError = (error: Error) => {
          connectionError ??= error;
        };
        const release = (connected: PoolConnection, destroy: boolean) => {
          if (released === "no") {
            released = destroy ? "destroyed" : "returned";
            connected.off("error", recordConnectionError);

            if (destroy) {
              connected.destroy();
            } else {
              connected.release();
            }
          }
        };
        const giveBack = (connected: PoolConnection, exit: Exit.Exit<unknown, unknown>) => {
          const session = found;

          return Exit.isFailure(exit) || session === undefined
            ? Effect.sync(() => {
                release(connected, true);
              })
            : attemptPromise(() => connected.query(RESTORE_SESSION, [...session])).pipe(
                Effect.exit,
                Effect.flatMap((restored) =>
                  Effect.sync(() => {
                    release(connected, Exit.isFailure(restored));
                  }),
                ),
              );
        };

        const client = yield* Effect.acquireRelease(
          attemptPromise(() => pool.getConnection()).pipe(
            Effect.tap((connected) =>
              Effect.sync(() => {
                connected.on("error", recordConnectionError);
              }),
            ),
          ),
          giveBack,
        );
        const send = <Result extends QueryResult>(
          sql: string,
          values?: ReadonlyArray<SqlValue>,
          typeCast: TypeCast = true,
        ) =>
          attemptPromise(() =>
            client.query<Result>({ sql, values: values && [...values], typeCast }),
          ).pipe(
            Effect.mapBoth({
              onSuccess: ([result]) => result,
              onFailure: (error) =>
                connectionError === undefined ? error : new DriverError({ cause: connectionError }),
            }),
          );
        const query = (sql: string, values?: ReadonlyArray<SqlValue>, typeCast?: TypeCast) =>
          send<Array<RowDataPacket>>(sql, values, typeCast);

        const [session] = yield* query(FOUND_SESSION).pipe(
          Effect.flatMap((rows) =>
            decodeFoundSession(rows).pipe(Effect.mapError((cause) => new DriverError({ cause }))),
          ),
        );

        yield* send(SESSION);
        found = [session.autocommit, session.zone, session.mode, session.engine];

        const [named] = (yield* query("SELECT DATABASE() AS name")).flatMap((row) =>
          Predicate.isString(row["name"]) ? [row["name"]] : [],
        );
        const current = database ?? named;

        if (current === undefined) {
          return yield* new DriverError({
            cause: new DescribedError({
              message:
                "MySQL needs a database to read or write. Name one in the connection uri (mysql://user:password@host/database) or pass the database option.",
            }),
          });
        }

        return MysqlClient.of({
          database: current,
          execute: (sql, values) => Effect.asVoid(send<ResultSetHeader>(sql, values)),
          query,
          destroy: Effect.sync(() => {
            release(client, true);
          }),
          destroyed: Effect.sync(() => released === "destroyed" || connectionError !== undefined),
        });
      }),
    );
}
