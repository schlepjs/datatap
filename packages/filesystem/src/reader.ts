import { attemptPromise, DriverError } from "@datatap/core/internal";
import { Context, Layer, Stream } from "effect";
import type { Effect } from "effect";

import type { ListedObject, Storage } from "./storage.ts";

export type ReadableStorage = Pick<Storage, "list" | "readRange" | "locate" | "classify">;

export class FileReader extends Context.Service<
  FileReader,
  {
    readonly list: (prefix: string) => Stream.Stream<ListedObject, DriverError>;
    readonly range: (
      key: string,
      start: number,
      end: number,
    ) => Effect.Effect<Uint8Array, DriverError>;
  }
>()("@datatap/filesystem/reader/FileReader") {}

export const fileReader = (storage: ReadableStorage) =>
  Layer.succeed(FileReader, {
    list: (prefix) =>
      Stream.fromAsyncIterable(storage.list(prefix), (cause) => new DriverError({ cause })),
    range: (key, start, end) => attemptPromise(() => storage.readRange(key, start, end)),
  });
