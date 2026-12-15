import { DescribedError } from "@datatap/core";
import type { ObservedTable, Row, SchemaChange, TableSchema } from "@datatap/core";
import {
  decodeOrFail,
  DELETED_COLUMN,
  DriverError,
  newTransactionId,
  VERSION_COLUMN,
} from "@datatap/core/internal";
import type { EffectConnection, EffectTransaction } from "@datatap/core/internal";
import { Effect, Predicate, Schedule, Schema } from "effect";

import { ClickhouseClient } from "./client.ts";
import type { Client } from "./client.ts";
import { CommitNotApplied, DeleteNeedsVersionedTable, StateConflict } from "./failures.ts";
import { createMarker, MarkerJson } from "./marker.ts";
import type { Marker } from "./marker.ts";
import { listPrefixes, markerName, parseObjectName, stageName } from "./names.ts";
import { dropTable, movePartition, replacePartition, truncateTable } from "./stage.ts";
import { quoteIdentifier } from "./quoting.ts";
import {
  addColumn,
  addColumnIfAbsent,
  cloneTable,
  createLike,
  createLikeIfAbsent,
  createTable,
} from "./statements.ts";
import { observation } from "./observation.ts";
import { columnsOf, versionedEngines, versionFloor } from "./table.ts";
import { insertRows, insertTombstones, keyColumns } from "./insert.ts";
import { encodeRows } from "./values.ts";

type Pending = NonNullable<Marker["pending"]>;

interface Staged {
  readonly kind: "staged";
  readonly table: string;
  readonly version: number;
  readonly stage: string;
  readonly creates: boolean;
  readonly truncate: boolean;
  readonly rebuild: boolean;
  readonly versioned: boolean;
  readonly touched: boolean;
}

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "claimed"; readonly table: string; readonly version: number }
  | Staged
  | { readonly kind: "closed" };

const TABLE_ALREADY_EXISTS = "57";

const CANNOT_GET_CREATE_TABLE_QUERY = "390";

const absent: ObservedTable = { kind: "absent" };

const LIST_OBJECTS =
  "SELECT name, comment FROM system.tables WHERE database = currentDatabase() AND (startsWith(name, {marker:String}) OR startsWith(name, {stage:String}))";

const FIND_TABLE =
  "SELECT 1 AS present FROM system.tables WHERE database = currentDatabase() AND name = {name:String}";

const Objects = Schema.Array(Schema.Struct({ name: Schema.String, comment: Schema.String }));

const decodeObjects = decodeOrFail(Objects);

const decodeMarker = decodeOrFail(MarkerJson);

const isCode = (error: DriverError, code: string) =>
  Predicate.hasProperty(error.cause, "code") && error.cause.code === code;

const APPLY_RETRY = Schedule.spaced("25 millis");

const APPLY_RETRIES = 8;

const listObjects = Effect.fnUntraced(function* (client: Client, table: string) {
  const rows = yield* client.query(LIST_OBJECTS, listPrefixes(table));
  const objects = (yield* decodeObjects(rows)).flatMap(({ name, comment }) => {
    const parsed = parseObjectName(table, name);

    return parsed === undefined ? [] : [{ name, comment, ...parsed }];
  });
  const markers = objects.filter((object) => object.kind === "marker");
  const stages = objects.filter((object) => object.kind === "stage");
  const latest = markers.toSorted((left, right) => right.version - left.version)[0];

  return { markers, stages, latest };
});

type Listed = Effect.Success<ReturnType<typeof listObjects>>;

const exists = (client: Client, name: string) =>
  Effect.map(client.query(FIND_TABLE, { name }), (rows) => rows.length > 0);

const holdsRows = (client: Client, table: string) =>
  Effect.map(
    client.query(`SELECT 1 AS present FROM ${quoteIdentifier(table)} LIMIT 1`),
    (rows) => rows.length > 0,
  );

const stillPending = Effect.fnUntraced(function* (client: Client, pending: Pending) {
  if (!(yield* exists(client, pending.stage))) {
    return false;
  }

  return pending.truncate || (yield* holdsRows(client, pending.stage));
});

const observeColumnsOf = (client: Client, expected: TableSchema, name: string) =>
  Effect.map(columnsOf(client, name), (columns) => observation(expected, columns));

const mayCreate = ({ truncate }: { readonly truncate: boolean }, createdByRun: boolean) =>
  createdByRun || truncate;

const unmoved = Effect.fnUntraced(function* (
  client: Client,
  table: string,
  { markers, stages }: Pick<Listed, "markers" | "stages">,
  pending: Pending | undefined,
) {
  if (pending === undefined || !stages.some(({ name }) => name === pending.stage)) {
    return undefined;
  }

  const creates = mayCreate(pending, markers.length === 1);
  const applies =
    (yield* stillPending(client, pending)) && (creates || (yield* exists(client, table)));

  return { pending, creates, applies };
});

