import { decodeOrFail } from "@datatap/core/internal";
import { changesErrorFor } from "@datatap/sql";
import { Effect, Schema } from "effect";

import type { MysqlClient } from "../connection.ts";
import { mysqlDialect } from "../dialect.ts";
import { parseGtidSet } from "./gtid.ts";
import type { GtidSet } from "./gtid.ts";
import type { KeyColumn } from "./rows.ts";

export interface Checked {
  readonly executed: GtidSet;
  readonly purged: GtidSet;
  readonly database: string;
  readonly table: string;
  readonly ignoresCase: boolean;
  readonly keys: ReadonlyArray<KeyColumn>;
}

type Client = (typeof MysqlClient)["Service"];

const Executed = Schema.Tuple([Schema.Struct({ executed: Schema.String })]);

const Settings = Schema.Tuple([
  Schema.Struct({
    purged: Schema.String,
    gtidMode: Schema.String,
    logBin: Schema.Finite,
    format: Schema.String,
    metadata: Schema.String,
    onError: Schema.String,
    caseMode: Schema.Finite,
  }),
]);

const Filters = Schema.Array(
  Schema.Struct({ Binlog_Do_DB: Schema.String, Binlog_Ignore_DB: Schema.String }),
);

const Tables = Schema.Array(
  Schema.Struct({
    database: Schema.String,
    name: Schema.String,
    engine: Schema.NullOr(Schema.String),
  }),
);

const KeyRows = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    type: Schema.String,
    columnType: Schema.String,
    charset: Schema.NullOr(Schema.String),
    extra: Schema.String,
    prefix: Schema.NullOr(Schema.Finite),
  }),
);

type KeyRow = (typeof KeyRows.Type)[number];

const Cascades = Schema.Array(Schema.Struct({ name: Schema.String }));

const KINDS = new Map<string, KeyColumn["kind"]>([
  ["tinyint", "int"],
  ["smallint", "int"],
  ["mediumint", "int"],
  ["int", "int"],
  ["bigint", "int"],
  ["char", "text"],
  ["varchar", "text"],
  ["binary", "binary"],
  ["varbinary", "binary"],
  ["date", "date"],
  ["datetime", "datetime"],
  ["timestamp", "timestamp"],
]);

const UTF8 = new Set(["utf8mb4", "utf8mb3", "utf8", "ascii"]);

const REFRESH_AFTER =
  "Then run with fullRefresh: true, because the log does not show what was written in the meantime.";

const GTID_MODE_HINT =
  "Run SET PERSIST enforce_gtid_consistency = ON, then SET PERSIST gtid_mode = OFF_PERMISSIVE, SET PERSIST gtid_mode = ON_PERMISSIVE and SET PERSIST gtid_mode = ON, one step at a time.";

const rows = <A, I>(
  client: Client,
  schema: Schema.Codec<A, I>,
  sql: string,
  values: ReadonlyArray<string> = [],
) => Effect.flatMap(client.query(sql, values), decodeOrFail(schema));

