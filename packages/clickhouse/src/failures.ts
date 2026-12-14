import type { FailureClassification, FailureKind } from "@datatap/core";
import { Predicate, Schema } from "effect";

export class StateConflict extends Schema.TaggedError<
  StateConflict,
  { readonly brand: unique symbol }
>()("StateConflict", { table: Schema.String, message: Schema.String }) {
  get kind(): FailureKind {
    return "transient";
  }

  get hint() {
    return "Another run committed the same table while this run was loading it. The rows this run staged were dropped. Run again, and do not load one table from two runs at the same time.";
  }
}

export class CommitNotApplied extends Schema.TaggedError<
  CommitNotApplied,
  { readonly brand: unique symbol }
>()("CommitNotApplied", { table: Schema.String, message: Schema.String }) {
  get kind(): FailureKind {
    return "transient";
  }

  get hint() {
    return "This run's commit is recorded, but moving its rows into the table failed. The next run of this table finishes the move before it loads anything, so run again. If the message says the tables have different structure, a column of the table was added, dropped or retyped during the run: put the columns back as datatap created them, and the next run finishes the move.";
  }
}

export class DeleteNeedsVersionedTable extends Schema.TaggedError<
  DeleteNeedsVersionedTable,
  { readonly brand: unique symbol }
>()("DeleteNeedsVersionedTable", { table: Schema.String, message: Schema.String }) {
  get kind(): FailureKind {
    return "data";
  }

  get hint() {
    return "datatap created this table before it could hold deleted rows, and ClickHouse cannot change an engine in place. Run this resource once with fullRefresh: true, which reloads it into a rebuilt ReplacingMergeTree(_datatap_version, _datatap_deleted) table, and deletes work from then on. If that run is refused the same way, datatap holds no state for this table yet: drop the table and run again.";
  }
}

const UNREACHABLE: FailureClassification = {
  kind: "transient",
  hint: "ClickHouse refused, dropped or did not answer the connection. Check that the server is running and reachable at the url, then run again.",
};

const OVERLOADED: FailureClassification = {
  kind: "transient",
  hint: "ClickHouse is busy or out of resources, or a replica or Keeper was unavailable. Run again.",
};

const LOST_TABLE: FailureClassification = {
  kind: "transient",
  hint: "A table this run was writing was dropped by another run of the same table. Run again.",
};

const REJECTED_CREDENTIALS: FailureClassification = {
  kind: "auth",
  hint: "ClickHouse rejected the user or password. Check them in the url or the client options.",
};

const MISSING_PRIVILEGE: FailureClassification = {
  kind: "auth",
  hint: "The ClickHouse user lacks a privilege this run needs, or is read-only. datatap needs CREATE, ALTER, INSERT, SELECT, DROP and TRUNCATE on the database.",
};

const REJECTED_VALUE: FailureClassification = {
  kind: "data",
  hint: "ClickHouse rejected a value because it does not fit its column type. Check the records the source returns.",
};

const BY_CODE: ReadonlyMap<string, FailureClassification> = new Map([
  ["ECONNREFUSED", UNREACHABLE],
  ["ECONNRESET", UNREACHABLE],
  ["ETIMEDOUT", UNREACHABLE],
  ["EPIPE", UNREACHABLE],
  ["EAI_AGAIN", UNREACHABLE],
  ["159", OVERLOADED],
  ["202", OVERLOADED],
  ["203", OVERLOADED],
  ["209", UNREACHABLE],
  ["210", UNREACHABLE],
  ["241", OVERLOADED],
  ["242", OVERLOADED],
  ["285", OVERLOADED],
  ["286", OVERLOADED],
  ["319", OVERLOADED],
  ["999", OVERLOADED],
  ["60", LOST_TABLE],
  ["164", MISSING_PRIVILEGE],
  ["497", MISSING_PRIVILEGE],
  ["192", REJECTED_CREDENTIALS],
  ["193", REJECTED_CREDENTIALS],
  ["194", REJECTED_CREDENTIALS],
  ["516", REJECTED_CREDENTIALS],
  ["6", REJECTED_VALUE],
  ["26", REJECTED_VALUE],
  ["27", REJECTED_VALUE],
  ["38", REJECTED_VALUE],
  ["41", REJECTED_VALUE],
  ["53", REJECTED_VALUE],
  ["69", REJECTED_VALUE],
  ["70", REJECTED_VALUE],
  ["72", REJECTED_VALUE],
  ["117", REJECTED_VALUE],
  ["321", REJECTED_VALUE],
  ["349", REJECTED_VALUE],
]);

const TIMED_OUT = /^Timeout error\.?$/;

export const classifyClickhouseError = (error: unknown): FailureClassification | undefined => {
  if (Predicate.hasProperty(error, "code") && Predicate.isString(error.code)) {
    return BY_CODE.get(error.code);
  }

  return Predicate.isError(error) && TIMED_OUT.test(error.message) ? UNREACHABLE : undefined;
};
