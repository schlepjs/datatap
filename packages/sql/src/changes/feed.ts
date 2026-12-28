import type { CursorValue, Resource } from "@datatap/core";
import type { DriverError } from "@datatap/core/internal";
import type { Effect } from "effect";

import { SqlReadError } from "../errors.ts";
import type { SourceRow } from "../reader.ts";

export const LSN_FIELD = "_lsn";

export interface CopyStart {
  readonly token: string;
  readonly mark: string;
  readonly stamp: (sequence: number) => string;
  readonly copy?: Resource | undefined;
}

export interface ChangeBatch {
  readonly reached: string;
  readonly records: ReadonlyArray<SourceRow>;
  readonly deletes: ReadonlySet<SourceRow>;
  readonly inLogOrder?: boolean | undefined;
}

type FeedError = DriverError | SqlReadError;

export interface ChangeFeed {
  readonly start: Effect.Effect<CopyStart, FeedError>;
  readonly resume: (token: string) => Effect.Effect<CopyStart | undefined, FeedError>;
  readonly read: (cursor: CursorValue) => Effect.Effect<ChangeBatch, FeedError>;
}

export const changesErrorFor = (source: string, table: string) => (message: string, hint: string) =>
  new SqlReadError({ source, table, message, kind: "data", hint, cause: message });

export const lsnColumnTaken = (table: string) => ({
  message: `The table "${table}" has a column named "${LSN_FIELD}", which is the name of the column that datatap adds.`,
  hint: "Rename the column, or load the table with table().",
});
