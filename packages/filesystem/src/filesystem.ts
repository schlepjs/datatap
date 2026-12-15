import type { Destination, Row, TableSchema } from "@datatap/core";
import {
  DriverError,
  LOAD_ID_COLUMN,
  attempt,
  attemptPromise,
  fromEffect,
  hasNoRows,
  observeInState,
} from "@datatap/core/internal";
import type { EffectTransaction } from "@datatap/core/internal";
import { Clock, Effect, Random } from "effect";

import { createEncoder } from "./encoding.ts";
import type { FileEncoder, FileFormat } from "./encoding.ts";
import { keyIndex } from "./merge.ts";
import type { KeyIndex, StoredFile } from "./merge.ts";
import { StateConflict } from "./errors.ts";
import { isConflict, loadState, stateKey } from "./state.ts";
import type { LoadedState } from "./state.ts";
import { listAll } from "./storage.ts";
import type { Storage, Upload } from "./storage.ts";

export interface OrphanCleanup {
  readonly minAgeMs?: number | undefined;
}

export interface FilesystemOptions {
  readonly storage: Storage;
  readonly format: FileFormat;
  readonly bloomFilter?: boolean | undefined;
  readonly orphanCleanup?: false | OrphanCleanup | undefined;
}

interface PendingFile {
  readonly key: string;
  readonly upload: Upload;
  size: number;
  rows: number;
  completed: boolean;
}

interface OpenFile extends PendingFile {
  readonly encoder: FileEncoder;
}

interface TableWrite {
  open: OpenFile | undefined;
  readonly files: Array<PendingFile>;
  truncated: boolean;
  merge: KeyIndex | undefined;
  loadId: string | undefined;
}

interface Manifest {
  readonly files: ReadonlyArray<StoredFile>;
  readonly obsolete: ReadonlyArray<string>;
}

const DEFAULT_MIN_AGE_MS = 60 * 60 * 1000;

const DATA_FILE = /^[^/]+-[0-9a-z]{6}\.(?:jsonl|parquet)$/;

const TEMPORARY_PREFIX = "_datatap/tmp/";

const text = new TextEncoder();

const conflictIfChanged = Effect.fnUntraced(function* (
  storage: Storage,
  table: string,
  base: LoadedState,
  error: DriverError,
) {
  const stored = yield* loadState(storage, table).pipe(Effect.option);

  if (stored._tag === "Some" && stored.value.version !== base.version) {
    const key = stateKey(table);

    return yield* new DriverError({
      cause: new StateConflict({
        key,
        message: `The state object ${key} changed since this run read it.`,
      }),
    });
  }

  return yield* error;
});

const encodeStateObject = (state: string, files: ReadonlyArray<StoredFile>) =>
  text.encode(JSON.stringify({ version: 2, state, files }));

const removeFiles = (storage: Storage, keys: ReadonlyArray<string>, message: string) =>
  Effect.forEach(
    keys,
    (key) =>
      attemptPromise(() => storage.delete(key)).pipe(Effect.ignore({ log: "Warn", message })),
    { concurrency: 1, discard: true },
  );

const fileName = (table: string, loadId: string | undefined, format: string) =>
  Effect.map(
    Random.nextIntBetween(0, 36 ** 6),
    (suffix) => `${table}/${loadId ?? "load"}-${suffix.toString(36).padStart(6, "0")}.${format}`,
  );

const loadIdOf = (rows: ReadonlyArray<Row>) => {
  const loadId = rows[0]?.[LOAD_ID_COLUMN];

  return typeof loadId === "string" ? loadId : undefined;
};

const removeOrphans = Effect.fnUntraced(
  function* (storage: Storage, table: string, minAgeMs: number) {
    const cutoff = (yield* Clock.currentTimeMillis) - minAgeMs;
    const prefix = `${table}/`;
    const [tableObjects, temporaryObjects] = yield* Effect.all(
      [listAll(storage.list(prefix)), listAll(storage.list(TEMPORARY_PREFIX))],
      { concurrency: 2 },
    );
    const current = yield* loadState(storage, table);
    const kept = new Set(current.files.map((file) => file.key));
    const orphans = [
      ...tableObjects.filter(
        (object) => !kept.has(object.key) && DATA_FILE.test(object.key.slice(prefix.length)),
      ),
      ...temporaryObjects,
    ].filter((object) => object.lastModified.getTime() < cutoff);

    yield* removeFiles(
      storage,
      orphans.map((object) => object.key),
      "Could not remove an orphaned file",
    );
  },
  Effect.ignore({ log: "Warn", message: "Could not look for orphaned files" }),
);

