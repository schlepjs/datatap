import type { CursorValue, Resource, SourceRow, Writes } from "@datatap/core";
import { sqlSource, tableChanges } from "@datatap/sql";

import { duckdbFeed } from "./changes/feed.ts";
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

export interface DuckdbChangesOptions {
  readonly primaryKey: string | ReadonlyArray<string>;
  readonly table?: string | undefined;
  readonly pageSize?: number | undefined;
  readonly maxChanges?: number | undefined;
}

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
  readonly changes: (name: string, options: DuckdbChangesOptions) => Resource;
}

export const duckdbSource = (options: DuckdbOptions): DuckdbSource => {
  const base = sqlSource({
    name: "duckdb",
    reader: duckdbReader(options),
    classify: classifyDuckdbError,
  });

  return {
    ...base,
    changes: (name, changes) =>
      tableChanges(
        { source: "duckdb", base, classify: classifyDuckdbError },
        name,
        changes,
        (primaryKey, maxChanges) =>
          duckdbFeed({
            location: options,
            name,
            primaryKey,
            maxChanges,
            pageSize: changes.pageSize,
          }),
      ),
  };
};
