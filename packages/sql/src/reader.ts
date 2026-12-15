import type { SourceRow, SourceValue } from "@datatap/core";
import type { DriverError } from "@datatap/core/internal";
import { Context } from "effect";
import type { Effect } from "effect";

import type { DiscoveredTable } from "./discover.ts";
import type { SqlDialect } from "./dialect.ts";
import type { SqlStatement } from "./statement.ts";

export type { SourceRow, SourceValue };

export type KeyPlaceholder = (column: string, placeholder: string) => string;

export interface TableReading {
  readonly columns: string;
  readonly keyPlaceholder: KeyPlaceholder;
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
