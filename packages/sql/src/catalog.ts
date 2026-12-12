import type { SqlStatement } from "./statement.ts";

export interface SqlCatalog {
  readonly columns: (table: string) => SqlStatement;
  readonly physical: (name: string) => string;
}
