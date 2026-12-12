import type { Row, SchemaChange, TableSchema } from "@datatap/core";
import { DELETED_COLUMN, DriverError, VERSION_COLUMN } from "@datatap/core/internal";
import type { EffectConnection, EffectTransaction } from "@datatap/core/internal";
import { Effect, Predicate, Random, Schedule, Schema } from "effect";

import { ClickhouseClient } from "./client.ts";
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
import { isVersionedEngine } from "./engine.ts";
import { insertRows, insertTombstones, keyColumns } from "./insert.ts";
import { encodeRows } from "./values.ts";

type Client = ClickhouseClient["Service"];

type Pending = NonNullable<Marker["pending"]>;

interface Staged {
  readonly kind: "staged";
  readonly table: string;
  readonly version: number;
  readonly stage: string;
  readonly truncate: boolean;
  readonly rebuild: boolean;
  readonly versioned: boolean;
}

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "claimed"; readonly table: string; readonly version: number }
  | Staged
  | { readonly kind: "closed" };

const TABLE_ALREADY_EXISTS = "57";

const LIST_OBJECTS =
  "SELECT name, comment FROM system.tables WHERE database = currentDatabase() AND (startsWith(name, {marker:String}) OR startsWith(name, {stage:String}))";

const LIST_COLUMNS =
  "SELECT name, type FROM system.columns WHERE database = currentDatabase() AND table = {name:String} ORDER BY position";

const LIST_ENGINES =
  "SELECT engine_full FROM system.tables WHERE database = currentDatabase() AND name IN ({stage:String}, {table:String})";

const FIND_TABLE =
  "SELECT 1 AS present FROM system.tables WHERE database = currentDatabase() AND name = {name:String}";

const Objects = Schema.Array(Schema.Struct({ name: Schema.String, comment: Schema.String }));

const Engines = Schema.Array(Schema.Struct({ engine_full: Schema.String }));

const Columns = Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String }));

const Floor = Schema.Tuple([Schema.Struct({ version: Schema.FiniteFromString })]);

const decodeOrFail = <A, I>(schema: Schema.Codec<A, I>) => {
  const decode = Schema.decodeUnknownEffect(schema);

  return (input: unknown) =>
    decode(input).pipe(Effect.mapError((cause) => new DriverError({ cause })));
};

const decodeObjects = decodeOrFail(Objects);

const decodeColumns = decodeOrFail(Columns);

const decodeEngines = decodeOrFail(Engines);

const decodeMarker = decodeOrFail(MarkerJson);

const decodeFloor = decodeOrFail(Floor);

const hasVersion = (columns: ReadonlyArray<{ readonly name: string }>) =>
  columns.some(({ name }) => name === VERSION_COLUMN);

const isCode = (error: DriverError, code: string) =>
  Predicate.hasProperty(error.cause, "code") && error.cause.code === code;

const hexDigits = Effect.map(Random.nextIntBetween(0, 16 ** 6), (value) =>
  value.toString(16).padStart(6, "0"),
);

const newTransactionId = Effect.map(Effect.all([hexDigits, hexDigits]), (parts) => parts.join(""));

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

const columnsOf = (client: Client, name: string) =>
  client.query(LIST_COLUMNS, { name }).pipe(Effect.flatMap(decodeColumns));

const observeColumnsOf = (client: Client, expected: TableSchema, name: string) =>
  Effect.map(columnsOf(client, name), (columns) => observation(expected, columns));

const observeAhead = Effect.fnUntraced(function* (client: Client, expected: TableSchema) {
  const { latest, stages } = yield* listObjects(client, expected.name);
  const pending = latest === undefined ? undefined : (yield* decodeMarker(latest.comment)).pending;
  const ahead =
    pending !== undefined && stages.some(({ name }) => name === pending.stage)
      ? yield* columnsOf(client, pending.stage)
      : [];

  return observation(expected, [...ahead, ...(yield* columnsOf(client, expected.name))]);
});

const versionFloor = Effect.fnUntraced(function* (client: Client, table: string) {
  if (!hasVersion(yield* columnsOf(client, table))) {
    return 0;
  }

  const [{ version }] = yield* decodeFloor(
    yield* client.query(
      `SELECT toString(max(${quoteIdentifier(VERSION_COLUMN)})) AS version FROM ${quoteIdentifier(table)}`,
    ),
  );

  return version;
});

const versionedEngines = Effect.fnUntraced(function* (
  client: Client,
  stage: string,
  table: string,
) {
  const engines = yield* decodeEngines(yield* client.query(LIST_ENGINES, { stage, table }));

  return engines.every(({ engine_full }) => isVersionedEngine(engine_full));
});

const apply = Effect.fnUntraced(function* (client: Client, table: string, pending: Pending) {
  yield* Effect.gen(function* () {
    if (pending.rebuild === true) {
      return yield* client.command(cloneTable(table, pending.stage));
    }

    yield* client.command(createLikeIfAbsent(table, pending.stage));

    const [staged, stored] = yield* Effect.all([
      columnsOf(client, pending.stage),
      columnsOf(client, table),
    ]);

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
  const pending = marker.pending;

  if (pending !== undefined && stages.some((stage) => stage.name === pending.stage)) {
    yield* apply(client, table, pending);
    yield* drop(client, pending.stage);
  }

  yield* Effect.forEach(
    stages.filter((stage) => stage.version <= latest.version),
    (stage) => dropQuietly(client, stage.name, "Could not drop a stage that can no longer commit"),
    { discard: true },
  );
  yield* Effect.forEach(
    markers.filter((older) => older.version < latest.version),
    (older) => dropQuietly(client, older.name, "Could not drop an outdated state marker"),
    { discard: true },
  );

  return { version: latest.version, state: marker.state };
});

const transaction = (client: Client): EffectTransaction => {
  let phase: Phase = { kind: "idle" };
  let written: string | undefined;

  const stageFor = Effect.fnUntraced(function* (created: TableSchema | undefined) {
    if (phase.kind === "staged") {
      return phase;
    }

    if (phase.kind !== "claimed") {
      return yield* new DriverError({
        cause: new Error("A ClickHouse transaction writes only after it claims its table."),
      });
    }

    const { table, version } = phase;
    const stage = stageName(table, version + 1, yield* newTransactionId);
    const begun: Staged = {
      kind: "staged",
      table,
      version,
      stage,
      truncate: false,
      rebuild: false,
      versioned: false,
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

  const applyChange = Effect.fnUntraced(function* (change: SchemaChange) {
    const { stage } = yield* stageFor(change.kind === "create-table" ? change.table : undefined);

    if (change.kind === "add-columns") {
      yield* Effect.forEach(change.columns, (column) => client.command(addColumn(stage, column)), {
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
      staged === undefined
        ? undefined
        : { stage: staged.stage, truncate: staged.truncate, rebuild: staged.rebuild };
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
      yield* apply(client, current.table, pending).pipe(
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
      { discard: true },
    );
  });

  return {
    observe: (expected) =>
      Effect.suspend(() =>
        observeColumnsOf(client, expected, phase.kind === "staged" ? phase.stage : expected.name),
      ),
    hasRows: (table) => holdsRows(client, table),
    claim: Effect.fnUntraced(function* (table: string) {
      if (phase.kind !== "idle") {
        return yield* new DriverError({
          cause: new Error("A ClickHouse transaction claims one table, once."),
        });
      }

      const { version, state } = yield* settle(client, table);

      phase = { kind: "claimed", table, version };

      return state;
    }),
    applySchemaChanges: (changes) => Effect.forEach(changes, applyChange, { discard: true }),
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
