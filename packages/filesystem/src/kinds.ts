import { FileReadError } from "./errors.ts";

export type SourceFormat = "csv" | "jsonl" | "parquet" | "avro";

export interface FileRef {
  readonly key: string;
  readonly location: string;
  readonly size: number;
}

export interface CsvSettings {
  readonly delimiter: string;
  readonly header: ReadonlyArray<string> | undefined;
  readonly numbers: ReadonlySet<string>;
}

export interface DecodeSettings {
  readonly csv: CsvSettings;
  readonly chunkSize: number;
}

const SOURCE_NAME = "filesystem";

export const dataFault = (file: FileRef, message: string, hint?: string) =>
  new FileReadError({
    source: SOURCE_NAME,
    key: file.key,
    message,
    kind: "data",
    hint,
    cause: message,
  });

const EXTENSIONS: ReadonlyArray<readonly [string, SourceFormat]> = [
  [".csv", "csv"],
  [".jsonl", "jsonl"],
  [".ndjson", "jsonl"],
  [".parquet", "parquet"],
  [".avro", "avro"],
];

export const formatOf = (key: string): SourceFormat | undefined => {
  const lowered = key.toLowerCase();

  return EXTENSIONS.find(([extension]) => lowered.endsWith(extension))?.[1];
};
