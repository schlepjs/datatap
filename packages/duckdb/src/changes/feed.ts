import {
  changesErrorFor,
  changeStamp,
  lsnColumnTaken,
  LSN_FIELD,
  sqlSource,
  stripLoadId,
} from "@datatap/sql";
import type { ChangeFeed, SourceRow } from "@datatap/sql";
import { Effect, Layer, Predicate, Schema } from "effect";

import { DuckdbConnection } from "../connection.ts";
import type { DuckdbLocation } from "../connection.ts";
import { duckdbDialect } from "../dialect.ts";
import { classifyDuckdbError } from "../failures.ts";
import { lakeReader } from "../reader.ts";
import {
  ColumnVersion,
  incompatibleColumn,
  Lifetime,
  liveAt,
  reachableSnapshot,
} from "./history.ts";
import { openLake } from "./lake.ts";
import type { Lake } from "./lake.ts";
import { lakePosition, readLakePosition } from "./position.ts";

export interface DuckdbFeedOptions {
  readonly location: DuckdbLocation;
  readonly name: string;
  readonly primaryKey: ReadonlyArray<string>;
  readonly maxChanges: number;
  readonly pageSize: number | undefined;
}

type Position = NonNullable<ReturnType<typeof readLakePosition>>;

const KEY_TYPES =
  /^(U?(TINYINT|SMALLINT|INTEGER)|BIGINT|UHUGEINT|VARCHAR|BOOLEAN|DATE|TIMESTAMP(_S|_MS|_NS| WITH TIME ZONE)?|UUID|DECIMAL\((\d|1[0-5]),\d+\))$/;

const REFRESH = "Run with fullRefresh: true to load the table again.";

const Database = Schema.Struct({ database: Schema.String, type: Schema.String });

const Elsewhere = Schema.Struct({ schema: Schema.String });

const Column = Schema.Struct({ table: Schema.String, column: Schema.String, type: Schema.String });

const Taken = Schema.Struct({ id: Schema.BigInt, committed: Schema.BigInt });

const Owner = Schema.Struct({
  ...Lifetime.fields,
  table: Schema.BigInt,
  uuid: Schema.String,
});

const Count = Schema.Struct({ id: Schema.BigInt, count: Schema.BigInt });

const { identifier } = duckdbDialect;

const idOf = (values: ReadonlyArray<unknown>) =>
  JSON.stringify(values, (_index, value: unknown) =>
    Predicate.isBigInt(value) ? String(value) : value,
  );