const observeAhead = Effect.fnUntraced(function* (client: Client, expected: TableSchema) {
  const listed = yield* listObjects(client, expected.name);
  const { latest } = listed;
  const pending = latest === undefined ? undefined : (yield* decodeMarker(latest.comment)).pending;
  const left = yield* unmoved(client, expected.name, listed, pending);
  const ahead = left?.applies === true ? yield* columnsOf(client, left.pending.stage) : [];

  return observation(expected, [...ahead, ...(yield* columnsOf(client, expected.name))]);
});

const apply = Effect.fnUntraced(function* (
  client: Client,
  table: string,
  pending: Pending,
  creates: boolean,
) {
  yield* Effect.gen(function* () {
    if (pending.rebuild === true) {
      return yield* client.command(cloneTable(table, pending.stage));
    }

    if (creates) {
      yield* client.command(createLikeIfAbsent(table, pending.stage));
    }

    const [staged, stored] = yield* Effect.all(
      [columnsOf(client, pending.stage), columnsOf(client, table)],
      { concurrency: 1 },
    );

    const present = new Set(stored.map(({ name }) => name));

    for (const column of staged) {
      if (!present.has(column.name)) {
        yield* client.command(addColumnIfAbsent(table, column.name, column.type));
      }
    }

    yield* client.command(
      pending.truncate
        ? replacePartition(table, pending.stage)
        : movePartition(pending.stage, table),
    );
  }).pipe(
    Effect.catch((error) =>
      Effect.flatMap(stillPending(client, pending), (open) =>
        open ? Effect.fail(error) : Effect.void,
      ),
    ),
    Effect.retry({ schedule: APPLY_RETRY, times: APPLY_RETRIES }),
  );
});

const drop = (client: Client, name: string) => client.command(dropTable(name));

const dropQuietly = (client: Client, name: string, message: string) =>
  drop(client, name).pipe(Effect.ignore({ log: "Warn", message }));

const settle = Effect.fnUntraced(function* (client: Client, table: string) {
  const listed = yield* listObjects(client, table);
  const floor = listed.latest === undefined ? yield* versionFloor(client, table) : 0;
  const { markers, stages, latest } =
    listed.latest === undefined ? yield* listObjects(client, table) : listed;

  if (latest === undefined) {
    return { version: floor, state: undefined };
  }

  const marker = yield* decodeMarker(latest.comment);
  const left = yield* unmoved(client, table, { markers, stages }, marker.pending);

  if (left !== undefined) {
    if (left.applies) {
      yield* apply(client, table, left.pending, left.creates);
    }

    yield* drop(client, left.pending.stage);
  }

  yield* Effect.forEach(
    stages.filter((stage) => stage.version <= latest.version),
    (stage) => dropQuietly(client, stage.name, "Could not drop a stage that can no longer commit"),
    { concurrency: 1, discard: true },
  );
  yield* Effect.forEach(
    markers.filter((older) => older.version < latest.version),
    (older) => dropQuietly(client, older.name, "Could not drop an outdated state marker"),
    { concurrency: 1, discard: true },
  );

  return { version: latest.version, state: marker.state };
});

