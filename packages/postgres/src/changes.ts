import type { CursorValue, Resource } from "@datatap/core";
import { changesErrorFor, changesResource as sharedChangesResource } from "@datatap/sql";
import type { ChangeFeed, SqlSource } from "@datatap/sql";
import { Context, Effect, Layer } from "effect";

import { PostgresClient } from "./connection.ts";
import { classifyChangesError } from "./failures.ts";
import { foldChanges } from "./fold.ts";
import { formatLsn, lsnOfValue, lsnValue, parseLsn } from "./lsn.ts";
import { decodeMessage } from "./pgoutput.ts";
import type { PostgresOptions } from "./postgres.ts";
import { sourceParserFor } from "./reader.ts";

export interface PostgresChangesOptions {
  readonly primaryKey: string | ReadonlyArray<string>;
  readonly publication: string;
  readonly slot?: string | undefined;
  readonly table?: string | undefined;
  readonly pageSize?: number | undefined;
  readonly maxChanges?: number | undefined;
}

type Client = Context.Service.Shape<typeof PostgresClient>;

const DEFAULT_MAX_CHANGES = 10_000;
const SLOT_NAME = /^[a-z0-9_]{1,63}$/;

const copyStart = (lsn: bigint) => ({
  token: formatLsn(lsn),
  mark: lsnValue(lsn, 0),
  stamp: (sequence: number) => lsnValue(lsn, sequence),
});

