import { attempt, attemptPromise, DriverError, run } from "@datatap/core/internal";
import { Effect, Predicate, Schema, Stream } from "effect";
import { parquetMetadataAsync, parquetReadObjects, snappyUncompress } from "hyparquet";

import { AvroError, avroSplitter } from "./avro.ts";
import type { AvroBlock, AvroCodec } from "./avro.ts";

import { cellValue, csvParser } from "./csv.ts";
import type { CsvRecord } from "./csv.ts";
import type { FileReadError } from "./errors.ts";
import { asyncBuffer, safeIntegers } from "./bytes.ts";
import { dataFault } from "./kinds.ts";
import type { DecodeSettings, FileRef, SourceFormat } from "./kinds.ts";
import { FileReader } from "./reader.ts";

type Rows = Stream.Stream<object, DriverError | FileReadError, FileReader>;

const byteChunks = (file: FileRef, chunkSize: number) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { range } = yield* FileReader;

      return Stream.unfold(0, (offset) =>
        offset >= file.size
          ? Effect.undefined
          : range(file.key, offset, Math.min(offset + chunkSize, file.size)).pipe(
              Effect.map((bytes) => [bytes, offset + chunkSize] as const),
            ),
      );
    }),
  );

const textChunks = (file: FileRef, chunkSize: number) =>
  Stream.unwrap(
    Effect.sync(() => {
      const decoder = new TextDecoder();

      return Stream.concat(
        Stream.map(byteChunks(file, chunkSize), (bytes) => decoder.decode(bytes, { stream: true })),
        Stream.suspend(() => Stream.make(decoder.decode())),
      );
    }),
  );

const csvRows = (file: FileRef, { csv, chunkSize }: DecodeSettings): Rows =>
  Stream.unwrap(
    Effect.sync(() => {
      const parser = csvParser(csv.delimiter);
      let header = csv.header;
      let seen = 0;

      const convert = Effect.fnUntraced(function* (records: ReadonlyArray<CsvRecord>) {
        const rows: Array<object> = [];

        for (const record of records) {
          seen += 1;

          if (header === undefined) {
            if (new Set(record).size !== record.length) {
              return yield* dataFault(
                file,
                `${file.location} names a column twice in its header.`,
                "Rename one of the columns, or give csv.header the columns of the file.",
              );
            }

            header = record;
            continue;
          }

          if (record.length > header.length) {
            return yield* dataFault(
              file,
              `${file.location} record ${seen} has ${record.length} cells but the header has ${header.length}.`,
              "Quote any cell that contains the delimiter, or give csv.header the columns of the file.",
            );
          }

          rows.push(
            Object.fromEntries(
              header.map((name, index) => [name, cellValue(record[index], csv.numbers.has(name))]),
            ),
          );
        }

        return rows;
      });

      const tail = Effect.suspend(() => {
        const ended = parser.end();

        return ended.unterminated
          ? Effect.fail(
              dataFault(
                file,
                `${file.location} record ${seen + 1} opens a quote that is never closed.`,
                'Close the quote, or double it ("") where the cell holds a quote.',
              ),
            )
          : convert(ended.records);
      });

      return Stream.concat(
        Stream.mapEffect(textChunks(file, chunkSize), (chunk) => convert(parser.write(chunk))),
        Stream.fromEffect(tail),
      ).pipe(Stream.flattenIterable);
    }),
  );

const parseJsonObject = (text: string): object | undefined => {
  const value: unknown = JSON.parse(text, safeIntegers);

  return Predicate.isObject(value) ? value : undefined;
};

