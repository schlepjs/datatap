import type { ColumnSchema, ColumnType } from "@datatap/core";

const TYPES: Readonly<Record<ColumnType, string>> = {
  text: "String",
  bigint: "Int64",
  double: "Float64",
  bool: "Bool",
  timestamp: "String",
  json: "String",
};

export const nullable = ({ type }: ColumnSchema) => `Nullable(${TYPES[type]})`;

export const definitionType = (column: ColumnSchema, merges: boolean) =>
  merges && column.primaryKey ? TYPES[column.type] : nullable(column);