export const sourceChecks = (name: string, primaryKey: ReadonlyArray<string>) => {
  const changesError = changesErrorFor("mysql", name);

  const gtidSet = (text: string) => {
    const parsed = parseGtidSet(text);

    return parsed.kind === "set"
      ? Effect.succeed(parsed.set)
      : Effect.fail(
          changesError(
            parsed.kind === "tagged"
              ? "The server has tagged GTIDs, which datatap does not support."
              : `The server has a GTID set that datatap cannot read: "${text}".`,
            "Follow a server whose transactions have no tags, or load the table with table().",
          ),
        );
  };

  const settings = Effect.fnUntraced(function* (client: Client) {
    const [{ executed }] = yield* rows(
      client,
      Executed,
      "SELECT @@global.gtid_executed AS executed",
    );
    const [found] = yield* rows(
      client,
      Settings,
      "SELECT @@global.gtid_purged AS purged, @@global.gtid_mode AS gtidMode, @@global.log_bin AS logBin, @@global.binlog_format AS format, @@global.binlog_row_metadata AS metadata, @@global.binlog_error_action AS onError, @@global.lower_case_table_names AS caseMode",
    );
    const wrong = [
      {
        right: found.gtidMode === "ON",
        setting: `gtid_mode is ${found.gtidMode}`,
        hint: GTID_MODE_HINT,
      },
      {
        right: found.logBin === 1,
        setting: "log_bin is OFF",
        hint: `Remove skip-log-bin and disable-log-bin from the server options and restart MySQL. ${REFRESH_AFTER}`,
      },
      {
        right: found.format === "ROW",
        setting: `binlog_format is ${found.format}`,
        hint: "Run SET PERSIST binlog_format = ROW, then reconnect the writers.",
      },
      {
        right: found.metadata === "FULL",
        setting: `binlog_row_metadata is ${found.metadata}`,
        hint: "Run SET PERSIST binlog_row_metadata = FULL.",
      },
      {
        right: found.onError === "ABORT_SERVER",
        setting: `binlog_error_action is ${found.onError}`,
        hint: `Run SET PERSIST binlog_error_action = ABORT_SERVER. ${REFRESH_AFTER}`,
      },
    ].find(({ right }) => !right);

    if (wrong !== undefined) {
      return yield* changesError(`MySQL cannot be followed because ${wrong.setting}.`, wrong.hint);
    }

    return {
      executed: yield* gtidSet(executed),
      purged: yield* gtidSet(found.purged),
      ignoresCase: found.caseMode !== 0,
    };
  });

  const filters = Effect.fnUntraced(function* (client: Client) {
    const status = yield* rows(client, Filters, "SHOW BINARY LOG STATUS");

    if (status.some((row) => row.Binlog_Do_DB !== "" || row.Binlog_Ignore_DB !== "")) {
      return yield* changesError(
        "The server filters its binary log with binlog-do-db or binlog-ignore-db, which drops statements such as TRUNCATE by the database of the session that runs them.",
        `Remove binlog-do-db and binlog-ignore-db from the server options and restart MySQL. ${REFRESH_AFTER}`,
      );
    }
  });

  const keyColumn = (row: KeyRow) => {
    const kind = KINDS.get(row.type);
    const supported =
      kind !== undefined &&
      row.prefix === null &&
      !row.extra.includes("INVISIBLE") &&
      !row.columnType.startsWith("tinyint(1)") &&
      (kind !== "text" || UTF8.has(row.charset ?? ""));

    return supported
      ? Effect.succeed<KeyColumn>({
          name: row.name,
          kind,
          unsigned: row.columnType.includes("unsigned"),
        })
      : Effect.fail(unsupported(row.name, row.columnType));
  };

  const unsupported = (column: string, type: string) =>
    changesError(
      `The primary key column "${column}" of type ${type} cannot be followed.`,
      "Changes can be followed for keys of the types tinyint (not tinyint(1)), smallint, mediumint, int, bigint, char and varchar (utf8mb4, utf8mb3 or ascii), binary, varbinary, date, datetime and timestamp, without prefix or invisible columns. Load this table with table().",
    );

  const booleans = Effect.fnUntraced(function* (
    client: Client,
    table: string,
    columns: ReadonlyArray<KeyRow>,
  ) {
    const dialect = mysqlDialect(client.database);
    const list = columns.map((column) => `t.${dialect.identifier(column.name)}`).join(", ");
    const found: Array<string> = [];

    yield* client.query(
      `SELECT ${list} FROM (SELECT 1) AS one LEFT JOIN ${dialect.table(table)} AS t ON FALSE`,
      [],
      (field, next) => {
        if (field.type === "TINY" && field.length === 1) {
          found.push(field.name);
        }

        return next();
      },
    );

    return found;
  });

  const tableOf = Effect.fnUntraced(function* (client: Client) {
    const [table] = yield* rows(
      client,
      Tables,
      "SELECT table_schema AS `database`, table_name AS name, engine AS engine FROM information_schema.tables WHERE table_schema = ? AND table_name = ? AND table_type = 'BASE TABLE'",
      [client.database, name],
    );

    if (table === undefined) {
      return yield* changesError(
        `The table "${name}" is not a base table of the database "${client.database}".`,
        "Give changes() the name of a table.",
      );
    }

    if (table.engine !== "InnoDB") {
      return yield* changesError(
        `The table "${table.name}" uses the storage engine ${String(table.engine)}, whose rows can change without this server's binary log showing it.`,
        "Changes can be followed for InnoDB tables. Load this table with table().",
      );
    }

    yield* client.query(
      `SELECT * FROM ${mysqlDialect(client.database).table(table.name)} WHERE FALSE`,
    );

    const found = yield* rows(
      client,
      KeyRows,
      "SELECT s.column_name AS name, c.data_type AS type, c.column_type AS columnType, c.character_set_name AS charset, c.extra AS extra, s.sub_part AS prefix FROM information_schema.statistics s JOIN information_schema.columns c USING (table_schema, table_name, column_name) WHERE s.table_schema = ? AND s.table_name = ? AND s.index_name = 'PRIMARY'",
      [client.database, table.name],
    );
    const columns = primaryKey.flatMap((key) => found.filter((column) => column.name === key));

    if (columns.length !== found.length || new Set(primaryKey).size !== found.length) {
      return yield* changesError(
        `The primary key of table "${table.name}" is (${found.map((column) => column.name).join(", ")}), not (${primaryKey.join(", ")}).`,
        "Give primaryKey the columns of the table's primary key.",
      );
    }

    const keys = yield* Effect.forEach(columns, keyColumn, { concurrency: 1 });
    const [boolean] = yield* booleans(client, table.name, columns);

    if (boolean !== undefined) {
      return yield* unsupported(boolean, "tinyint(1)");
    }

    return { database: table.database, table: table.name, keys };
  });

  const cascades = Effect.fnUntraced(function* (client: Client, table: string) {
    const [first] = yield* rows(
      client,
      Cascades,
      "SELECT constraint_name AS name FROM information_schema.referential_constraints WHERE constraint_schema = ? AND table_name = ? AND (delete_rule IN ('CASCADE', 'SET NULL', 'SET DEFAULT') OR update_rule IN ('CASCADE', 'SET NULL', 'SET DEFAULT'))",
      [client.database, table],
    );

    if (first !== undefined) {
      return yield* changesError(
        `The foreign key "${first.name}" of table "${table}" can change its rows without logging them.`,
        "Replace CASCADE, SET NULL and SET DEFAULT with RESTRICT.",
      );
    }
  });

  return Effect.fnUntraced(function* (client: Client) {
    const server = yield* settings(client);

    yield* filters(client);

    const found = yield* tableOf(client);

    yield* cascades(client, found.table);

    return { ...server, ...found } satisfies Checked;
  });
};