const jsonlRows = (file: FileRef, { chunkSize }: DecodeSettings): Rows =>
  Stream.unwrap(
    Effect.sync(() => {
      let rest = "";
      let line = 0;

      const convert = Effect.fnUntraced(function* (lines: ReadonlyArray<string>) {
        const rows: Array<object> = [];

        for (const text of lines) {
          line += 1;

          if (text.trim() === "") {
            continue;
          }

          const parsed = yield* Effect.try({
            try: () => parseJsonObject(text),
            catch: (cause) =>
              dataFault(
                file,
                `${file.location} line ${line} is not valid JSON: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
              ),
          });

          if (parsed === undefined) {
            return yield* dataFault(
              file,
              `${file.location} line ${line} is not a JSON object.`,
              "Write one JSON object per line.",
            );
          }

          rows.push(parsed);
        }

        return rows;
      });

      return Stream.concat(
        Stream.mapEffect(textChunks(file, chunkSize), (chunk) => {
          const lines = `${rest}${chunk}`.split("\n");
          rest = lines.pop() ?? "";

          return convert(lines);
        }),
        Stream.fromEffect(Effect.suspend(() => convert([rest]))),
      ).pipe(Stream.flattenIterable);
    }),
  );

const parquetRows = (file: FileRef): Rows =>
  Stream.unwrap(
    Effect.gen(function* () {
      const reader = yield* FileReader;
      const buffer = asyncBuffer(file.size, (start, end) =>
        run(reader.range(file.key, start, end)),
      );
      const metadata = yield* attemptPromise(() => parquetMetadataAsync(buffer));
      const groups: Array<readonly [number, number]> = [];
      let rowEnd = 0;

      for (const group of metadata.row_groups) {
        groups.push([rowEnd, rowEnd + Number(group.num_rows)]);
        rowEnd += Number(group.num_rows);
      }

      return Stream.fromIterable(groups).pipe(
        Stream.mapEffect(([rowStart, rowEnd]) =>
          attemptPromise(() => parquetReadObjects({ file: buffer, metadata, rowStart, rowEnd })),
        ),
        Stream.flattenIterable,
      );
    }),
  );

const inflate = (data: Uint8Array) =>
  attemptPromise(() =>
    new Response(
      new Blob([data.slice()]).stream().pipeThrough(new DecompressionStream("deflate-raw")),
    ).arrayBuffer(),
  ).pipe(Effect.map((buffer) => new Uint8Array(buffer)));

const SNAPPY_CRC_BYTES = 4;

const snappyInflate = (data: Uint8Array) =>
  attempt(() => {
    // shortcut: the CRC32C that follows each snappy block is dropped without being checked, upgrade when a damaged file must be told apart from a valid one
    const compressed = data.subarray(0, Math.max(0, data.length - SNAPPY_CRC_BYTES));
    let length = 0;
    let scale = 1;

    for (const byte of compressed) {
      length += (byte & 0x7f) * scale;
      scale *= 128;

      if ((byte & 0x80) === 0) {
        break;
      }
    }

    const output = new Uint8Array(length);
    snappyUncompress(compressed, output);

    return output;
  });

const INFLATE: Readonly<
  Record<AvroCodec, (data: Uint8Array) => Effect.Effect<Uint8Array, DriverError>>
> = {
  null: Effect.succeed,
  deflate: inflate,
  snappy: snappyInflate,
};

const avroRows = (file: FileRef, { chunkSize }: DecodeSettings): Rows =>
  Stream.unwrap(
    Effect.sync(() => {
      const splitter = avroSplitter();

      const guard = <A>(run: () => A) =>
        Effect.try({
          try: run,
          catch: (cause) =>
            Schema.is(AvroError)(cause)
              ? dataFault(file, `${file.location} ${cause.reason}`, cause.hint)
              : new DriverError({ cause }),
        });

      const decode = ({ count, body, header }: AvroBlock) =>
        INFLATE[header.codec](body).pipe(
          Effect.mapError(() =>
            dataFault(
              file,
              `${file.location} has a block that its ${header.codec} codec cannot decompress.`,
              "The file is damaged, or its header names the wrong codec.",
            ),
          ),
          Effect.flatMap((inflated) => guard(() => header.rows(inflated, count))),
        );

      return Stream.concat(
        Stream.mapEffect(byteChunks(file, chunkSize), (chunk) =>
          guard(() => splitter.write(chunk)),
        ),
        Stream.fromEffect(guard(() => splitter.end()).pipe(Effect.as([]))),
      ).pipe(Stream.flattenIterable, Stream.mapEffect(decode), Stream.flattenIterable);
    }),
  );

export const DECODERS: Readonly<
  Record<SourceFormat, (file: FileRef, settings: DecodeSettings) => Rows>
> = { csv: csvRows, jsonl: jsonlRows, parquet: parquetRows, avro: avroRows };
