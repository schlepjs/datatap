import { lsnColumnTaken } from "@datatap/sql";
import type { SourceRow, SourceValue } from "@datatap/sql";
import { Schema } from "effect";

import { LSN_FIELD, lsnValue } from "./lsn.ts";
import type { PgoutputMessage, Relation, Tuple } from "./pgoutput.ts";

interface ChangeFault {
  readonly message: string;
  readonly hint: string;
}

export type Fold =
  | {
      readonly kind: "ok";
      readonly records: ReadonlyArray<SourceRow>;
      readonly deletes: ReadonlySet<SourceRow>;
      readonly lastCommit: bigint | undefined;
    }
  | ({ readonly kind: "fault" } & ChangeFault);

export interface Target {
  readonly schema: string;
  readonly name: string;
}

type Parse = (oid: number) => (text: string) => SourceValue;

interface Pending {
  readonly row: SourceRow;
  readonly gone: boolean;
}

class Faulted extends Schema.TaggedError<Faulted, { readonly brand: unique symbol }>()("Faulted", {
  message: Schema.String,
  hint: Schema.String,
}) {}

const REPLICA_IDENTITY_HINT =
  "Run ALTER TABLE ... REPLICA IDENTITY FULL on the table so that Postgres sends the whole old row, then run with fullRefresh: true.";

const KEY_HINT =
  "Give primaryKey the columns of the table's primary key, or of its REPLICA IDENTITY index.";

const TRUNCATE_HINT =
  "A TRUNCATE removes every row, and a change source cannot turn it into deletes. Run with fullRefresh: true to load the table again from a new slot.";

const fail = (message: string, hint: string): never => {
  throw new Faulted({ message, hint });
};

type Column = Relation["columns"][number];

interface KeyColumn {
  readonly index: number;
  readonly column: Column;
}

type RowChange = Extract<PgoutputMessage, { readonly kind: "insert" | "update" | "delete" }>;

const columnValue = (
  relation: Relation,
  parse: Parse,
  column: Column,
  index: number,
  tuple: Tuple,
  fallback: Tuple | undefined,
): SourceValue => {
  const given = tuple[index];

  if (given === undefined) {
    return fail(
      `A change to "${relation.name}" has ${tuple.length} columns where the table has ${relation.columns.length}.`,
      "The table changed shape while the slot held changes. Run with fullRefresh: true.",
    );
  }

  const settled = given.kind === "unchanged" ? fallback?.[index] : given;

  if (settled === undefined || settled.kind === "unchanged") {
    return fail(
      `An update of "${relation.name}" left column "${column.name}" unchanged, and Postgres did not send its old value.`,
      REPLICA_IDENTITY_HINT,
    );
  }

  return settled.kind === "null" ? null : parse(column.typeOid)(settled.text);
};

const rowOf = (relation: Relation, parse: Parse, tuple: Tuple, fallback?: Tuple): SourceRow => {
  const row: Record<string, SourceValue> = {};

  relation.columns.forEach((column, index) => {
    row[column.name] = columnValue(relation, parse, column, index, tuple, fallback);
  });

  return row;
};

const keyColumns = (relation: Relation, primaryKey: ReadonlyArray<string>): Array<KeyColumn> =>
  primaryKey.map((name) => {
    const index = relation.columns.findIndex((column) => column.name === name);
    const column = relation.columns[index];

    return column === undefined
      ? fail(`The published table "${relation.name}" has no column "${name}".`, KEY_HINT)
      : { index, column };
  });

const textAt = (tuple: Tuple, index: number) => {
  const given = tuple[index];

  return given?.kind === "text" ? given.text : undefined;
};

const keyRowOf = (
  relation: Relation,
  parse: Parse,
  primaryKey: ReadonlyArray<string>,
  tuple: Tuple,
): SourceRow => {
  const row: Record<string, SourceValue> = {};

  for (const { index, column } of keyColumns(relation, primaryKey)) {
    if (textAt(tuple, index) === undefined) {
      fail(
        `A change to "${relation.name}" does not carry the primary key column "${column.name}".`,
        KEY_HINT,
      );
    }

    row[column.name] = columnValue(relation, parse, column, index, tuple, undefined);
  }

  return row;
};

const keyChanged = (
  relation: Relation,
  primaryKey: ReadonlyArray<string>,
  before: Tuple,
  after: Tuple,
) =>
  keyColumns(relation, primaryKey).some(
    ({ index }) => textAt(before, index) !== textAt(after, index),
  );

const apply = (
  message: RowChange,
  relation: Relation,
  parse: Parse,
  primaryKey: ReadonlyArray<string>,
): ReadonlyArray<Pending> => {
  if (message.kind === "delete") {
    return [{ row: keyRowOf(relation, parse, primaryKey, message.before), gone: true }];
  }

  const { key, old } = message.kind === "update" ? message : { key: undefined, old: undefined };
  const before = key ?? old;
  const upsert: Pending = { row: rowOf(relation, parse, message.new, old), gone: false };

  return before !== undefined && keyChanged(relation, primaryKey, before, message.new)
    ? [{ row: keyRowOf(relation, parse, primaryKey, before), gone: true }, upsert]
    : [upsert];
};

const foldAll = (
  messages: Iterable<PgoutputMessage>,
  target: Target,
  primaryKey: ReadonlyArray<string>,
  parse: Parse,
) => {
  const relations = new Map<number, Relation>();
  const records: Array<SourceRow> = [];
  const deletes = new Set<SourceRow>();
  let pending: Array<Pending> = [];
  let lastCommit: bigint | undefined;

  const ours = (id: number) => {
    const relation = relations.get(id);

    return relation?.schema === target.schema && relation.name === target.name
      ? relation
      : undefined;
  };

  for (const message of messages) {
    switch (message.kind) {
      case "malformed":
        return fail(
          `Postgres sent a change that datatap cannot read: ${message.reason}.`,
          "Check that the server speaks pgoutput protocol version 1, then run again.",
        );
      case "relation":
        relations.set(message.id, message);
        break;
      case "commit":
        pending.forEach((change, sequence) => {
          const row = { ...change.row, [LSN_FIELD]: lsnValue(message.endLsn, sequence) };

          records.push(row);

          if (change.gone) {
            deletes.add(row);
          }
        });
        pending = [];
        lastCommit = message.endLsn;
        break;
      case "truncate":
        if (message.relations.some((id) => ours(id) !== undefined)) {
          return fail(`Table "${target.name}" was truncated.`, TRUNCATE_HINT);
        }

        break;
      case "insert":
      case "update":
      case "delete": {
        const relation = ours(message.relation);

        if (relation !== undefined) {
          if (relation.columns.some((column) => column.name === LSN_FIELD)) {
            const { message: reason, hint } = lsnColumnTaken(relation.name);

            return fail(reason, hint);
          }

          pending.push(...apply(message, relation, parse, primaryKey));
        }

        break;
      }
      default:
        break;
    }
  }

  return { records, deletes, lastCommit };
};

export const foldChanges = (
  messages: Iterable<PgoutputMessage>,
  target: Target,
  primaryKey: ReadonlyArray<string>,
  parse: Parse,
): Fold => {
  try {
    return { kind: "ok", ...foldAll(messages, target, primaryKey, parse) };
  } catch (error) {
    if (Schema.is(Faulted)(error)) {
      return { kind: "fault", message: error.message, hint: error.hint };
    }

    throw error;
  }
};
