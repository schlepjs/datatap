import { DescribedError } from "@datatap/core";
import { DriverError, attemptPromise } from "@datatap/core/internal";
import type { SqlValue } from "@datatap/sql";
import { Context, Effect, Exit, Layer, Predicate, Schema } from "effect";
import { createPool } from "mysql2/promise";
import type {
  Pool,
  PoolConnection,
  PoolOptions,
  QueryResult,
  ResultSetHeader,
  RowDataPacket,
  TypeCast,
} from "mysql2/promise";

import { codedError } from "./failures.ts";

export type MysqlLocation = { readonly uri: string } | { readonly pool: Pool };

const SQL_MODE = "STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION";

const SESSION = `SET autocommit = 1, time_zone = '+00:00', sql_mode = '${SQL_MODE}', default_storage_engine = 'InnoDB', sql_select_limit = 18446744073709551615, transaction_isolation = IF(@@session.transaction_isolation = 'READ-UNCOMMITTED', 'READ-COMMITTED', @@session.transaction_isolation)`;

const OWN_SESSION = `${SESSION}, NAMES utf8mb4`;

const ROLLBACK = "ROLLBACK AND NO CHAIN NO RELEASE";

const CONNECTING = [
  "host",
  "port",
  "localAddress",
  "socketPath",
  "stream",
  "user",
  "password",
  "password2",
  "password3",
  "passwordSha1",
  "database",
  "ssl",
  "compress",
  "connectTimeout",
  "enableKeepAlive",
  "keepAliveInitialDelay",
  "insecureAuth",
  "authPlugins",
  "authSwitchHandler",
  "enableCleartextPlugin",
  "allowPublicKeyRetrieval",
  "serverPublicKey",
  "connectAttributes",
  "disableEval",
];

const PLAIN_TYPES: TypeCast = (field, next) => {
  if (field.type !== "LONGLONG") {
    return next();
  }

  const text = field.string();

  return text === null ? null : Number(text);
};

const FOUND_SESSION =
  "SELECT @@session.autocommit AS autocommit, @@session.time_zone AS zone, @@session.sql_mode AS mode, @@session.default_storage_engine AS engine, CAST(@@session.sql_select_limit AS CHAR) AS selectLimit, @@session.transaction_isolation AS isolation";

const RESTORE_SESSION =
  "SET autocommit = ?, time_zone = ?, sql_mode = ?, default_storage_engine = ?, sql_select_limit = CAST(? AS UNSIGNED), transaction_isolation = ?";

const FoundSession = Schema.Tuple([
  Schema.Struct({
    autocommit: Schema.Finite,
    zone: Schema.String,
    mode: Schema.String,
    engine: Schema.String,
    selectLimit: Schema.String,
    isolation: Schema.String,
  }),
]);

const decodeFoundSession = Schema.decodeUnknownEffect(FoundSession);

const settingsOf = ({ pool }: Pool) => {
  const { config } = pool;
  const settings = Predicate.hasProperty(config, "connectionConfig")
    ? config.connectionConfig
    : undefined;

  return Predicate.isObject(settings)
    ? Effect.succeed(
        Object.fromEntries(
          CONNECTING.flatMap((name) =>
            Predicate.hasProperty(settings, name) ? [[name, settings[name]]] : [],
          ),
        ),
      )
    : Effect.fail(
        codedError(
          "DATATAP_POOL_SETTINGS",
          "This version of mysql2 does not show how a pool connects, so changes() cannot open a connection of its own.",
        ),
      );
};

const ownPool = (options: PoolOptions) =>
  Effect.acquireRelease(
    Effect.sync(() => createPool({ ...options, charset: "utf8mb4", connectionLimit: 1 })),
    (owned) => Effect.promise(() => owned.end()),
  );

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
    readonly raw: unknown;
    readonly destroy: Effect.Effect<void>;
    readonly destroyed: Effect.Effect<boolean>;
  }
>()("@datatap/mysql/connection/MysqlClient") {
  static readonly layer = (
    location: MysqlLocation,
    database: string | undefined,
    separate = false,
  ) =>
    Layer.effect(
      MysqlClient,
      Effect.gen(function* () {
        const pool =
          "uri" in location
            ? yield* ownPool({ uri: location.uri })
            : separate
              ? yield* Effect.flatMap(settingsOf(location.pool), ownPool)
              : location.pool;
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
          typeCast: TypeCast = PLAIN_TYPES,
        ) =>
          attemptPromise(() =>
            client.query<Result>({
              sql,
              values: values && [...values],
              typeCast,
              rowsAsArray: false,
              nestTables: false,
            }),
          ).pipe(
            Effect.mapBoth({
              onSuccess: ([result]) => result,
              onFailure: (error) =>
                connectionError === undefined ? error : new DriverError({ cause: connectionError }),
            }),
          );
        const query = (sql: string, values?: ReadonlyArray<SqlValue>, typeCast?: TypeCast) =>
          send<Array<RowDataPacket>>(sql, values, typeCast);

        if ("uri" in location || separate) {
          yield* send(OWN_SESSION);
        } else {
          yield* send(ROLLBACK);

          const [session] = yield* query(FOUND_SESSION).pipe(
            Effect.flatMap((rows) =>
              decodeFoundSession(rows).pipe(Effect.mapError((cause) => new DriverError({ cause }))),
            ),
          );

          yield* send(SESSION);
          found = [
            session.autocommit,
            session.zone,
            session.mode,
            session.engine,
            session.selectLimit,
            session.isolation,
          ];
        }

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
          raw: client.connection,
          destroy: Effect.sync(() => {
            release(client, true);
          }),
          destroyed: Effect.sync(() => released === "destroyed" || connectionError !== undefined),
        });
      }),
    );
}
