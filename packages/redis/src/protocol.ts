import { DescribedError } from "@datatap/core";
import type { Row, TableSchema } from "@datatap/core";
import {
  attempt,
  attemptPromise,
  DriverError,
  hasNoRows,
  observeInState,
} from "@datatap/core/internal";
import type { EffectConnection, EffectTransaction } from "@datatap/core/internal";
import { Effect, Random, Schema } from "effect";

import type { RedisClient } from "./client.ts";
import type { Entry } from "./entry.ts";
import { CommitOutcomeUnknown, StagedRowsExpired, StateConflict } from "./failures.ts";
import { DeleteKeyNeedsNonKeyColumn, MissingKey } from "./key-failures.ts";
import type { Keyspace } from "./names.ts";
import { COMMIT, STAGE, TOMBSTONE } from "./scripts.ts";
import { encodeRow, inUtc } from "./values.ts";

export type Entries = Readonly<Record<string, Entry>>;

type Phase =
  | { readonly kind: "idle" }
  | {
      readonly kind: "claimed";
      readonly table: string;
      readonly version: number;
      readonly transaction: string;
    }
  | { readonly kind: "closed" };

const STAGE_TTL_MS = 3_600_000;

const decodeOrFail = <A, I>(schema: Schema.Codec<A, I>) => {
  const decode = Schema.decodeUnknownEffect(schema);

  return (input: unknown) =>
    decode(input).pipe(Effect.mapError((cause) => new DriverError({ cause })));
};

const decodeClaim = decodeOrFail(
  Schema.Tuple([Schema.NullOr(Schema.String), Schema.NullOr(Schema.String)]),
);

const decodeState = decodeOrFail(Schema.NullOr(Schema.String));

const decodeAdded = decodeOrFail(Schema.Int);

const decodeOutcome = decodeOrFail(Schema.Literals(["ok", "conflict", "stage-lost"]));

const hexDigits = Effect.map(Random.nextIntBetween(0, 16 ** 6), (value) =>
  value.toString(16).padStart(6, "0"),
);

const newTransactionId = Effect.map(Effect.all([hexDigits, hexDigits]), (parts) => parts.join(""));

const entryOf = (entries: Entries, table: string) =>
  Object.hasOwn(entries, table) ? entries[table] : undefined;

const keyParts = (entries: Entries, table: TableSchema, row: Row) => {
  const configured = entryOf(entries, table.name);

  if (configured !== undefined) {
    return configured.key(row);
  }

  const primaryKey = table.columns.filter((column) => column.primaryKey);

  if (primaryKey.length === 0) {
    throw new MissingKey({
      table: table.name,
      message: `${table.name} has no primary key and no entry, so its rows have no Redis key.`,
    });
  }

  return [table.name, ...primaryKey.map(({ name, type }) => inUtc(type, row[name]))];
};

const keyColumnsOnly = (table: TableSchema, key: Row): Row => {
  const own: ReadonlyMap<PropertyKey, Row[string]> = new Map(Object.entries(key));

  return new Proxy(key, {
    get: (_target, name) => {
      if (!own.has(name)) {
        throw new DeleteKeyNeedsNonKeyColumn({
          table: table.name,
          message: `The key function of ${table.name} reads ${String(name)}, which is not a primary-key column, so a delete cannot tell which key the row was written under.`,
        });
      }

      return own.get(name);
    },
  });
};

