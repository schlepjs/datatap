import type { ColumnSchema, Row, SchemaChange, TableSchema } from "@datatap/core";

import type { SqlDialect } from "./dialect.ts";
import { plain } from "./statement.ts";
import type { SqlStatement } from "./statement.ts";

const definition = (
  dialect: SqlDialect,
  column: ColumnSchema,
  types: SqlDialect["types"] = dialect.types,
) => `${dialect.identifier(column.name)} ${types[column.type]}`;

const keyColumns = (dialect: SqlDialect, table: TableSchema) =>
  table.columns.filter((column) => column.primaryKey).map(({ name }) => dialect.identifier(name));

export const createTable = (
  dialect: SqlDialect,
  table: TableSchema,
  {
    temporary = false,
    extra = [],
  }: { readonly temporary?: boolean; readonly extra?: ReadonlyArray<string> } = {},
) => {
  const merges = table.writeDisposition === "merge";
  const columns = table.columns.map((column) =>
    merges && column.primaryKey
      ? `${definition(dialect, column, dialect.keyTypes)} NOT NULL`
      : definition(dialect, column),
  );
  const parts = [
    ...columns,
    ...(merges ? [`PRIMARY KEY (${keyColumns(dialect, table).join(", ")})`] : []),
    ...extra,
  ];

  return plain(
    `CREATE ${temporary ? "TEMPORARY " : ""}TABLE ${dialect.table(table.name)} (${parts.join(", ")})`,
  );
};

export const addColumn = (dialect: SqlDialect, table: TableSchema, column: ColumnSchema) =>
  plain(`ALTER TABLE ${dialect.table(table.name)} ADD COLUMN ${definition(dialect, column)}`);

export const schemaChange = (
  dialect: SqlDialect,
  change: SchemaChange,
): ReadonlyArray<SqlStatement> =>
  change.kind === "create-table"
    ? [createTable(dialect, change.table)]
    : change.columns.map((column) => addColumn(dialect, change.table, column));

export const truncate = (dialect: SqlDialect, table: TableSchema) =>
  plain(`DELETE FROM ${dialect.table(table.name)}`);

export const conflictClause = (dialect: SqlDialect, table: TableSchema) =>
  dialect.onConflict(
    keyColumns(dialect, table),
    table.columns
      .filter((column) => !column.primaryKey)
      .map(({ name }) => dialect.identifier(name)),
  );

export const writeRows = (
  dialect: SqlDialect,
  table: TableSchema,
  rows: ReadonlyArray<Row>,
  mode: "insert" | "upsert",
): ReadonlyArray<SqlStatement> => {
  const columns = table.columns;
  const width = columns.length;
  const size = Math.max(1, Math.floor(dialect.maxParameters / width));
  const tableName = dialect.table(table.name);
  const namesList = columns.map(({ name }) => dialect.identifier(name)).join(", ");
  const conflict = mode === "upsert" ? conflictClause(dialect, table) : "";
  const prefix = `INSERT INTO ${tableName} (${namesList}) VALUES `;
  const constantPlaceholder = dialect.placeholder(1) === "?" && dialect.placeholder(2) === "?";
  const constantTuple = constantPlaceholder
    ? `(${Array.from({ length: width }, () => "?").join(", ")})`
    : "";
  const statements: Array<SqlStatement> = [];

  for (let offset = 0; offset < rows.length; offset += size) {
    const end = Math.min(offset + size, rows.length);
    const count = end - offset;
    const tuples = new Array<string>(count);
    const values = new Array<ReturnType<SqlDialect["value"]>>(count * width);

    for (let rowIndex = 0; rowIndex < count; rowIndex += 1) {
      const row = rows[offset + rowIndex];

      if (constantPlaceholder) {
        tuples[rowIndex] = constantTuple;
      } else {
        const placeholders = new Array<string>(width);

        for (let column = 0; column < width; column += 1) {
          placeholders[column] = dialect.placeholder(rowIndex * width + column + 1);
        }

        tuples[rowIndex] = `(${placeholders.join(", ")})`;
      }

      if (row !== undefined) {
        const base = rowIndex * width;

        for (let columnIndex = 0; columnIndex < width; columnIndex += 1) {
          const column = columns[columnIndex];

          if (column !== undefined) {
            values[base + columnIndex] = dialect.value(column.type, row[column.name]);
          }
        }
      }
    }

    statements.push({
      sql: `${prefix}${tuples.join(", ")}${conflict}`,
      values,
    });
  }

  return statements;
};
