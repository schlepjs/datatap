import { DriverError, attemptPromise, run } from "@datatap/core/internal";
import { Effect, Predicate, Schema } from "effect";

import { InvalidStateObject } from "./errors.ts";
import type { StoredFile } from "./merge.ts";
import type { Storage } from "./storage.ts";

export interface CommittedFile {
  readonly key: string;
  readonly location: string;
}

const StateObject = Schema.Struct({
  version: Schema.Literal(2),
  state: Schema.String,
  files: Schema.Array(Schema.Struct({ key: Schema.String, size: Schema.Int })),
});

const StateObjectJson = Schema.fromJsonString(StateObject);

export interface LoadedState {
  readonly version: string | null;
  readonly state: string | undefined;
  readonly files: ReadonlyArray<StoredFile>;
}

export const stateKey = (table: string) => `_datatap/${encodeURIComponent(table)}.json`;

export const isConflict = (error: DriverError) =>
  Predicate.isTagged(error.cause, "StateConflict") ||
  Predicate.isTagged(error.cause, "StateLocked");

export const loadState = Effect.fnUntraced(function* (storage: Storage, table: string) {
  const key = stateKey(table);
  const stored = yield* attemptPromise(() => storage.read(key));

  if (stored === undefined) {
    const empty: LoadedState = { version: null, state: undefined, files: [] };

    return empty;
  }

  const decoded = yield* Schema.decodeEffect(StateObjectJson)(
    new TextDecoder().decode(stored.body),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new DriverError({
          cause: new InvalidStateObject({
            key,
            message: `The state object ${key} is not valid datatap state.`,
            cause,
          }),
        }),
    ),
  );
  const loaded: LoadedState = {
    version: stored.version,
    state: decoded.state,
    files: decoded.files,
  };

  return loaded;
});

export const committedFiles = (
  storage: Storage,
  table: string,
): Promise<ReadonlyArray<CommittedFile> | undefined> =>
  run(
    loadState(storage, table).pipe(
      Effect.map((loaded) =>
        loaded.version === null
          ? undefined
          : loaded.files.map((file) => ({ key: file.key, location: storage.locate(file.key) })),
      ),
    ),
  );
