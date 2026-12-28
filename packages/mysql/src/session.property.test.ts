import { datatap, resource } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { createPool } from "mysql2/promise";
import type { Pool } from "mysql2/promise";
import { inject } from "vite-plus/test";

import { mysql } from "./mysql.ts";
import { freshName, quoted, withPool } from "./readback.test-utils.ts";

const mysqlUrl = inject("mysqlUrl");

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const AppSession = Schema.Struct({
  charset: Schema.Literals(["LATIN1_SWEDISH_CI", "UTF8MB4_GENERAL_CI"]),
  zoneMinutes: intBetween(-12 * 60, 13 * 60),
  mode: Schema.Literals(["", "ANSI_QUOTES", "TRADITIONAL", "PIPES_AS_CONCAT,NO_ZERO_DATE"]),
  autocommit: intBetween(0, 1),
  app: intBetween(-1000, 1000),
  write: Schema.Literals(["append", "merge", "replace"]),
  records: intBetween(0, 4),
  limit: Schema.Literals(["1", "200", "18446744073709551615"]),
  isolation: Schema.Literals([
    "READ-UNCOMMITTED",
    "READ-COMMITTED",
    "REPEATABLE-READ",
    "SERIALIZABLE",
  ]),
});

const offsetOf = (minutes: number) => {
  const sign = minutes < 0 ? "-" : "+";
  const absolute = Math.abs(minutes);

  return `${sign}${String(Math.floor(absolute / 60)).padStart(2, "0")}:${String(absolute % 60).padStart(2, "0")}`;
};

const onlyConnection = async (pool: Pool, sql: string, values: Array<string | number> = []) => {
  const connection = await pool.getConnection();

  try {
    const [rows] = await connection.query(sql, values);

    return rows;
  } finally {
    connection.release();
  }
};

const LOOK =
  "SELECT CONNECTION_ID() AS id, @@session.time_zone AS zone, @@session.sql_mode AS mode, @@session.autocommit AS autocommit, @@session.character_set_client AS charset, @app AS app, CAST(@@session.sql_select_limit AS CHAR) AS selectLimit, @@session.transaction_isolation AS isolation, ? AS text, IS_USED_LOCK(SHA2(CONCAT_WS('/', 'datatap-table', ?, 'items'), 256)) AS locked";

describe("a MySQL pool the app owns", () => {
  it.effect.prop(
    "gets back each connection with the session the app left on it, whatever datatap loaded",
    [AppSession],
    ([app]) =>
      Effect.promise(async () => {
        const database = freshName("session");
        const owned = createPool({ uri: mysqlUrl, connectionLimit: 1, charset: app.charset });

        try {
          await onlyConnection(
            owned,
            "SET time_zone = ?, sql_mode = ?, autocommit = ?, @app = ?, sql_select_limit = CAST(? AS UNSIGNED), transaction_isolation = ?",
            [
              offsetOf(app.zoneMinutes),
              app.mode,
              app.autocommit,
              app.app,
              app.limit,
              app.isolation,
            ],
          );

          const before = await onlyConnection(owned, LOOK, ["é ü ß", database]);

          await datatap({ destination: mysql({ pool: owned, database }) }).run(
            resource("items", {
              write: app.write,
              primaryKey: "id",
              load: () => Array.from({ length: app.records }, (_, id) => ({ id })),
            }),
          );

          const after = await onlyConnection(owned, LOOK, ["é ü ß", database]);
          const stage = await onlyConnection(
            owned,
            `SELECT 1 FROM ${quoted(database)}.\`_datatap_stage\``,
          ).then(
            () => "present",
            (error: unknown) => String(Object(error).code),
          );

          expect({ after, stage }).toStrictEqual({ after: before, stage: "ER_NO_SUCH_TABLE" });
        } finally {
          await owned.end();
          await withPool(mysqlUrl, (admin) =>
            admin.query(`DROP DATABASE IF EXISTS ${quoted(database)}`),
          );
        }
      }),
    { arbitrary: { runs: 15 }, timeout: 60_000 },
  );
});
