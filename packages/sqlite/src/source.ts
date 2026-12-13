import type { CursorValue, Resource, SourceRow, Writes } from "@datatap/core";
import { sqlSource } from "@datatap/sql";

import { busyTimeoutOf } from "./busy.ts";
import { classifySqliteError } from "./failures.ts";
import { sqliteReader } from "./reader.ts";
import type { SqliteOptions } from "./sqlite.ts";

export type SqliteTableOptions = Writes<SourceRow> & {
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

export interface SqliteSource {
  readonly table: (name: string, options?: SqliteTableOptions) => Resource;
  readonly tables: (options?: {
    readonly configure?: ((table: DiscoveredTable) => SqliteTableOptions | false) | undefined;
  }) => Promise<ReadonlyArray<Resource>>;
}

export const sqliteSource = (options: SqliteOptions): SqliteSource =>
  sqlSource({
    name: "sqlite",
    reader: sqliteReader(options, busyTimeoutOf(options.busyTimeoutMs)),
    classify: classifySqliteError,
  });
