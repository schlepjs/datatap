import { decodeOrFail } from "@datatap/core/internal";
import {
  changesErrorFor,
  changeStamp,
  lsnColumnTaken,
  LSN_FIELD,
  sqlSource,
  stripLoadId,
} from "@datatap/sql";
import type { ChangeFeed, SourceRow } from "@datatap/sql";
import { Context, Effect, Layer, Random, Schema } from "effect";

import { MysqlClient } from "../connection.ts";
import { mysqlDialect } from "../dialect.ts";
import type { MysqlOptions } from "../mysql.ts";
import { classifyChangesError, codedError } from "../failures.ts";
import { mysqlReader, mysqlReading, readRows } from "../reader.ts";
import { REFRESH_HINT } from "./bytes.ts";
import { sourceChecks } from "./checks.ts";
import type { Checked } from "./checks.ts";
import { dumpBinlog } from "./dump.ts";
import { sameName } from "./classifier.ts";
import { binlogFold } from "./fold.ts";
import type { FoldOptions } from "./fold.ts";
import { countGtids, firstMissingGtid, formatGtidSet, parseGtidSet } from "./gtid.ts";
import type { GtidSet } from "./gtid.ts";
import { formatPosition, holdsGtid, readPosition, tablePath, withoutGtid } from "./position.ts";
import type { Position } from "./position.ts";
import type { Key } from "./rows.ts";

type Client = (typeof MysqlClient)["Service"];

const KEYS_PER_STATEMENT = 500;
const FIRST_SERVER_ID = 2 ** 31;
const LAST_SERVER_ID = 2 ** 32 - 2;

const comparable = (checked: Checked, anchor: Position["anchor"]) =>
  holdsGtid(checked.purged, anchor) ? [] : [anchor];

const pathOf = ({ database, table }: Checked) => tablePath(database, table);

const Files = Schema.Array(Schema.Struct({ Log_name: Schema.String }));

const FirstEvents = Schema.Array(Schema.Struct({ Event_type: Schema.String, Info: Schema.String }));

const FIRST_EVENTS = 3;

const Held = Schema.Tuple([Schema.Struct({ held: Schema.Finite })]);

const newestOf = ({ executed, purged }: Checked) =>
  Effect.fnUntraced(function* (client: Client) {
    const files = yield* client.query("SHOW BINARY LOGS").pipe(Effect.flatMap(decodeOrFail(Files)));

    for (const file of files.toReversed()) {
      const events = yield* client
        .query("SHOW BINLOG EVENTS IN ? LIMIT ?", [file.Log_name, FIRST_EVENTS])
        .pipe(Effect.flatMap(decodeOrFail(FirstEvents)));
      const before = parseGtidSet(
        events.find((event) => event.Event_type === "Previous_gtids")?.Info ?? "",
      );
      const newest = [...executed].flatMap(([uuid, intervals]) => {
        const written = new Map([[uuid, intervals]]);
        const last = { uuid, gno: (intervals.at(-1)?.[1] ?? 0n) - 1n };

        return before.kind === "set" &&
          firstMissingGtid(written, before.set) !== undefined &&
          !holdsGtid(purged, last)
          ? [last]
          : [];
      });

      if (newest.length > 0) {
        return newest;
      }
    }

    return [];
  });

const idOf = (values: ReadonlyArray<unknown>) => JSON.stringify(values.map(String));

