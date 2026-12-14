import { formatUtcTimestampMicros, parseIsoTimestampMicros } from "@datatap/core/internal";
import { castStateAsText, onConflictDoUpdate, orderNullsFirst, quoteDouble } from "@datatap/sql";
import type { SqlCatalog, SqlDialect } from "@datatap/sql";

const toUtc = (value: string) => {
  const micros = parseIsoTimestampMicros(value);

  return micros === undefined ? value : formatUtcTimestampMicros(micros);
};

const types = {
  text: "TEXT",
  bigint: "INTEGER",
  double: "REAL",
  bool: "INTEGER",
  timestamp: "TEXT",
  json: "TEXT",
} as const;

export const sqliteDialect: SqlDialect = {
  table: quoteDouble,
  identifier: quoteDouble,
  types,
  keyTypes: types,
  stateTypes: { state: "TEXT", updatedAt: "TEXT" },
  placeholder: () => "?",
  maxParameters: 32_766,
  value: (type, value) =>
    type === "timestamp" && typeof value === "string" ? toUtc(value) : (value ?? null),
  onConflict: onConflictDoUpdate,
  stateText: castStateAsText,
  nullsFirst: orderNullsFirst,
  stateTableExists: {
    sql: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_datatap_state'",
    values: [],
  },
};

export const sqliteCatalog: SqlCatalog = {
  columns: (table) => ({ sql: "SELECT name FROM pragma_table_info(?)", values: [table] }),
  physical: (name) => name,
};
