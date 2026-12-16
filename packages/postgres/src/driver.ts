import { SqlDriver, createStateTable, writeWithStatements } from "@datatap/sql";
import type { OpenTransaction, SqlStatement } from "@datatap/sql";
import { Effect, Layer } from "effect";

import { PostgresClient } from "./connection.ts";
import type { PostgresLocation } from "./connection.ts";
import { postgresCatalog, postgresDialect } from "./dialect.ts";
import { quote } from "./identifiers.ts";

const CLOSED_CONNECTION_CHECK_INTERVAL = "1s";

const FIRST_VERSION_CHECKING_CLOSED_CONNECTIONS = 140_000;

const LOCK = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

const lockKey = (parts: ReadonlyArray<string>) => JSON.stringify(parts);

export const postgresDriver = (location: PostgresLocation, schema: string) =>
  Layer.effect(
    SqlDriver,
    Effect.gen(function* () {
      const dialect = postgresDialect(schema);
      const { run, destroy, destroyed } = yield* PostgresClient;

      const version = yield* run<{ readonly version: number }>(
        "SELECT current_setting('server_version_num')::int AS version",
      );
      const checksClosedConnections =
        (version.rows[0]?.version ?? 0) >= FIRST_VERSION_CHECKING_CLOSED_CONNECTIONS;

      yield* run("BEGIN");
      yield* run(LOCK, [lockKey(["datatap-setup", schema])]);
      yield* run(`CREATE SCHEMA IF NOT EXISTS ${quote(schema)}`);
      yield* run(createStateTable(dialect).sql);
      yield* run("COMMIT");

      const transaction: OpenTransaction = {
        commit: Effect.asVoid(run("COMMIT")),
        rollback: Effect.flatMap(destroyed, (gone) =>
          gone ? Effect.void : Effect.asVoid(run("ROLLBACK")),
        ),
      };

      const open = Effect.fnUntraced(
        function* (table: string) {
          yield* run("BEGIN");

          if (checksClosedConnections) {
            yield* run(
              `SET LOCAL client_connection_check_interval = '${CLOSED_CONNECTION_CHECK_INTERVAL}'`,
            );
          }

          yield* run(LOCK, [lockKey(["datatap-table", schema, table])]);

          return transaction;
        },
        Effect.onInterrupt(() => destroy),
        Effect.onError(() =>
          Effect.flatMap(destroyed, (gone) =>
            gone
              ? Effect.void
              : run("ROLLBACK").pipe(
                  Effect.ignore({
                    log: "Warn",
                    message: "Rolling back the transaction that failed to open failed",
                  }),
                ),
          ),
        ),
      );

      const execute = (statement: SqlStatement) =>
        Effect.asVoid(run(statement.sql, statement.values));

      return SqlDriver.of({
        dialect,
        catalog: postgresCatalog(dialect),
        execute,
        write: writeWithStatements(dialect, execute),
        query: (statement) =>
          Effect.map(run(statement.sql, statement.values), (result) => result.rows),
        open,
      });
    }),
  ).pipe(Layer.provide(PostgresClient.layer(location)));