const transaction = (client: Client): EffectTransaction => {
  let phase: Phase = { kind: "idle" };
  let written: string | undefined;

  const openStage = Effect.fnUntraced(function* (created: TableSchema | undefined) {
    if (phase.kind === "staged") {
      return phase;
    }

    if (phase.kind !== "claimed") {
      return yield* new DriverError({
        cause: new DescribedError({
          message: "A ClickHouse transaction writes only after it claims its table.",
        }),
      });
    }

    const { table, version } = phase;
    const transactionId = yield* newTransactionId;
    const stage = stageName(table, version + 1, transactionId);
    const begun: Staged = {
      kind: "staged",
      table,
      version,
      stage,
      creates: created !== undefined,
      truncate: false,
      rebuild: false,
      versioned: false,
      touched: false,
    };

    phase = begun;
    yield* client.command(
      created === undefined ? createLike(stage, table) : createTable(stage, created),
    );

    const staged: Staged = {
      ...begun,
      versioned: yield* versionedEngines(client, stage, table),
    };

    phase = staged;

    return staged;
  });

  const stageFor = (created: TableSchema | undefined) =>
    Effect.map(openStage(created), (staged) => {
      const touched: Staged = { ...staged, touched: true };

      phase = touched;

      return touched;
    });

  const observeThroughStage = Effect.fnUntraced(function* (expected: TableSchema) {
    const claimed = phase;
    const staged = yield* openStage(undefined).pipe(
      Effect.catchIf(
        (error) => isCode(error, CANNOT_GET_CREATE_TABLE_QUERY),
        () =>
          Effect.sync(() => {
            phase = claimed;
          }),
      ),
    );

    return staged === undefined ? absent : yield* observeColumnsOf(client, expected, staged.stage);
  });

  const applyChange = Effect.fnUntraced(function* (change: SchemaChange) {
    const { stage } = yield* stageFor(change.kind === "create-table" ? change.table : undefined);

    if (change.kind === "add-columns") {
      yield* Effect.forEach(change.columns, (column) => client.command(addColumn(stage, column)), {
        concurrency: 1,
        discard: true,
      });
    }
  });

  const write = Effect.fnUntraced(function* (table: TableSchema, rows: ReadonlyArray<Row>) {
    const { stage, version, versioned } = yield* stageFor(undefined);

    yield* client.insert(
      insertRows(stage, table, versioned ? version + 1 : undefined),
      encodeRows(table, rows),
    );
  });

  const remove = Effect.fnUntraced(function* (table: TableSchema, keys: ReadonlyArray<Row>) {
    const { stage, version, versioned } = yield* stageFor(undefined);

    if (!versioned) {
      return yield* new DriverError({
        cause: new DeleteNeedsVersionedTable({
          table: table.name,
          message: `The table ${table.name} is not a ReplacingMergeTree on ${VERSION_COLUMN} and ${DELETED_COLUMN}, so it cannot hold deleted rows.`,
        }),
      });
    }

    yield* client.insert(
      insertTombstones(stage, table, version + 1),
      encodeRows({ ...table, columns: keyColumns(table) }, keys),
    );
  });

  const commit = Effect.fnUntraced(function* () {
    const current = phase;

    if (current.kind !== "claimed" && current.kind !== "staged") {
      return;
    }

    phase = { kind: "closed" };

    const state = written;
    const staged = current.kind === "staged" ? current : undefined;
    const abandon =
      staged === undefined
        ? Effect.void
        : dropQuietly(
            client,
            staged.stage,
            "Could not drop the stage of a commit that did not land",
          );

    if (state === undefined) {
      return yield* abandon;
    }

    const next = current.version + 1;
    const pending: Pending | undefined =
      staged === undefined || !staged.touched
        ? undefined
        : { stage: staged.stage, truncate: staged.truncate, rebuild: staged.rebuild };
    const creates = staged !== undefined && mayCreate(staged, staged.creates);
    const lost = new DriverError({
      cause: new StateConflict({
        table: current.table,
        message: `Another run committed version ${next} of ${current.table} first.`,
      }),
    });

    yield* client
      .command(
        createMarker(
          markerName(current.table, next),
          pending === undefined ? { state } : { state, pending },
        ),
      )
      .pipe(
        Effect.catchIf(
          (error) => isCode(error, TABLE_ALREADY_EXISTS),
          () => Effect.andThen(abandon, Effect.fail(lost)),
        ),
      );

    const { latest, stages } = yield* listObjects(client, current.table);

    if (latest !== undefined && latest.version > next) {
      yield* abandon;

      return yield* lost;
    }

    if (pending !== undefined) {
      yield* apply(client, current.table, pending, creates).pipe(
        Effect.mapError(
          (error) =>
            new DriverError({
              cause: new CommitNotApplied({
                table: current.table,
                message: `The commit of ${current.table} is recorded, but its rows were not moved: ${String(error.cause)}`,
              }),
            }),
        ),
      );
      yield* dropQuietly(client, pending.stage, "Could not drop the stage of an applied commit");
    }

    yield* Effect.forEach(
      stages.filter((stage) => stage.version <= next && stage.name !== pending?.stage),
      (stage) =>
        dropQuietly(client, stage.name, "Could not drop a stage that can no longer commit"),
      { concurrency: 1, discard: true },
    );
  });

  return {
    observe: (expected) =>
      Effect.suspend(() =>
        phase.kind === "claimed"
          ? observeThroughStage(expected)
          : observeColumnsOf(
              client,
              expected,
              phase.kind === "staged" ? phase.stage : expected.name,
            ),
      ),
    hasRows: (table) => holdsRows(client, table),
    claim: Effect.fnUntraced(function* (table: string) {
      if (phase.kind !== "idle") {
        return yield* new DriverError({
          cause: new DescribedError({
            message: "A ClickHouse transaction claims one table, once.",
          }),
        });
      }

      const { version, state } = yield* settle(client, table);

      phase = { kind: "claimed", table, version };

      return state;
    }),
    applySchemaChanges: (changes) =>
      Effect.forEach(changes, applyChange, { concurrency: 1, discard: true }),
    truncate: Effect.fnUntraced(function* (table: TableSchema) {
      const staged = yield* stageFor(undefined);
      const rebuilds = table.writeDisposition === "merge" && !staged.versioned;

      yield* client.command(
        rebuilds
          ? createTable(staged.stage, table, "CREATE OR REPLACE TABLE")
          : truncateTable(staged.stage),
      );
      phase = {
        ...staged,
        truncate: true,
        rebuild: rebuilds,
        versioned: staged.versioned || rebuilds,
      };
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

      return current.kind === "staged"
        ? dropQuietly(client, current.stage, "Could not drop the stage of a rolled back run")
        : Effect.void;
    }),
  };
};

export const connection = Effect.gen(function* () {
  const client = yield* ClickhouseClient;

  const connected: EffectConnection = {
    observe: (expected) => observeAhead(client, expected),
    readState: (table) =>
      Effect.gen(function* () {
        const { latest } = yield* listObjects(client, table);

        return latest === undefined ? undefined : (yield* decodeMarker(latest.comment)).state;
      }),
    begin: Effect.sync(() => transaction(client)),
  };

  return connected;
});
