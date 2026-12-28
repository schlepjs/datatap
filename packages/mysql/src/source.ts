import type { CursorValue, Resource, SourceRow, Writes } from "@datatap/core";
import { sqlSource } from "@datatap/sql";

import { changesResource } from "./changes/resource.ts";
import type { MysqlChangesOptions } from "./changes/resource.ts";
import { MysqlClient } from "./connection.ts";
import { classifyMysqlError } from "./failures.ts";
import type { MysqlOptions } from "./mysql.ts";
import { mysqlReader } from "./reader.ts";

export type MysqlTableOptions = Writes<SourceRow> & {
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

export interface MysqlSource {
  readonly table: (name: string, options?: MysqlTableOptions) => Resource;
  readonly tables: (options?: {
    readonly configure?: ((table: DiscoveredTable) => MysqlTableOptions | false) | undefined;
  }) => Promise<ReadonlyArray<Resource>>;
  readonly changes: (name: string, options: MysqlChangesOptions) => Resource;
}

export const mysqlSource = (options: MysqlOptions): MysqlSource => {
  const base = sqlSource({
    name: "mysql",
    reader: mysqlReader(MysqlClient.layer(options, options.database)),
    classify: classifyMysqlError,
  });

  return {
    ...base,
    changes: (name, changes) => changesResource(base, options, name, changes),
  };
};
