import type {
  ColumnDrift,
  ColumnSchema,
  ObservedTable,
  SchemaChange,
  TableSchema,
} from "@datatap/core";
import { plain } from "@datatap/sql";
import type { SqlDialect, SqlStatement } from "@datatap/sql";

import { storedKeyTypes, storedTypes } from "./dialect.ts";
import { identifier } from "./identifiers.ts";

export interface StoredColumn {
  readonly name: string;
  readonly type: string;
}

export const storedTypeOf = (table: TableSchema, column: ColumnSchema) =>
  table.writeDisposition === "merge" && column.primaryKey
    ? storedKeyTypes[column.type]
    : storedTypes[column.type];

const introducedBy = (change: SchemaChange) =>
  change.kind === "create-table" ? change.table.columns : change.columns;

export const observation = (
  expected: TableSchema,
  real: ReadonlyArray<StoredColumn>,
  staged: ReadonlyArray<SchemaChange>,
): ObservedTable => {
  const own = staged.filter(({ table }) => table.name === expected.name);

  if (real.length === 0 && !own.some(({ kind }) => kind === "create-table")) {
    return { kind: "absent" };
  }

  const found = new Map(real.map(({ name, type }) => [name, type]));

  for (const change of own) {
    for (const column of introducedBy(change)) {
      const name = identifier(column.name);

      if (!found.has(name)) {
        found.set(name, storedTypeOf(change.table, column));
      }
    }
  }

  return {
    kind: "present",
    drift: expected.columns.flatMap((column): ReadonlyArray<ColumnDrift> => {
      const type = found.get(identifier(column.name));
      const needed = storedTypeOf(expected, column);

      if (type === undefined) {
        return [{ kind: "missing", column: column.name }];
      }

      return type === needed
        ? []
        : [{ kind: "wrong-type", column: column.name, found: type, needed }];
    }),
  };
};

export const firstRow = (dialect: SqlDialect, table: string): SqlStatement =>
  plain(`SELECT 1 FROM ${dialect.table(table)} LIMIT 1`);
