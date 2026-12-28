import type { Resource } from "@datatap/core";
import { tableChanges } from "@datatap/sql";
import type { SqlSource } from "@datatap/sql";

import { classifyChangesError } from "../failures.ts";
import type { MysqlOptions } from "../mysql.ts";
import { mysqlFeed } from "./feed.ts";

export interface MysqlChangesOptions {
  readonly primaryKey: string | ReadonlyArray<string>;
  readonly table?: string | undefined;
  readonly pageSize?: number | undefined;
  readonly maxChanges?: number | undefined;
}

export const changesResource = (
  base: SqlSource,
  options: MysqlOptions,
  name: string,
  changes: MysqlChangesOptions,
): Resource =>
  tableChanges(
    { source: "mysql", base, classify: classifyChangesError },
    name,
    changes,
    (primaryKey, maxChanges) => mysqlFeed(options, name, primaryKey, maxChanges, changes.pageSize),
  );
