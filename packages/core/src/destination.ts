import type { FailureClassification } from "./failure.ts";
import type { ObservedTable } from "./observed.ts";
import type { SchemaChange as SchemaChangeSchema } from "./outcomes.ts";
import type { TableSchema } from "./schema/types.ts";

export type Row = Readonly<Record<string, string | number | bigint | boolean | null>>;

export type SchemaChange = typeof SchemaChangeSchema.Type;

export interface DestinationTransaction {
  readonly claim: (table: string, signal: AbortSignal) => Promise<string | undefined>;
  readonly observe: (expected: TableSchema) => Promise<ObservedTable>;
  readonly hasRows: (table: string) => Promise<boolean>;
  readonly applySchemaChanges: (changes: ReadonlyArray<SchemaChange>) => Promise<void>;
  readonly truncate: (table: TableSchema) => Promise<void>;
  readonly insert: (table: TableSchema, rows: ReadonlyArray<Row>) => Promise<void>;
  readonly upsert: (table: TableSchema, rows: ReadonlyArray<Row>) => Promise<void>;
  readonly delete?: ((table: TableSchema, keys: ReadonlyArray<Row>) => Promise<void>) | undefined;
  readonly writeState: (table: string, state: string) => Promise<void>;
  readonly commit: (signal: AbortSignal) => Promise<void>;
  readonly rollback: () => Promise<void>;
}

export interface DestinationConnection {
  readonly readState: (table: string, signal: AbortSignal) => Promise<string | undefined>;
  readonly observe: (expected: TableSchema, signal: AbortSignal) => Promise<ObservedTable>;
  readonly begin: () => Promise<DestinationTransaction>;
  readonly close: () => Promise<void>;
}

export interface Destination {
  readonly name: string;
  readonly connect: () => Promise<DestinationConnection>;
  readonly classify?: ((error: unknown) => FailureClassification | undefined) | undefined;
}
