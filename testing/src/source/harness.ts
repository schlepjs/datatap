import type { Resource } from "@datatap/core";

import type { SourceColumn, SourceColumnType, SourceRecord } from "./values.ts";

type SourceTableOptions = (
  | {
      readonly write?: "append" | undefined;
      readonly primaryKey?: ReadonlyArray<string> | undefined;
    }
  | { readonly write: "merge"; readonly primaryKey: ReadonlyArray<string> }
) & {
  readonly cursor?: { readonly field: string } | undefined;
  readonly pageSize?: number | undefined;
};

export interface SourceDiscoveredTable {
  readonly name: string;
  readonly primaryKey: ReadonlyArray<string>;
  readonly columns: ReadonlyArray<{ readonly name: string; readonly nullable: boolean }>;
}

export interface SourceHarness {
  readonly source: {
    readonly table: (name: string, options: SourceTableOptions) => Resource;
    readonly tables: (options?: {
      readonly configure?:
        | ((table: SourceDiscoveredTable) => SourceTableOptions | false)
        | undefined;
    }) => Promise<ReadonlyArray<Resource>>;
  };
  readonly createTable: (
    table: string,
    columns: ReadonlyArray<SourceColumn>,
    primaryKey: ReadonlyArray<string>,
  ) => Promise<void>;
  readonly insertRows: (table: string, rows: ReadonlyArray<SourceRecord>) => Promise<void>;
  readonly replaceRows: (table: string, rows: ReadonlyArray<SourceRecord>) => Promise<void>;
  readonly close?: () => Promise<void>;
}

export interface SourceContract {
  readonly name: string;
  readonly types: ReadonlyArray<SourceColumnType>;
  readonly runs?: Partial<
    Record<"full" | "incremental" | "resume" | "keys" | "types" | "discovery", number>
  >;
  readonly create: () => Promise<SourceHarness>;
}
