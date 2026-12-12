import { castStateAsText, onConflictDoUpdate, orderNullsFirst } from "@datatap/sql";
import type { SqlCatalog, SqlDialect } from "@datatap/sql";

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

const types = {
  text: "VARCHAR",
  bigint: "BIGINT",
  double: "DOUBLE",
  bool: "BOOLEAN",
  timestamp: "TIMESTAMPTZ",
  json: "JSON",
} as const;

export const duckdbDialect: SqlDialect = {
  table: quote,
  identifier: quote,
  types,
  keyTypes: types,
  stateTypes: { state: "JSON", updatedAt: "TIMESTAMPTZ" },
  placeholder: () => "?",
  maxParameters: 32_766,
  value: (type, value) =>
    type === "timestamp" && typeof value === "string" ? value.toUpperCase() : (value ?? null),
  onConflict: onConflictDoUpdate,
  stateText: castStateAsText,
  nullsFirst: orderNullsFirst,
  stateTableExists: {
    sql: "SELECT 1 FROM information_schema.tables WHERE table_catalog = current_database() AND table_schema = current_schema() AND table_name = '_datatap_state'",
    values: [],
  },
};

export const duckdbCatalog: SqlCatalog = {
  columns: (table) => ({
    sql: "SELECT column_name AS name FROM duckdb_columns() WHERE database_name = current_database() AND schema_name = current_schema() AND table_name = ?",
    values: [table],
  }),
  physical: (name) => name,
};
