import type { ColumnType } from "@datatap/core";
import { toUtcTimestamp } from "@datatap/core/internal";
import type { SqlDialect, SqlStatement } from "@datatap/sql";

import { identifier, quote } from "./identifiers.ts";

const UTC_TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}\.\d{6})Z$/;

const YEAR_ONE = /^0001/;

const gregorianCycleLater = (value: string) => value.replace(YEAR_ONE, "0401");

const YEAR_ZERO_AFTER_A_CYCLE = "0400";

const instantInYearZero = (value: string) => {
  const cycled = toUtcTimestamp(gregorianCycleLater(value));

  return cycled.startsWith(YEAR_ZERO_AFTER_A_CYCLE) ? `0000${cycled.slice(4)}` : value;
};

export const datetimeOf = (value: string) => {
  const utc = toUtcTimestamp(value);

  if (utc !== value) {
    return `${utc.slice(0, 10)} ${utc.slice(11, 26)}`;
  }

  const match = UTC_TIMESTAMP.exec(instantInYearZero(value));

  return match === null ? value : `${match[1]} ${match[2]}`;
};

const TEXT = "LONGTEXT CHARACTER SET utf8mb4";

const types = {
  text: TEXT,
  bigint: "BIGINT",
  double: "DOUBLE",
  bool: "BOOLEAN",
  timestamp: "DATETIME(6)",
  json: "JSON",
} as const;

const keyTypes = {
  ...types,
  text: "VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin",
} as const;

export const storedTypes: Readonly<Record<ColumnType, string>> = {
  text: "longtext",
  bigint: "bigint",
  double: "double",
  bool: "tinyint",
  timestamp: "datetime",
  json: "json",
};

export const storedKeyTypes: Readonly<Record<ColumnType, string>> = {
  ...storedTypes,
  text: "varchar",
};

export const databaseExists = (database: string): SqlStatement => ({
  sql: "SELECT 1 FROM information_schema.schemata WHERE schema_name = ?",
  values: [identifier(database)],
});

export const duplicateUpdate = (keys: ReadonlyArray<string>, updates: ReadonlyArray<string>) =>
  `ON DUPLICATE KEY UPDATE ${(updates.length > 0 ? updates : keys)
    .map((column) => `${column} = new.${column}`)
    .join(", ")}`;

export const mysqlDialect = (database: string): SqlDialect => ({
  table: (name) => `${quote(database)}.${quote(name)}`,
  identifier: quote,
  types,
  keyTypes,
  stateTypes: { state: TEXT, updatedAt: "DATETIME(6)" },
  placeholder: () => "?",
  maxParameters: 10_000,
  value: (type, value) =>
    type === "timestamp" && typeof value === "string" ? datetimeOf(value) : (value ?? null),
  onConflict: (keys, updates) => ` AS new ${duplicateUpdate(keys, updates)}`,
  stateText: (column) => column,
  nullsFirst: (column) => column,
  stateTableExists: {
    sql: "SELECT 1 FROM information_schema.tables WHERE table_schema = ? AND table_name = '_datatap_state'",
    values: [identifier(database)],
  },
});
