import type { FailureClassification } from "@datatap/core";
import { DriverError } from "@datatap/core/internal";
import { Predicate, Schema } from "effect";

const UNREACHABLE: FailureClassification = {
  kind: "transient",
  hint: "MySQL refused, dropped or could not be reached over the connection. Check that the server is running and accepts connections, then run again.",
};

const CONFLICT: FailureClassification = {
  kind: "transient",
  hint: "Another transaction conflicted with this run. Run again.",
};

const CONNECTION_SLOTS: FailureClassification = {
  kind: "transient",
  hint: "MySQL has no free connections. Close other connections or raise max_connections, then run again.",
};

const REJECTED_CREDENTIALS: FailureClassification = {
  kind: "auth",
  hint: "MySQL rejected the credentials. Check the user and password in the connection uri.",
};

const INSECURE_AUTHENTICATION: FailureClassification = {
  kind: "auth",
  hint: "The user authenticates with caching_sha2_password, and MySQL needs a secure connection to send its password key. Connect over TLS (ssl in the connection options), or add allowPublicKeyRetrieval=true to the uri on a network you trust.",
};

const MISSING_PRIVILEGE: FailureClassification = {
  kind: "auth",
  hint: "The user in the connection uri lacks a privilege this run needs. Grant it the privileges it needs (SELECT on the table to read it; CREATE, ALTER, INSERT, UPDATE, DELETE and DROP on the database to write it), or connect as another user.",
};

const REJECTED_VALUE: FailureClassification = {
  kind: "data",
  hint: "MySQL rejected a value because it does not fit its column type or a constraint. Check the records the source returns.",
};

const PACKET_TOO_LARGE: FailureClassification = {
  kind: "data",
  hint: "One batch of rows is larger than MySQL's max_allowed_packet. Lower batchSize or raise max_allowed_packet.",
};

const PRIMARY_KEY_REQUIRED: FailureClassification = {
  kind: "data",
  hint: "MySQL requires every table to have a primary key (sql_require_primary_key), and datatap creates an append or replace table without one. Create the table yourself with a primary key, which datatap keeps, or turn on sql_generate_invisible_primary_key, then run again.",
};

const BY_CODE: ReadonlyMap<string, FailureClassification> = new Map([
  ["ER_SERVER_SHUTDOWN", UNREACHABLE],
  ["ER_CONNECTION_KILLED", UNREACHABLE],
  ["ER_CLIENT_INTERACTION_TIMEOUT", UNREACHABLE],
  ["PROTOCOL_CONNECTION_LOST", UNREACHABLE],
  ["ER_CON_COUNT_ERROR", CONNECTION_SLOTS],
  ["ER_LOCK_WAIT_TIMEOUT", CONFLICT],
  ["ER_LOCK_DEADLOCK", CONFLICT],
  ["ER_ACCESS_DENIED_ERROR", REJECTED_CREDENTIALS],
  ["ER_ACCESS_DENIED_NO_PASSWORD_ERROR", REJECTED_CREDENTIALS],
  ["PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED", INSECURE_AUTHENTICATION],
  ["ER_DBACCESS_DENIED_ERROR", MISSING_PRIVILEGE],
  ["ER_TABLEACCESS_DENIED_ERROR", MISSING_PRIVILEGE],
  ["ER_COLUMNACCESS_DENIED_ERROR", MISSING_PRIVILEGE],
  ["ER_SPECIFIC_ACCESS_DENIED_ERROR", MISSING_PRIVILEGE],
  ["ER_TRUNCATED_WRONG_VALUE_FOR_FIELD", REJECTED_VALUE],
  ["ER_WARN_DATA_TRUNCATED", REJECTED_VALUE],
  ["ER_CHECK_CONSTRAINT_VIOLATED", REJECTED_VALUE],
  ["ER_NET_PACKET_TOO_LARGE", PACKET_TOO_LARGE],
  ["ER_TABLE_WITHOUT_PK", PRIMARY_KEY_REQUIRED],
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
  ["40", CONFLICT],
]);

const SQLSTATE_CLASS_LENGTH = 2;

const textOf = (error: unknown, property: "code" | "sqlState") =>
  Predicate.hasProperty(error, property) && Predicate.isString(error[property])
    ? error[property]
    : undefined;

export const classifyMysqlError = (error: unknown): FailureClassification | undefined => {
  const code = textOf(error, "code");
  const sqlState = textOf(error, "sqlState");

  return (
    (code === undefined ? undefined : BY_CODE.get(code)) ??
    (sqlState === undefined
      ? undefined
      : BY_SQLSTATE_CLASS.get(sqlState.slice(0, SQLSTATE_CLASS_LENGTH)))
  );
};

const BINLOG_UNAVAILABLE: FailureClassification = {
  kind: "data",
  hint: "MySQL cannot serve the binary log from the stored position. Run with fullRefresh: true to load the table again, and keep the log longer with binlog_expire_logs_seconds.",
};

const REPLICATION_PRIVILEGE: FailureClassification = {
  kind: "auth",
  hint: "Following changes needs REPLICATION SLAVE and REPLICATION CLIENT. Run GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO the user in the connection uri.",
};

const POOL_SETTINGS: FailureClassification = {
  kind: "data",
  hint: "Give mysqlSource() a uri, or install the newest mysql2 3.",
};

const SERVER_BEHIND: FailureClassification = {
  kind: "transient",
  hint: "Either the address leads to several servers and this one has not caught up, or the server was just reset. Run again, and point mysqlSource() at one server if this keeps happening.",
};

class CodedError extends Schema.TaggedError<CodedError, { readonly brand: unique symbol }>()(
  "CodedError",
  { code: Schema.String, message: Schema.String },
) {}

export const codedError = (
  code: "DATATAP_POOL_SETTINGS" | "DATATAP_SERVER_BEHIND",
  message: string,
) => new DriverError({ cause: new CodedError({ code, message }) });

const BY_REPLICATION_CODE: ReadonlyMap<string, FailureClassification> = new Map([
  ["ER_SOURCE_FATAL_ERROR_READING_BINLOG", BINLOG_UNAVAILABLE],
  ["ER_MASTER_FATAL_ERROR_READING_BINLOG", BINLOG_UNAVAILABLE],
  ["ER_SPECIFIC_ACCESS_DENIED_ERROR", REPLICATION_PRIVILEGE],
  ["DATATAP_POOL_SETTINGS", POOL_SETTINGS],
  ["DATATAP_SERVER_BEHIND", SERVER_BEHIND],
]);

export const classifyChangesError = (error: unknown): FailureClassification | undefined =>
  BY_REPLICATION_CODE.get(textOf(error, "code") ?? "") ?? classifyMysqlError(error);
