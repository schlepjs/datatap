import type { FailureClassification } from "@datatap/core";
import { DriverError } from "@datatap/core/internal";
import { Stream } from "effect";
import type { Effect } from "effect";

export interface StoredObject {
  readonly body: Uint8Array;
  readonly version: string;
}

export interface Upload {
  readonly part: (bytes: Uint8Array) => Promise<void>;
  readonly complete: () => Promise<void>;
  readonly abort: () => Promise<void>;
}

export interface ListedObject {
  readonly key: string;
  readonly lastModified: Date;
  readonly size: number;
}

export interface WriteCondition {
  readonly ifVersion: string | null;
}

export interface Storage {
  readonly read: (key: string) => Promise<StoredObject | undefined>;
  readonly write: (key: string, body: Uint8Array, condition: WriteCondition) => Promise<void>;
  readonly upload: (key: string) => Promise<Upload>;
  readonly delete: (key: string) => Promise<void>;
  readonly list: (prefix: string) => AsyncIterable<ListedObject>;
  readonly readRange: (key: string, start: number, end: number) => Promise<Uint8Array>;
  readonly locate: (key: string) => string;
  readonly classify?: ((error: unknown) => FailureClassification | undefined) | undefined;
}

export const listAll = <A>(items: AsyncIterable<A>): Effect.Effect<ReadonlyArray<A>, DriverError> =>
  Stream.runCollect(Stream.fromAsyncIterable(items, (cause) => new DriverError({ cause })));
