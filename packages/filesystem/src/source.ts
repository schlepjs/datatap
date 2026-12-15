import { resource as coreResource } from "@datatap/core";
import type { Position, Resource, ResourceContext, Writes } from "@datatap/core";
import { compareCursorValues } from "@datatap/core/internal";
import type { DriverError } from "@datatap/core/internal";
import { Effect, Predicate, Stream } from "effect";

import { DECODERS } from "./decoders.ts";
import { FileReadError } from "./errors.ts";
import { dataFault, formatOf } from "./kinds.ts";
import type { CsvSettings, FileRef, SourceFormat } from "./kinds.ts";
import { byPrefix, ceilingOf, prefixOf, ROW_COLUMN, rowValue } from "./lineage.ts";
import type { FileIdentity } from "./lineage.ts";
import { decodePosition, encodePosition } from "./position.ts";
import { FileReader, fileReader } from "./reader.ts";
import type { ReadableStorage } from "./reader.ts";

export interface FilesystemSourceOptions {
  readonly storage: ReadableStorage;
}

export interface FilesystemSource {
  readonly files: (name: string, options: FilesOptions) => Resource;
}

export type FilesOptions = Writes & {
  readonly table?: string | undefined;
  readonly prefix: string;
  readonly format?: SourceFormat | undefined;
  readonly csv?:
    | {
        readonly delimiter?: string | undefined;
        readonly header?: ReadonlyArray<string> | undefined;
        readonly numbers?: ReadonlyArray<string> | undefined;
      }
    | undefined;
};

const CHUNK_SIZE = 4 * 1024 * 1024;

const POSITION_EVERY = 1000;

const SOURCE_NAME = "filesystem";

const FORBIDDEN_DELIMITERS = new Set(['"', "\r", "\n"]);

interface Wanted {
  readonly file: FileIdentity & { readonly size: number };
  readonly format: SourceFormat;
  readonly prefix: string;
}

type Item = ReadonlyArray<object | Position>;

const describe = (cause: unknown) => (Predicate.isError(cause) ? cause.message : String(cause));

const csvSettings = (csv: FilesOptions["csv"]): CsvSettings => {
  const delimiter = csv?.delimiter ?? ",";

  if (delimiter.length !== 1 || FORBIDDEN_DELIMITERS.has(delimiter)) {
    throw new TypeError(
      `csv.delimiter must be one character that is not a quote or a line break, got ${JSON.stringify(delimiter)}.`,
    );
  }

  if (csv?.header?.length === 0) {
    throw new TypeError("csv.header must name at least one column.");
  }

  if (new Set(csv?.header).size !== (csv?.header?.length ?? 0)) {
    throw new TypeError("csv.header must not name a column twice.");
  }

  return { delimiter, header: csv?.header, numbers: new Set(csv?.numbers) };
};

export const filesystemSource = ({ storage }: FilesystemSourceOptions): FilesystemSource => {
  const layer = fileReader(storage);

  const readFault = (key: string) => (fault: DriverError | FileReadError) => {
    if (fault._tag === "FileReadError") {
      return fault;
    }

    const classification = storage.classify?.(fault.cause);

    return new FileReadError({
      source: SOURCE_NAME,
      key,
      message: `Reading ${storage.locate(key)} failed: ${describe(fault.cause)}`,
      kind: classification?.kind ?? "unknown",
      hint: classification?.hint,
      cause: fault.cause,
    });
  };

  return {
    files: (name, options) => {
      const { prefix, format, csv, ...rest } = options;
      const settings = { csv: csvSettings(csv), chunkSize: CHUNK_SIZE };

      if (format !== undefined && !Object.hasOwn(DECODERS, format)) {
        throw new TypeError(
          `format must be "csv", "jsonl", "parquet" or "avro", got ${String(format)}.`,
        );
      }

      const rows = (wanted: Wanted, drop: number) => {
        const ref: FileRef = {
          key: wanted.file.key,
          location: storage.locate(wanted.file.key),
          size: wanted.file.size,
        };

        return DECODERS[wanted.format](ref, settings).pipe(
          Stream.mapError(readFault(ref.key)),
          Stream.zipWithIndex,
          Stream.drop(drop),
          Stream.mapEffect(([row, index]) =>
            Object.hasOwn(row, ROW_COLUMN)
              ? Effect.fail(
                  dataFault(
                    ref,
                    `${ref.location} row ${index + 1} already has a "${ROW_COLUMN}" column.`,
                    `datatap adds "${ROW_COLUMN}" to every file row. Rename the column in the file.`,
                  ),
                )
              : Effect.succeed([
                  { ...row, [ROW_COLUMN]: rowValue(wanted.prefix, index + 1) },
                  index + 1,
                ] as const),
          ),
          Stream.grouped(POSITION_EVERY),
          Stream.map((group): Item => [
            ...group.map(([row]) => row),
            encodePosition(wanted.file, group.at(-1)?.[1] ?? 0),
          ]),
        );
      };

      const files = (context: ResourceContext) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const reader = yield* FileReader;
            const resume =
              context.resumeFrom === undefined
                ? undefined
                : yield* decodePosition(context.resumeFrom).pipe(
                    Effect.mapError(() =>
                      dataFault(
                        { key: prefix, location: storage.locate(prefix), size: 0 },
                        `Files under "${prefix}" cannot resume from their stored position: it is not a position that datatap wrote.`,
                        "Run with restart: true to start again from the last completed cursor.",
                      ),
                    ),
                  );
            const listed = yield* Stream.runCollect(reader.list(prefix)).pipe(
              Effect.mapError(readFault(prefix)),
            );
            const wanted = listed
              .flatMap((file) => {
                const kind = format ?? formatOf(file.key);

                return kind === undefined ? [] : [{ file, format: kind, prefix: prefixOf(file) }];
              })
              .toSorted((left, right) => byPrefix(left.prefix, right.prefix))
              .filter(
                ({ prefix: filePrefix }) =>
                  !(
                    (resume !== undefined && filePrefix < resume.prefix) ||
                    (context.lastValue !== undefined &&
                      (compareCursorValues(ceilingOf(filePrefix), context.lastValue) ?? 0) < 0)
                  ),
              );

            return Stream.fromIterable(wanted).pipe(
              Stream.flatMap((entry) =>
                // shortcut: a resumed file is read again from its start, upgrade to a seek when resuming large files gets slow
                rows(entry, entry.prefix === resume?.prefix ? resume.row : 0),
              ),
            );
          }),
        );

      return coreResource(name, {
        ...rest,
        cursor: rest.write === "replace" ? undefined : { field: ROW_COLUMN },
        load: (context) =>
          Stream.toAsyncIterable(
            files(context).pipe(Stream.provide(layer), Stream.mapError(readFault(prefix))),
          ),
      });
    },
  };
};
