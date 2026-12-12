import { castStateAsText, onConflictDoUpdate, orderNullsFirst } from "@datatap/sql";
import type { SqlCatalog, SqlDialect } from "@datatap/sql";

import { identifier, quote } from "./identifiers.ts";

const DIGITS_PAST_MICROSECONDS = /(?<=\.\d{6})\d+/;

const types = {
  text: "text",
  bigint: "bigint",
  double: "double precision",
  bool: "boolean",
  timestamp: "timestamptz",
  json: "jsonb",
} as const;

export const postgresDialect = (schema: string): SqlDialect => ({
  table: (name) => `${quote(schema)}.${quote(name)}`,
  identifier: quote,
  types,
  keyTypes: types,
  stateTypes: { state: "jsonb", updatedAt: "timestamptz" },
  placeholder: (position) => `$${position}`,
  maxParameters: 65_535,
  value: (type, value) =>
    type === "timestamp" && typeof value === "string"
      ? value.replace(DIGITS_PAST_MICROSECONDS, "")
      : (value ?? null),
  onConflict: onConflictDoUpdate,
  stateText: castStateAsText,
  nullsFirst: orderNullsFirst,
  stateTableExists: {
    sql: "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = '_datatap_state'",
    values: [identifier(schema)],
  },
});

export const postgresCatalog = (dialect: SqlDialect): SqlCatalog => ({
  columns: (table) => ({
    sql: "SELECT attname AS name FROM pg_catalog.pg_attribute WHERE attrelid = to_regclass($1) AND attnum > 0 AND NOT attisdropped",
    values: [dialect.table(table)],
  }),
  physical: identifier,
});
