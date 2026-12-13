import type { CursorValue, Resource, SourceRow, Writes } from "@datatap/core";
import { sqlSource } from "@datatap/sql";
import type { DiscoveredTable } from "@datatap/sql";

import { classifyPostgresError } from "./failures.ts";
import type { PostgresOptions } from "./postgres.ts";
import { postgresReader } from "./reader.ts";

export type PostgresTableOptions = Writes<SourceRow> & {
  readonly table?: string | undefined;
  readonly cursor?:
    | { readonly field: string; readonly start?: CursorValue | undefined }
    | undefined;
  readonly pageSize?: number | undefined;
};

export interface PostgresSource {
  readonly table: (name: string, options?: PostgresTableOptions) => Resource;
  readonly tables: (options?: {
    readonly configure?: ((table: DiscoveredTable) => PostgresTableOptions | false) | undefined;
  }) => Promise<ReadonlyArray<Resource>>;
}

export const postgresSource = (options: PostgresOptions): PostgresSource =>
  sqlSource({
    name: "postgres",
    reader: postgresReader(options, options.schema ?? "public"),
    classify: classifyPostgresError,
  });