export const mysqlFeed = (
  options: MysqlOptions,
  name: string,
  primaryKey: ReadonlyArray<string>,
  maxChanges: number,
  pageSize: number | undefined,
): ChangeFeed => {
  const changesError = changesErrorFor("mysql", name);
  const taken = lsnColumnTaken(name);
  const check = sourceChecks(name, primaryKey);

  const holding = (set: GtidSet, database: string | undefined) =>
    Layer.effect(
      MysqlClient,
      Effect.gen(function* () {
        const client = yield* MysqlClient;
        const [{ held }] = yield* client
          .query("SELECT GTID_SUBSET(?, @@global.gtid_executed) AS held", [formatGtidSet(set)])
          .pipe(Effect.flatMap(decodeOrFail(Held)));

        return held === 1
          ? client
          : yield* codedError(
              "DATATAP_SERVER_BEHIND",
              "This connection reached a server that lacks transactions which another connection of the run has seen.",
            );
      }),
    ).pipe(Layer.provide(MysqlClient.layer(options, database, true)));

  const withClient = <A, E>(
    use: (client: Client) => Effect.Effect<A, E>,
    seen: GtidSet = new Map(),
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(holding(seen, options.database));

        return yield* use(Context.get(context, MysqlClient));
      }),
    );

  const checkedAt = Effect.fnUntraced(function* (from: Pick<Position, "table" | "set">) {
    const checked = yield* withClient(check);

    if (!sameName(from.table, pathOf(checked), checked.ignoresCase)) {
      return yield* changesError(
        `The stored position is of another table: ${from.table}, not ${pathOf(checked)}.`,
        REFRESH_HINT,
      );
    }

    const purged = firstMissingGtid(checked.purged, from.set);

    if (purged !== undefined) {
      return yield* changesError(
        `MySQL purged the binary log that holds transaction ${purged}, so the changes since the last run are gone.`,
        "Run with fullRefresh: true to load the table again, and keep the log longer with binlog_expire_logs_seconds.",
      );
    }

    const unknown = firstMissingGtid(from.set, checked.executed);

    if (unknown !== undefined) {
      return yield* changesError(
        `This server does not have transaction ${unknown}, which the position of this copy holds.`,
        "Follow the server the table was copied from or one that has its transactions, or run with fullRefresh: true.",
      );
    }

    return checked;
  });

  const folded = Effect.fnUntraced(function* (
    checked: Checked,
    range: Pick<FoldOptions, "from" | "until" | "anchors" | "maxChanges">,
  ) {
    const result = yield* withClient(
      Effect.fnUntraced(function* (client) {
        yield* client.execute("SET @source_binlog_checksum = @@global.binlog_checksum");

        const serverId = yield* Random.nextIntBetween(FIRST_SERVER_ID, LAST_SERVER_ID);
        const fold = binlogFold({ ...checked, ...range });
        const set = range.anchors.reduce(withoutGtid, range.from);

        yield* dumpBinlog(client.raw, { serverId, set }, fold.push).pipe(
          Effect.ensuring(client.destroy),
        );

        return fold.result();
      }),
      checked.executed,
    );

    if (result.kind === "fault") {
      return yield* changesError(result.message, result.hint);
    }

    return result;
  });

  const anchorIn = (checked: Checked, set: GtidSet, anchors: FoldOptions["anchors"]) =>
    anchors.length === 0
      ? Effect.undefined
      : Effect.map(
          folded(checked, { from: set, until: set, anchors, maxChanges: 0 }),
          (found) => found.anchor,
        );

  const copyStart = (checked: Checked, position: Position) => ({
    token: formatPosition(position),
    mark: formatPosition(position),
    stamp: changeStamp(countGtids(position.set)),
    copy: sqlSource({
      name: "mysql",
      reader: mysqlReader(holding(position.set, checked.database)),
      classify: classifyChangesError,
    }).table(checked.table, { write: "merge", primaryKey, pageSize }),
  });

  const rowsOf = (checked: Checked, keys: ReadonlyArray<Key>) =>
    withClient(
      Effect.fnUntraced(function* (client) {
        const dialect = mysqlDialect(checked.database);
        const reading = yield* mysqlReading(client, checked.database)(checked.table);
        const matching = (key: Key) =>
          key.flatMap(({ param }, index) => {
            const name = checked.keys[index]?.name;

            return name === undefined ? [] : [reading.keyCondition(name, "=", "?", param)];
          });
        const found = new Map<string, SourceRow>();

        for (let at = 0; at < keys.length; at += KEYS_PER_STATEMENT) {
          const chunk = keys.slice(at, at + KEYS_PER_STATEMENT);
          const rows = yield* readRows(
            client,
            `SELECT ${reading.columns} FROM ${dialect.table(checked.table)} WHERE ${chunk.map((key) => `(${matching(key).join(" AND ")})`).join(" OR ")}`,
            chunk.flatMap((key) => key.map((part) => part.param)),
          );

          for (const row of stripLoadId(rows)) {
            found.set(idOf(checked.keys.map((key) => row[key.name])), row);
          }
        }

        return found;
      }),
      checked.executed,
    );

  const changesSince = Effect.fnUntraced(function* (checked: Checked, from: Position) {
    const found = yield* folded(checked, {
      from: from.set,
      until: checked.executed,
      anchors: comparable(checked, from.anchor),
      maxChanges,
    });
    const rows: ReadonlyMap<string, SourceRow> =
      found.keys.length === 0 ? new Map() : yield* rowsOf(checked, found.keys);

    if ([...rows.values()].some((row) => LSN_FIELD in row)) {
      return yield* changesError(taken.message, taken.hint);
    }

    const stamp = changeStamp(countGtids(found.reached));
    const deletes = new Set<SourceRow>();
    const records = found.keys.map((key, sequence) => {
      const row = rows.get(idOf(key.map((part) => part.value)));
      const record = {
        ...(row ??
          Object.fromEntries(checked.keys.map(({ name }, index) => [name, key[index]?.value]))),
        [LSN_FIELD]: stamp(sequence),
      };

      if (row === undefined) {
        deletes.add(record);
      }

      return record;
    });
    const reached = formatPosition({
      ...from,
      set: found.reached,
      anchor: found.anchor ?? from.anchor,
    });

    return { reached, records, deletes };
  });

  return {
    start: Effect.gen(function* () {
      const checked = yield* withClient(check);
      const newest = yield* withClient(newestOf(checked), checked.executed);
      const anchor = yield* anchorIn(checked, checked.executed, newest);

      if (anchor === undefined) {
        return yield* changesError(
          "The server's binary log holds no transaction with a GTID yet, so datatap could not notice later that the log was reset.",
          "Commit any write on the server, then run again.",
        );
      }

      const position = { table: pathOf(checked), set: checked.executed, anchor };

      return copyStart(checked, position);
    }),
    resume: (token) => {
      const from = readPosition(token);

      return from === undefined
        ? Effect.undefined
        : Effect.gen(function* () {
            const checked = yield* checkedAt(from);

            yield* anchorIn(checked, from.set, comparable(checked, from.anchor));

            return copyStart(checked, from);
          });
    },
    read: Effect.fnUntraced(function* (cursor) {
      const from = readPosition(cursor);

      if (from === undefined) {
        return yield* changesError(
          `The stored cursor "${String(cursor)}" is not a position in the binary log.`,
          "Run with fullRefresh: true to load the table again.",
        );
      }

      const checked = yield* checkedAt(from);

      return yield* changesSince(checked, from);
    }),
  };
};
