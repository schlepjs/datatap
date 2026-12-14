import type { ColumnType, Row } from "@datatap/core";

import type { SqlStatement, SqlValue } from "./statement.ts";

export interface SqlDialect {
  readonly table: (name: string) => string;
  readonly identifier: (name: string) => string;
  readonly types: Readonly<Record<ColumnType, string>>;
  readonly keyTypes: Readonly<Record<ColumnType, string>>;
  readonly stateTypes: { readonly state: string; readonly updatedAt: string };
  readonly placeholder: (position: number) => string;
  readonly maxParameters: number;
  readonly value: (type: ColumnType, value: Row[string] | undefined) => SqlValue;
  readonly onConflict: (keys: ReadonlyArray<string>, updates: ReadonlyArray<string>) => string;
  readonly stateText: (column: string) => string;
  readonly nullsFirst: (column: string) => string;
  readonly stateTableExists: SqlStatement;
}

export const onConflictDoUpdate: SqlDialect["onConflict"] = (keys, updates) =>
  ` ON CONFLICT (${keys.join(", ")}) ${
    updates.length > 0
      ? `DO UPDATE SET ${updates.map((column) => `${column} = EXCLUDED.${column}`).join(", ")}`
      : "DO NOTHING"
  }`;

export const castStateAsText: SqlDialect["stateText"] = (column) => `CAST(${column} AS TEXT)`;

export const orderNullsFirst: SqlDialect["nullsFirst"] = (column) => `${column} NULLS FIRST`;

export const quoteDouble = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

const FNV_OFFSET = 0x81_1c_9d_c5;
const FNV_PRIME = 0x01_00_01_93;

export const hash32 = (text: string) => {
  let hash = FNV_OFFSET;

  for (const character of text) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), FNV_PRIME);
  }

  return (hash >>> 0).toString(16).padStart(8, "0");
};