export const changesResource = (
  base: SqlSource,
  options: PostgresOptions,
  name: string,
  changes: PostgresChangesOptions,
): Resource => {
  const slot = changes.slot ?? `datatap_${name}`;
  const maxChanges = changes.maxChanges ?? DEFAULT_MAX_CHANGES;
  const schema = options.schema ?? "public";
  const primaryKey =
    typeof changes.primaryKey === "string" ? [changes.primaryKey] : [...changes.primaryKey];

  if (!SLOT_NAME.test(slot)) {
    throw new TypeError(
      `The replication slot name "${slot}" must be 1 to 63 characters of a-z, 0-9 and _. Pass slot.`,
    );
  }

  if (!(Number.isSafeInteger(maxChanges) && maxChanges > 0)) {
    throw new TypeError(`maxChanges must be a positive integer, got ${String(maxChanges)}.`);
  }

  const snapshotTable = base.table(name, {
    write: "merge",
    primaryKey,
    pageSize: changes.pageSize,
  });
  const changesError = changesErrorFor("postgres", name);

  const withClient = <A, E>(use: (client: Client) => Effect.Effect<A, E>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(PostgresClient.layer(options));

        return yield* use(Context.get(context, PostgresClient));
      }),
    );

  const lsnOf = Effect.fnUntraced(function* (rows: ReadonlyArray<{ readonly lsn: string }>) {
    return (
      parseLsn(rows[0]?.lsn ?? "") ??
      (yield* changesError(
        `The replication slot "${slot}" does not exist in this database, so the changes since the last run are gone.`,
        "Run with fullRefresh: true to load the table again and create the slot.",
      ))
    );
  });

  const moved = changesError(
    `The replication slot "${slot}" is ahead of the position this destination stored, so the changes in between are gone for it.`,
    "Run again. If it fails again, another destination follows this table through the same slot, or the slot was created again after the last run. Give each destination a slot of its own with slot, then run with fullRefresh: true.",
  );

  const flushedLsn = Effect.fnUntraced(function* ({ run }: Client) {
    const found = yield* run<{ readonly lsn: string }>(
      "SELECT confirmed_flush_lsn::text AS lsn FROM pg_replication_slots WHERE slot_name = $1 AND slot_type = 'logical' AND database = current_database()",
      [slot],
    );

    return yield* lsnOf(found.rows);
  });

  const copyPosition = Effect.fnUntraced(function* ({ run }: Client) {
    const found = yield* run<{ readonly mine: boolean; readonly database: string }>(
      "SELECT database = current_database() AS mine, database FROM pg_replication_slots WHERE slot_name = $1",
      [slot],
    );
    const existing = found.rows[0];

    if (existing?.mine === false) {
      return yield* changesError(
        `The replication slot "${slot}" belongs to the database "${existing.database}".`,
        "Slot names are shared by every database of the server. Pass slot with a name that no other database uses.",
      );
    }

    const made = yield* run<{ readonly lsn: string }>(
      "SELECT made.lsn::text AS lsn, CASE WHEN $2 THEN pg_drop_replication_slot(made.slot_name::text)::text END AS dropped FROM pg_create_logical_replication_slot(CASE WHEN $2 THEN 'datatap_tmp_' || pg_backend_pid() ELSE $1 END, 'pgoutput', $2) AS made",
      [slot, existing !== undefined],
    );

    return yield* lsnOf(made.rows);
  });

  const advance = ({ run }: Client, lsn: bigint) =>
    run(
      "SELECT pg_replication_slot_advance(slot_name::text, GREATEST($2::pg_lsn, confirmed_flush_lsn)) FROM pg_replication_slots WHERE slot_name = $1 AND database = current_database()",
      [slot, formatLsn(lsn)],
    );

  const withPublication = <A, E>(use: (client: Client) => Effect.Effect<A, E>) =>
    withClient(
      Effect.fnUntraced(function* (client) {
        const publication = yield* client.run("SELECT 1 FROM pg_publication WHERE pubname = $1", [
          changes.publication,
        ]);

        if (publication.rows.length === 0) {
          return yield* changesError(
            `The publication "${changes.publication}" does not exist.`,
            `Run CREATE PUBLICATION ${changes.publication} FOR TABLE ${name}, then run again.`,
          );
        }

        return yield* use(client);
      }),
    );

  const start = withPublication((client) => Effect.map(copyPosition(client), copyStart));

  const resume = (token: string) =>
    withPublication(
      Effect.fnUntraced(function* (client) {
        const lsn = parseLsn(token);

        if (lsn === undefined) {
          return undefined;
        }

        return (yield* flushedLsn(client)) > lsn ? yield* moved : copyStart(lsn);
      }),
    );

  const read = (lastValue: CursorValue) =>
    withClient(
      Effect.fnUntraced(function* (client) {
        const cursor = lsnOfValue(lastValue);

        if (cursor === undefined) {
          return yield* changesError(
            `The stored cursor "${String(lastValue)}" is not a log position.`,
            "Run with fullRefresh: true to load the table again from a new slot.",
          );
        }

        yield* advance(client, cursor);

        const end = yield* lsnOf(
          (yield* client.run<{ readonly lsn: string }>(
            "SELECT (CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_flush_lsn() END)::text AS lsn",
          )).rows,
        );
        const peeked = yield* client.run<{ readonly data: Uint8Array }>(
          "SELECT data FROM pg_logical_slot_peek_binary_changes($1, NULL, $2::int, 'proto_version', '1', 'publication_names', $3)",
          [slot, maxChanges, changes.publication],
        );

        if ((yield* flushedLsn(client)) !== cursor) {
          return yield* moved;
        }

        const folded = foldChanges(
          peeked.rows.map((row) => decodeMessage(row.data)),
          { schema, name },
          primaryKey,
          sourceParserFor,
        );

        if (folded.kind === "fault") {
          return yield* changesError(folded.message, folded.hint);
        }

        const reached = peeked.rows.length < maxChanges ? end : (folded.lastCommit ?? cursor);

        return {
          reached: lsnValue(reached, 0),
          records: folded.records,
          deletes: folded.deletes,
          inLogOrder: true,
        };
      }),
    );

  const feed: ChangeFeed = { start, resume, read };

  return sharedChangesResource({
    source: "postgres",
    name,
    primaryKey,
    table: changes.table,
    copy: snapshotTable,
    feed,
    classify: classifyChangesError,
  });
};
