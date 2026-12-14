import type { FailureClassification } from "@datatap/core";
import { Predicate } from "effect";

const UNREACHABLE: FailureClassification = {
  kind: "transient",
  hint: "Postgres refused, dropped or could not be reached over the connection. Check that the server is running and accepts connections, then run again.",
};

const CONFLICT: FailureClassification = {
  kind: "transient",
  hint: "Another transaction conflicted with this run. Run again.",
};

const CONNECTION_SLOTS: FailureClassification = {
  kind: "transient",
  hint: "Postgres has no free connection slots. Close other connections or raise max_connections, then run again.",
};

const REJECTED_CREDENTIALS: FailureClassification = {
  kind: "auth",
  hint: "Postgres rejected the credentials. Check the user and password in the connection string.",
};

const MISSING_PRIVILEGE: FailureClassification = {
  kind: "auth",
  hint: "The user in the connection string lacks a privilege this run needs. Grant it the privileges it needs (SELECT on the table to read it; CREATE on the schema and the table privileges to write it), or connect as another user.",
};

const REJECTED_VALUE: FailureClassification = {
  kind: "data",
  hint: "Postgres rejected a value because it does not fit its column type or a constraint. Check the records the source returns.",
};

const MISSING_OBJECT: FailureClassification = {
  kind: "data",
  hint: "A publication or replication slot this run names does not exist. Create the publication with CREATE PUBLICATION name FOR TABLE ..., and run with fullRefresh: true to create a lost slot again.",
};

const NOT_LOGICAL: FailureClassification = {
  kind: "data",
  hint: "Postgres refused the replication slot. If wal_level is not logical, set wal_level = logical in postgresql.conf, restart Postgres, and run again. If Postgres says the slot can no longer be read, it removed the log the slot needs: drop the slot with SELECT pg_drop_replication_slot(slot_name), then run with fullRefresh: true.",
};

const NO_FREE_SLOT: FailureClassification = {
  kind: "data",
  hint: "Postgres has no free replication slot. Raise max_replication_slots, or drop a slot that no run uses (SELECT pg_drop_replication_slot(slot_name)), then run again.",
};

const SLOT_IN_USE: FailureClassification = {
  kind: "transient",
  hint: "Another run is using this replication slot. Wait for it to end, then run again. Give each table its own slot.",
};

const BY_CODE: ReadonlyMap<string, FailureClassification> = new Map([
  ["57P01", UNREACHABLE],
  ["57P02", UNREACHABLE],
  ["57P03", UNREACHABLE],
  ["53300", CONNECTION_SLOTS],
  ["40001", CONFLICT],
  ["40P01", CONFLICT],
  ["42501", MISSING_PRIVILEGE],
  ["ECONNREFUSED", UNREACHABLE],
  ["ECONNRESET", UNREACHABLE],
  ["ETIMEDOUT", UNREACHABLE],
  ["EPIPE", UNREACHABLE],
  ["EAI_AGAIN", UNREACHABLE],
]);

const BY_SQLSTATE_CLASS: ReadonlyMap<string, FailureClassification> = new Map([
  ["08", UNREACHABLE],
  ["28", REJECTED_CREDENTIALS],
  ["22", REJECTED_VALUE],
  ["23", REJECTED_VALUE],
]);

const SQLSTATE_CLASS_LENGTH = 2;

export const classifyPostgresError = (error: unknown): FailureClassification | undefined => {
  if (!Predicate.hasProperty(error, "code") || !Predicate.isString(error.code)) {
    return undefined;
  }

  return (
    BY_CODE.get(error.code) ?? BY_SQLSTATE_CLASS.get(error.code.slice(0, SQLSTATE_CLASS_LENGTH))
  );
};

const BY_REPLICATION_CODE: ReadonlyMap<string, FailureClassification> = new Map([
  ["42704", MISSING_OBJECT],
  ["55000", NOT_LOGICAL],
  ["53400", NO_FREE_SLOT],
  ["55006", SLOT_IN_USE],
]);

export const classifyChangesError = (error: unknown): FailureClassification | undefined =>
  (Predicate.hasProperty(error, "code") && Predicate.isString(error.code)
    ? BY_REPLICATION_CODE.get(error.code)
    : undefined) ?? classifyPostgresError(error);
