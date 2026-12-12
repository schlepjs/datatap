import type { ColumnSchema, TableSchema } from "@datatap/core";

import { VERSIONED_ENGINE } from "./engine.ts";
import { quoteIdentifier } from "./quoting.ts";
import { definitionType, nullable } from "./types.ts";
import { DELETED_COLUMN, VERSION_COLUMN } from "@datatap/core/internal";

const definition = (column: ColumnSchema, merges: boolean) =>
  `${quoteIdentifier(column.name)} ${definitionType(column, merges)}`;

export const createTable = (
  name: string,
  table: TableSchema,
  verb: "CREATE TABLE" | "CREATE OR REPLACE TABLE" = "CREATE TABLE",
) => {
  const merges = table.writeDisposition === "merge";
  const columns = [
    ...table.columns.map((column) => definition(column, merges)),
    ...(merges
      ? [`${quoteIdentifier(VERSION_COLUMN)} UInt64`, `${quoteIdentifier(DELETED_COLUMN)} UInt8`]
      : []),
  ].join(", ");
  const keys = table.columns
    .filter((column) => column.primaryKey)
    .map((column) => quoteIdentifier(column.name))
    .join(", ");

  return merges
    ? `${verb} ${quoteIdentifier(name)} (${columns}) ENGINE = ${VERSIONED_ENGINE} ORDER BY (${keys})`
    : `${verb} ${quoteIdentifier(name)} (${columns}) ENGINE = MergeTree ORDER BY tuple()`;
};

export const createLike = (name: string, source: string) =>
  `CREATE TABLE ${quoteIdentifier(name)} AS ${quoteIdentifier(source)}`;

export const cloneTable = (name: string, source: string) =>
  `CREATE OR REPLACE TABLE ${quoteIdentifier(name)} CLONE AS ${quoteIdentifier(source)}`;

export const createLikeIfAbsent = (name: string, source: string) =>
  `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(name)} AS ${quoteIdentifier(source)}`;

export const addColumn = (name: string, column: ColumnSchema) =>
  `ALTER TABLE ${quoteIdentifier(name)} ADD COLUMN ${quoteIdentifier(column.name)} ${nullable(column)}`;

export const addColumnIfAbsent = (name: string, column: string, type: string) =>
  `ALTER TABLE ${quoteIdentifier(name)} ADD COLUMN IF NOT EXISTS ${quoteIdentifier(column)} ${type}`;
