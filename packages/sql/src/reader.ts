import type { SourceRow, SourceValue } from "@datatap/core";
import type { DriverError } from "@datatap/core/internal";
import { Context } from "effect";
import type { Effect } from "effect";

import type { DiscoveredTable } from "./discover.ts";
import type { SqlDialect } from "./dialect.ts";
import type { SqlStatement, SqlValue } from "./statement.ts";

export type { SourceRow, SourceValue };

export type KeyCondition = (
  column: string,
  operator: "=" | ">" | ">=",
  placeholder: string,
  value: SqlValue,
) => string;

export interface TableReading {
  readonly columns: string;
  readonly keyCondition: KeyCondition;
}

export class SqlReader extends Context.Service<
  SqlReader,
  {
    readonly dialect: Pick<SqlDialect, "table" | "identifier" | "placeholder" | "nullsFirst">;
    readonly query: (
      statement: SqlStatement,
    ) => Effect.Effect<ReadonlyArray<SourceRow>, DriverError>;
    readonly tables: Effect.Effect<ReadonlyArray<DiscoveredTable>, DriverError>;
    readonly reading?: (table: string) => Effect.Effect<TableReading, DriverError>;
  }
>()("@datatap/sql/reader/SqlReader") {}
