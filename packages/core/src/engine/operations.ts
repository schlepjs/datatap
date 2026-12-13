import type { Row } from "../destination.ts";
import type { TableSchema } from "../schema/types.ts";
import { primaryKeyOf } from "./fingerprint.ts";

interface Operation {
  readonly row: Row;
  readonly deleted: boolean;
}

export const lastOperationPerKey = (operations: ReadonlyArray<Operation>, table: TableSchema) => [
  ...new Map(
    operations.map((operation) => [primaryKeyOf(table, operation.row), operation]),
  ).values(),
];

export const keyOf = (table: TableSchema, row: Row): Row =>
  Object.fromEntries(
    table.columns
      .filter(({ primaryKey }) => primaryKey)
      .map(({ name }) => [name, row[name] ?? null]),
  );
