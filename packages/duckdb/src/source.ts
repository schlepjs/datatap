import type { CursorValue, Resource, SourceRow, Writes } from "@datatap/core";
import { sqlSource } from "@datatap/sql";

import type { DuckdbOptions } from "./duckdb.ts";
import { classifyDuckdbError } from "./failures.ts";
import { duckdbReader } from "./reader.ts";

export type DuckdbTableOptions = Writes<SourceRow> & {
  readonly table?: string | undefined;
  readonly cursor?:
    | { readonly field: string; readonly start?: CursorValue | undefined }
    | undefined;
  readonly pageSize?: number | undefined;
};

export interface DiscoveredTable {
  readonly name: string;
  readonly primaryKey: ReadonlyArray<string>;
  readonly columns: ReadonlyArray<{ readonly name: string; readonly nullable: boolean }>;
}

export interface DuckdbSource {
  readonly table: (name: string, options?: DuckdbTableOptions) => Resource;
  readonly tables: (options?: {
    readonly configure?: ((table: DiscoveredTable) => DuckdbTableOptions | false) | undefined;
  }) => Promise<ReadonlyArray<Resource>>;
}

export const duckdbSource = (options: DuckdbOptions): DuckdbSource =>
  sqlSource({
    name: "duckdb",
    reader: duckdbReader(options),
    classify: classifyDuckdbError,
  });