const transaction = (client: RedisClient, keys: Keyspace, entries: Entries): EffectTransaction => {
  let phase: Phase = { kind: "idle" };
  let staged = 0;
  let replace = false;
  let written: string | undefined;

  const send = (args: Array<string>) => attemptPromise(() => client.sendCommand(args));

  const stageWith = (fieldsOf: (table: TableSchema, rows: ReadonlyArray<Row>) => Array<string>) =>
    Effect.fnUntraced(function* (table: TableSchema, rows: ReadonlyArray<Row>) {
      if (phase.kind !== "claimed") {
        return yield* new DriverError({
          cause: new DescribedError({
            message: "A Redis transaction writes only after it claims its table.",
          }),
        });
      }

      const stage = keys.stage(phase.transaction);
      const fields = yield* attempt(() => fieldsOf(table, rows));

      staged += yield* send(["EVAL", STAGE, "1", stage, String(STAGE_TTL_MS), ...fields]).pipe(
        Effect.flatMap(decodeAdded),
      );
    });

  const write = stageWith((table, rows) =>
    rows.flatMap((row) => [keys.row(keyParts(entries, table, row)), encodeRow(table, row)]),
  );

  const remove = stageWith((table, rows) =>
    rows.flatMap((row) => [
      keys.row(keyParts(entries, table, keyColumnsOnly(table, row))),
      TOMBSTONE,
    ]),
  );

  const commit = Effect.fnUntraced(function* () {
    const current = phase;

    if (current.kind !== "claimed") {
      return;
    }

    phase = { kind: "closed" };

    const { table } = current;
    const stage = keys.stage(current.transaction);
    const abandon = send(["UNLINK", stage]).pipe(
      Effect.ignore({
        log: "Warn",
        message: "Could not remove the staged rows of a commit that did not land",
      }),
    );

    if (written === undefined) {
      return yield* abandon;
    }

    const promote = send([
      "EVAL",
      COMMIT,
      "3",
      keys.state(table),
      keys.index(table),
      stage,
      current.transaction,
      String(current.version),
      String(staged),
      replace ? "1" : "0",
      String(entryOf(entries, table)?.ttlMs ?? ""),
      written,
    ]).pipe(Effect.flatMap(decodeOutcome));
    const unknown = (reason: string) =>
      new DriverError({
        cause: new CommitOutcomeUnknown({
          table,
          message: `Redis did not confirm the commit of ${table}: ${reason}`,
        }),
      });
    const outcome = yield* promote.pipe(
      Effect.catch((error) =>
        promote.pipe(
          Effect.mapError((second) =>
            unknown(`${String(error.cause)}, then ${String(second.cause)}`),
          ),
          Effect.filterOrFail(
            (resent) => resent !== "conflict",
            () => unknown(`${String(error.cause)}, and another run committed before the resend.`),
          ),
        ),
      ),
      Effect.tapError(() => abandon),
    );

    if (outcome === "ok") {
      return;
    }

    yield* abandon;

    return yield* new DriverError({
      cause:
        outcome === "conflict"
          ? new StateConflict({
              table,
              message: `Another run committed version ${current.version + 1} of ${table} first.`,
            })
          : new StagedRowsExpired({
              table,
              message: `The rows staged for ${table} were gone at the commit.`,
            }),
    });
  });

  return {
    observe: observeInState,
    hasRows: hasNoRows,
    claim: Effect.fnUntraced(function* (table: string) {
      if (phase.kind !== "idle") {
        return yield* new DriverError({
          cause: new DescribedError({ message: "A Redis transaction claims one table, once." }),
        });
      }

      const [version, state] = yield* send(["HMGET", keys.state(table), "version", "state"]).pipe(
        Effect.flatMap(decodeClaim),
      );

      phase = {
        kind: "claimed",
        table,
        version: Number(version ?? 0),
        transaction: yield* newTransactionId,
      };

      return state ?? undefined;
    }),
    applySchemaChanges: () => Effect.void,
    truncate: () =>
      Effect.sync(() => {
        replace = true;
      }),
    insert: write,
    upsert: write,
    delete: remove,
    writeState: (_table, state) =>
      Effect.sync(() => {
        written = state;
      }),
    commit: Effect.suspend(commit),
    rollback: Effect.suspend(() => {
      const current = phase;

      phase = { kind: "closed" };

      return current.kind === "claimed"
        ? send(["UNLINK", keys.stage(current.transaction)]).pipe(
            Effect.ignore({
              log: "Warn",
              message: "Could not remove the staged rows of a rolled back run",
            }),
          )
        : Effect.void;
    }),
  };
};

export const connection = (
  client: RedisClient,
  keys: Keyspace,
  entries: Entries,
): EffectConnection => ({
  observe: observeInState,
  readState: (table) =>
    attemptPromise(() => client.sendCommand(["HGET", keys.state(table), "state"])).pipe(
      Effect.flatMap(decodeState),
      Effect.map((state) => state ?? undefined),
    ),
  begin: Effect.sync(() => transaction(client, keys, entries)),
});
