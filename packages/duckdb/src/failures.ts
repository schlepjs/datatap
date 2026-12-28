import type { FailureClassification } from "@datatap/core";
import { Predicate } from "effect";

const CONFLICT: FailureClassification = {
  kind: "transient",
  hint: "Another transaction in this process conflicted with this run on the same database. Run again.",
};

const LOST_COMMIT: FailureClassification = {
  kind: "transient",
  hint: "A writer outside datatap's lock, such as another connection in your app, committed a conflicting change first, so DuckDB rolled this run back. Run again: the new run writes over that change.",
};

const FILE_LOCKED: FailureClassification = {
  kind: "transient",
  hint: "Another process holds the DuckDB file open. DuckDB allows one process to write a database file at a time, so stop the other process or run again once it has closed the file.",
};

const NOT_WRITABLE: FailureClassification = {
  kind: "auth",
  hint: "DuckDB cannot write to the database file or its directory. Check their permissions, and that the database is not opened read-only.",
};

const REJECTED_VALUE: FailureClassification = {
  kind: "data",
  hint: "DuckDB rejected a value because it breaks a constraint or cannot be converted to its column type. Check the records the source returns.",
};

const EXPIRED_SNAPSHOT: FailureClassification = {
  kind: "data",
  hint: "DuckLake expired a snapshot that datatap still needed, so changes may be lost. Run with fullRefresh: true to load the table again, and expire only snapshots older than the time between runs.",
};

const OTHER_METADATA_SCHEMA: FailureClassification = {
  kind: "data",
  hint: "changes() reads the column history of the lake from the default schema of its metadata database. A lake attached with METADATA_SCHEMA or METADATA_CATALOG is not supported.",
};

const BY_MESSAGE: ReadonlyArray<readonly [RegExp, FailureClassification]> = [
  [/^TransactionContext Error: Conflict on/, CONFLICT],
  [/^TransactionContext Error: Catalog write-write conflict/, CONFLICT],
  [
    /^TransactionContext Error: Failed to commit: PRIMARY KEY or UNIQUE constraint violation/,
    LOST_COMMIT,
  ],
  [/^IO Error: (?:Failed to attach DuckLake MetaData .*)?Could not set lock on file/s, FILE_LOCKED],
  [/^IO Error: Cannot open file .*: Permission denied/s, NOT_WRITABLE],
  [/which is attached in read-only mode!/, NOT_WRITABLE],
  [/^Constraint Error:/, REJECTED_VALUE],
  [/^Conversion Error:/, REJECTED_VALUE],
  [/^Out of Range Error:/, REJECTED_VALUE],
  [/^Invalid Input Error: No snapshot found at version/, EXPIRED_SNAPSHOT],
  [/Table with name ducklake_(table|column) does not exist/, OTHER_METADATA_SCHEMA],
];

export const classifyDuckdbError = (error: unknown): FailureClassification | undefined =>
  Predicate.isError(error)
    ? BY_MESSAGE.find(([pattern]) => pattern.test(error.message))?.[1]
    : undefined;