export const duckdbFeed = (options: DuckdbFeedOptions): ChangeFeed => {
  const { location, name, primaryKey, maxChanges } = options;
  const errorFor = changesErrorFor("duckdb", name);
  const changesError = (message: string, hint = REFRESH) => errorFor(message, hint);
  const taken = lsnColumnTaken(name);

  const oneKey = () =>
    changesError(
      `primaryKey (${primaryKey.join(", ")}) does not name one row of table "${name}": a key is NULL or names two rows.`,
      "Pass columns that are never NULL and name one row each, then run with fullRefresh: true.",
    );

  const restored = changesError(
    "The lake was restored from a backup: the snapshot of the last run is not in it.",
  );

  const historyFrom = Effect.fnUntraced(function* (lake: Lake, from: Position | undefined) {
    const [database, ...others] = yield* lake.select(
      Database,
      "SELECT database_name AS database, type FROM duckdb_databases() ORDER BY database_name <> current_database()",
    );

    if (database?.type !== "ducklake") {
      const attached = others.find(({ type }) => type === "ducklake");

      if (database !== undefined && attached !== undefined) {
        return yield* changesError(
          `changes() cannot follow table "${name}": datatap's own connection starts in database "${database.database}", not in the lake "${attached.database}" attached to the instance.`,
          'Open the instance on the lake itself, as in DuckDBInstance.create("ducklake:warehouse.ducklake"), and pass that one. USE in your own connection does not reach the one datatap opens.',
        );
      }

      return yield* changesError(
        `changes() cannot follow table "${name}": DuckDB keeps no history of a regular table.`,
        `Load it with table("${name}", { write: "replace" }), which also removes deleted rows, or keep the table in DuckLake.`,
      );
    }

    const columns = yield* lake.select(
      Column,
      `SELECT table_name AS "table", column_name AS "column", data_type AS type FROM duckdb_columns()
WHERE database_name = current_database() AND schema_name = current_schema() AND lower(table_name) = lower(?)
AND table_name IN (SELECT table_name FROM duckdb_tables() WHERE database_name = current_database() AND schema_name = current_schema())
ORDER BY column_index`,
      [name],
    );
    const [first] = columns;

    if (first === undefined) {
      const [elsewhere] = yield* lake.select(
        Elsewhere,
        `SELECT schema_name AS schema FROM duckdb_tables()
WHERE database_name = current_database() AND lower(table_name) = lower(?) ORDER BY schema_name LIMIT 1`,
        [name],
      );

      return yield* elsewhere === undefined
        ? changesError(
            `The lake has no table "${name}" in its current schema.`,
            "Check the name. If the table was renamed or dropped, changes() cannot follow it.",
          )
        : changesError(
            `The lake has no table "${name}" in schema "main", but it has one in schema "${elsewhere.schema}".`,
            'changes() follows only tables of schema "main". USE in your own connection does not reach the one datatap opens.',
          );
    }

    if (columns.some(({ column }) => column === LSN_FIELD)) {
      return yield* changesError(taken.message, taken.hint);
    }

    const snapshots = yield* lake.select(
      Taken,
      `SELECT snapshot_id AS id, epoch_us(snapshot_time) AS committed FROM ducklake_snapshots(current_database())
WHERE snapshot_id >= coalesce(${from?.id ?? "NULL"}, (SELECT id FROM ducklake_current_snapshot(current_database()))) ORDER BY snapshot_id`,
    );
    const current = snapshots.at(-1);

    if (current === undefined) {
      return yield* restored;
    }

    if (from !== undefined) {
      if (BigInt(snapshots.length) <= current.id - from.id) {
        return yield* changesError(
          `A snapshot between ${from.id}, which the last run read, and the current ${current.id} has expired, so the lake no longer lists every change.`,
          `${REFRESH} Expire only snapshots older than the one that the last run read.`,
        );
      }

      if (snapshots[0]?.committed !== from.committed) {
        return yield* restored;
      }
    }

    const metadata = identifier(`__ducklake_metadata_${database.database}`);
    const owners = yield* lake.select(
      Owner,
      `SELECT t.table_id AS "table", CAST(t.table_uuid AS VARCHAR) AS uuid, t.begin_snapshot AS born, t.end_snapshot AS ended
FROM ${metadata}.ducklake_table t JOIN ${metadata}.ducklake_schema s ON s.schema_id = t.schema_id
WHERE s.schema_name = current_schema() AND t.table_name = ? AND t.begin_snapshot <= ${current.id}
AND CAST(t.table_uuid AS VARCHAR) IN (SELECT CAST(table_uuid AS VARCHAR) FROM ducklake_table_info(current_database()))`,
      [first.table],
    );
    const owner = owners.find((entry) => liveAt(entry, current.id));

    if (owner === undefined) {
      return yield* changesError(
        `Cannot find the column history of table "${name}" in ${metadata}.`,
        "A lake attached with METADATA_SCHEMA or METADATA_CATALOG is not supported.",
      );
    }

    if (from !== undefined && from.table !== owner.uuid) {
      return yield* changesError(
        `Table "${name}" is not the table of the last run: it was dropped and made again, or another table took its name.`,
      );
    }

    const keys = yield* Effect.forEach(
      primaryKey,
      (key, at) => {
        const index = columns.findIndex(({ column }) => column === key);
        const type = columns[index]?.type ?? "";

        if (index === -1 || primaryKey.indexOf(key) !== at) {
          return changesError(
            `primaryKey (${primaryKey.join(", ")}) does not name columns of table "${name}" once each.`,
            "Pass the names of the columns that identify one row.",
          );
        }

        return KEY_TYPES.test(type)
          ? Effect.succeed({ name: key, index })
          : changesError(
              `Column "${key}" of table "${name}" has type ${type}, which changes() cannot use as a key.`,
              "Use an integer up to BIGINT or UHUGEINT, text, boolean, date, timestamp, UUID, or decimal column of at most 15 digits.",
            );
      },
      { concurrency: 1 },
    );

    return {
      table: first.table,
      owner,
      owners: owners.filter(({ uuid }) => uuid === owner.uuid),
      current,
      snapshots,
      keys,
      metadata,
    };
  });

  type History = Effect.Success<ReturnType<typeof historyFrom>>;

  const changeRows = (history: History, from: bigint, to: bigint) => {
    const width = Math.max(...history.keys.map(({ index }) => index)) + 1;
    const aliases = Array.from({ length: width }, (_, index) => `_datatap_c${index}`);

    return `ducklake_table_changes(current_database(), current_schema(), '${history.table.replaceAll("'", "''")}', ${from}, ${to})
AS _datatap_changes(_datatap_s, _datatap_r, _datatap_t, ${aliases.join(", ")}) WHERE _datatap_s > ${from}`;
  };

  const copyAt = (snapshot: bigint) =>
    sqlSource({
      name: "duckdb",
      reader: lakeReader(snapshot).pipe(Layer.provide(DuckdbConnection.layer(location))),
      classify: classifyDuckdbError,
    }).table(name, { write: "merge", primaryKey, pageSize: options.pageSize });

  const copyStart = (token: string, snapshot: bigint) => ({
    token,
    mark: token,
    stamp: changeStamp(snapshot),
    copy: copyAt(snapshot),
  });

  const changesSince = Effect.fnUntraced(function* (lake: Lake, from: Position) {
    const history = yield* historyFrom(lake, from);
    const versions = yield* lake.select(
      ColumnVersion,
      `SELECT column_id AS "column", column_name AS name, column_type AS type, parent_column AS parent,
initial_default AS "initialDefault", begin_snapshot AS born, end_snapshot AS ended
FROM ${history.metadata}.ducklake_column WHERE table_id = ${history.owner.table} AND begin_snapshot <= ${history.current.id}`,
    );
    const broken = incompatibleColumn(versions, from.id, history.current.id);

    if (broken !== undefined) {
      return yield* changesError(
        `Column "${broken}" of table "${name}" was dropped, renamed, retyped, added with a default or added inside a list, a map or a deeply nested struct, so rows that no change names would keep old values.`,
      );
    }

    const named = history.snapshots.filter(({ id }) =>
      history.owners.some((entry) => liveAt(entry, id)),
    );
    const counts = yield* lake.select(
      Count,
      `SELECT CAST(_datatap_s AS BIGINT) AS id, count(*) AS count FROM ${changeRows(history, from.id, history.current.id)} GROUP BY _datatap_s`,
    );
    const to = reachableSnapshot(from, named, counts, maxChanges);
    const reached = lakePosition(history.owner.uuid, to);

    const select = history.keys.map(
      ({ name: key, index }) => `_datatap_c${index} AS ${identifier(key)}`,
    );
    const changed = yield* lake.query({
      sql: `SELECT ${select.join(", ")} FROM ${changeRows(history, from.id, to.id)}`,
      values: [],
    });
    const keys = new Map(
      changed.map((row) => {
        const key = primaryKey.map((column) => row[column] ?? null);

        return [idOf(key), key];
      }),
    );
    const matches = history.keys.map(
      ({ name: key, index }) =>
        `_datatap_row.${identifier(key)} IS NOT DISTINCT FROM _datatap_changed._datatap_c${index}`,
    );
    const current = yield* lake.query({
      sql: `SELECT _datatap_row.* FROM (SELECT * FROM ${identifier(history.table)} AT (VERSION => ${to.id})) AS _datatap_row
SEMI JOIN (SELECT * FROM ${changeRows(history, from.id, to.id)}) AS _datatap_changed ON ${matches.join(" AND ")}`,
      values: [],
    });
    const rows = new Map<string, SourceRow>();

    for (const row of stripLoadId(current)) {
      const id = idOf(primaryKey.map((column) => row[column] ?? null));

      if (rows.has(id)) {
        return yield* oneKey();
      }

      rows.set(id, row);
    }

    const stamp = changeStamp(to.id);
    const deletes = new Set<SourceRow>();
    const records: Array<SourceRow> = [];

    for (const [id, key] of keys) {
      const row = rows.get(id);

      if (key.includes(null)) {
        if (row !== undefined) {
          return yield* oneKey();
        }

        continue;
      }

      const record = {
        ...(row ?? Object.fromEntries(primaryKey.map((column, at) => [column, key[at] ?? null]))),
        [LSN_FIELD]: stamp(records.length),
      };

      if (row === undefined) {
        deletes.add(record);
      }

      records.push(record);
    }

    return { reached, records, deletes };
  });

  const inLake = <A, E>(use: (lake: Lake) => Effect.Effect<A, E>) =>
    Effect.scoped(Effect.flatMap(openLake(location), use));

  return {
    start: inLake(
      Effect.fnUntraced(function* (lake) {
        const history = yield* historyFrom(lake, undefined);
        const keys = history.keys.map(({ name: key }) => identifier(key));
        const repeated = yield* lake.query({
          sql: `SELECT 1 AS found FROM ${identifier(history.table)} AT (VERSION => ${history.current.id})
GROUP BY ${keys.join(", ")} HAVING count(*) > 1 OR ${keys.map((key) => `${key} IS NULL`).join(" OR ")} LIMIT 1`,
          values: [],
        });

        if (repeated.length > 0) {
          return yield* oneKey();
        }

        return copyStart(lakePosition(history.owner.uuid, history.current), history.current.id);
      }),
    ),
    resume: (token) => {
      const from = readLakePosition(token);

      return from === undefined
        ? Effect.undefined
        : inLake((lake) => Effect.as(historyFrom(lake, from), copyStart(token, from.id)));
    },
    read: Effect.fnUntraced(function* (cursor) {
      const from = readLakePosition(cursor);

      if (from === undefined) {
        return yield* changesError(
          `The stored cursor "${String(cursor)}" is not a position in the lake.`,
        );
      }

      return yield* inLake((lake) => changesSince(lake, from));
    }),
  };
};