const transaction = (storage: Storage, options: FilesystemOptions): EffectTransaction => {
  const { format } = options;
  const bloomFilter = options.bloomFilter ?? true;
  const tables = new Map<string, TableWrite>();
  const claimed = new Map<string, LoadedState>();
  const rewrites: Array<string> = [];
  let written: { readonly table: string; readonly state: string } | undefined;

  const tableWrite = (name: string) => {
    const existing = tables.get(name);

    if (existing !== undefined) {
      return existing;
    }

    const created: TableWrite = {
      open: undefined,
      files: [],
      truncated: false,
      merge: undefined,
      loadId: undefined,
    };
    tables.set(name, created);

    return created;
  };

  const closeFile = Effect.fnUntraced(function* (entry: TableWrite) {
    const file = entry.open;

    if (file === undefined) {
      return;
    }

    entry.open = undefined;
    entry.files.push(file);
    const footer = yield* file.encoder.finish;
    yield* attemptPromise(() => file.upload.part(footer));
    file.size += footer.length;
  });

  const openFile = Effect.fnUntraced(function* (table: TableSchema, entry: TableWrite) {
    const key = yield* fileName(table.name, entry.loadId, format);
    const upload = yield* attemptPromise(() => storage.upload(key));
    const file: OpenFile = {
      key,
      upload,
      size: 0,
      rows: 0,
      completed: false,
      encoder: createEncoder(format, table, bloomFilter),
    };

    return file;
  });

  const write = Effect.fnUntraced(function* (table: TableSchema, rows: ReadonlyArray<Row>) {
    const entry = tableWrite(table.name);
    entry.loadId ??= loadIdOf(rows);

    if (
      format === "parquet" &&
      entry.open !== undefined &&
      entry.open.encoder.columns !== table.columns.length
    ) {
      yield* closeFile(entry);
    }

    const file = entry.open ?? (yield* openFile(table, entry));
    entry.open = file;
    const bytes = yield* file.encoder.encode(table, rows);
    yield* attemptPromise(() => file.upload.part(bytes));
    const firstRow = file.rows;
    file.size += bytes.length;
    file.rows += rows.length;

    return { entry, file, firstRow };
  });

  const mergeIndex = (table: TableSchema, entry: TableWrite) => {
    entry.merge ??= keyIndex(table, bloomFilter);

    return entry.merge;
  };

  const upsert = Effect.fnUntraced(function* (table: TableSchema, rows: ReadonlyArray<Row>) {
    const { entry, file, firstRow } = yield* write(table, rows);
    const merge = mergeIndex(table, entry);
    yield* attempt(() => merge.add(file.key, firstRow, rows));
  });

  const remove = Effect.fnUntraced(function* (table: TableSchema, keys: ReadonlyArray<Row>) {
    const merge = mergeIndex(table, tableWrite(table.name));
    yield* attempt(() => merge.remove(keys));
  });

  const pendingFiles = () => [...tables.values()].flatMap((entry) => entry.files);

  const openFiles = () =>
    [...tables.values()].flatMap((entry) => (entry.open === undefined ? [] : [entry.open]));

  const runKeys = () => [...pendingFiles().map((file) => file.key), ...rewrites];

  const completeFiles = Effect.fnUntraced(function* () {
    yield* Effect.forEach([...tables.values()], closeFile, { concurrency: 1, discard: true });

    for (const file of pendingFiles()) {
      yield* attemptPromise(() => file.upload.complete());
      file.completed = true;
    }
  });

  const storeRewrite = Effect.fnUntraced(function* (
    table: string,
    entry: TableWrite,
    source: StoredFile,
    bytes: Uint8Array,
  ) {
    const extension = source.key.endsWith(".parquet") ? "parquet" : "jsonl";
    const key = yield* fileName(table, entry.loadId, extension);
    const upload = yield* attemptPromise(() => storage.upload(key));
    rewrites.push(key);
    yield* attemptPromise(() => upload.part(bytes)).pipe(
      Effect.andThen(attemptPromise(() => upload.complete())),
      Effect.tapError(() =>
        attemptPromise(() => upload.abort()).pipe(
          Effect.ignore({ log: "Warn", message: "Could not abort an upload" }),
        ),
      ),
    );
    const stored: StoredFile = { key, size: bytes.length };

    return stored;
  });

  const mergeFile = Effect.fnUntraced(function* (
    table: string,
    entry: TableWrite,
    merge: KeyIndex,
    file: StoredFile,
    isNew: boolean,
  ) {
    const losers = isNew ? merge.lostRows(file.key) : yield* merge.losers(storage, file);

    if (losers.size === 0) {
      return { kept: [file], obsolete: [] };
    }

    const bytes = yield* merge.rewrite(storage, file, losers);
    const kept = bytes === undefined ? [] : [yield* storeRewrite(table, entry, file, bytes)];

    return { kept, obsolete: [file.key] };
  });

  const manifestOf = Effect.fnUntraced(function* (table: string, base: LoadedState) {
    const entry = tableWrite(table);
    const added = entry.files.map((file): StoredFile => ({ key: file.key, size: file.size }));
    const previous = entry.truncated ? [] : base.files;
    const merge = entry.merge;

    if (merge === undefined) {
      const manifest: Manifest = {
        files: [...previous, ...added],
        obsolete: entry.truncated ? base.files.map((file) => file.key) : [],
      };

      return manifest;
    }

    const merged = yield* Effect.forEach(
      [
        ...previous.map((file) => ({ file, isNew: false })),
        ...added.map((file) => ({ file, isNew: true })),
      ],
      ({ file, isNew }) => mergeFile(table, entry, merge, file, isNew),
      { concurrency: 8 },
    ).pipe(Effect.catch((error) => conflictIfChanged(storage, table, base, error)));
    const manifest: Manifest = {
      files: merged.flatMap((result) => result.kept),
      obsolete: [
        ...(entry.truncated ? base.files.map((file) => file.key) : []),
        ...merged.flatMap((result) => result.obsolete),
      ],
    };

    return manifest;
  });

  const confirmWritten = Effect.fnUntraced(function* (
    table: string,
    state: string,
    manifest: Manifest,
    error: DriverError,
  ) {
    const stored = yield* loadState(storage, table).pipe(Effect.option);

    if (stored._tag === "None") {
      return yield* error;
    }

    const ours = runKeys();
    const committed = new Set(stored.value.files.map((file) => file.key));
    const landed =
      manifest.files.some((file) => ours.includes(file.key) && committed.has(file.key)) ||
      (stored.value.state === state &&
        stored.value.files.length === manifest.files.length &&
        manifest.files.every((file) => committed.has(file.key)));

    yield* removeFiles(
      storage,
      ours.filter((key) => !committed.has(key)),
      "Could not remove the files of a failed state write",
    );

    if (!landed) {
      return yield* error;
    }
  });

  const writeManifest = Effect.fnUntraced(function* (
    table: string,
    state: string,
    base: LoadedState,
    manifest: Manifest,
  ) {
    const body = encodeStateObject(state, manifest.files);

    yield* attemptPromise(() =>
      storage.write(stateKey(table), body, { ifVersion: base.version }),
    ).pipe(
      Effect.catch((error) =>
        isConflict(error)
          ? removeFiles(
              storage,
              runKeys(),
              "Could not remove the files of a run that lost a state conflict",
            ).pipe(Effect.andThen(Effect.fail(error)))
          : confirmWritten(table, state, manifest, error),
      ),
    );
    yield* removeFiles(storage, manifest.obsolete, "Could not remove files that a commit replaced");

    if (options.orphanCleanup !== false) {
      yield* removeOrphans(storage, table, options.orphanCleanup?.minAgeMs ?? DEFAULT_MIN_AGE_MS);
    }
  });

  const completedKeys = () => [
    ...pendingFiles()
      .filter((file) => file.completed)
      .map((file) => file.key),
    ...rewrites,
  ];

  return {
    observe: observeInState,
    hasRows: hasNoRows,
    claim: Effect.fnUntraced(function* (table: string) {
      const state = yield* loadState(storage, table);
      claimed.set(table, state);

      return state.state;
    }),
    applySchemaChanges: () => Effect.void,
    truncate: (table) =>
      Effect.sync(() => {
        tableWrite(table.name).truncated = true;
      }),
    insert: (table, rows) => Effect.asVoid(write(table, rows)),
    upsert,
    delete: remove,
    writeState: (table, state) =>
      Effect.sync(() => {
        written = { table, state };
      }),
    commit: Effect.gen(function* () {
      const current = written;
      const prepared = yield* Effect.gen(function* () {
        yield* completeFiles();

        if (current === undefined) {
          return undefined;
        }

        const base = claimed.get(current.table) ?? (yield* loadState(storage, current.table));

        return { base, manifest: yield* manifestOf(current.table, base) };
      }).pipe(
        Effect.tapError(() =>
          removeFiles(storage, completedKeys(), "Could not remove the files of a failed commit"),
        ),
      );

      if (current !== undefined && prepared !== undefined) {
        yield* writeManifest(current.table, current.state, prepared.base, prepared.manifest);
      }
    }),
    rollback: Effect.suspend(() =>
      Effect.forEach(
        [...pendingFiles(), ...openFiles()],
        (file) =>
          file.completed
            ? Effect.void
            : attemptPromise(() => file.upload.abort()).pipe(
                Effect.ignore({ log: "Warn", message: "Could not abort an upload" }),
              ),
        { concurrency: 1, discard: true },
      ),
    ),
  };
};

export const filesystem = (options: FilesystemOptions): Destination =>
  fromEffect(
    "filesystem",
    Effect.succeed({
      observe: observeInState,
      readState: (table: string) =>
        Effect.map(loadState(options.storage, table), (state) => state.state),
      begin: Effect.sync(() => transaction(options.storage, options)),
    }),
    options.storage.classify,
  );
