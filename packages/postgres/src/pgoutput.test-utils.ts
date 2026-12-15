import { Schema } from "effect";

import type { PgoutputMessage, Tuple } from "./pgoutput.ts";

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const Oid = intBetween(0, 2 ** 31 - 1);

const Word64 = Schema.BigInt.check(
  Schema.makeFilter((value: bigint) => value >= 0n && value < 2n ** 64n),
);

const Name = Schema.String.check(Schema.isPattern(/^[a-z_][a-z0-9_]{0,11}$/));

const Text = Schema.String.check(Schema.isPattern(/^[a-z0-9 \u00e9\u4e2d\u{1F600}]{0,30}$/u));

const Column = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("null") }),
  Schema.Struct({ kind: Schema.Literal("unchanged") }),
  Schema.Struct({
    kind: Schema.Literal("text"),
    text: Text,
  }),
]);

const TupleOf = Schema.Array(Column).check(Schema.isMaxLength(5));

const RelationColumn = Schema.Struct({ name: Name, typeOid: Oid, key: Schema.Boolean });

const Messages = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("begin") }),
  Schema.Struct({ kind: Schema.Literal("commit"), endLsn: Word64 }),
  Schema.Struct({
    kind: Schema.Literal("relation"),
    id: Oid,
    schema: Name,
    name: Name,
    columns: Schema.Array(RelationColumn).check(Schema.isMaxLength(5)),
  }),
  Schema.Struct({ kind: Schema.Literal("insert"), relation: Oid, new: TupleOf }),
  Schema.Struct({
    kind: Schema.Literal("update"),
    relation: Oid,
    key: Schema.UndefinedOr(TupleOf),
    old: Schema.UndefinedOr(TupleOf),
    new: TupleOf,
  }).check(Schema.makeFilter(({ key, old }) => key === undefined || old === undefined)),
  Schema.Struct({ kind: Schema.Literal("delete"), relation: Oid, before: TupleOf }),
  Schema.Struct({
    kind: Schema.Literal("truncate"),
    relations: Schema.Array(Oid).check(Schema.isMaxLength(4)),
  }),
]);

export const Message = Messages;

const encoder = new TextEncoder();

const join = (parts: ReadonlyArray<Uint8Array>) => {
  const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;

  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }

  return bytes;
};

const int = (size: 1 | 2 | 4 | 8, value: number | bigint) => {
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  const wide = BigInt(value);

  for (let index = 0; index < size; index += 1) {
    view.setUint8(size - 1 - index, Number((wide >> BigInt(8 * index)) & 0xffn));
  }

  return bytes;
};

const tag = (character: string) => int(1, character.charCodeAt(0));

const cstring = (text: string) => join([encoder.encode(text), int(1, 0)]);

const tuple = (columns: Tuple) =>
  join([
    int(2, columns.length),
    ...columns.map((column) => {
      if (column.kind === "null") {
        return tag("n");
      }

      if (column.kind === "unchanged") {
        return tag("u");
      }

      const text = encoder.encode(column.text);

      return join([tag("t"), int(4, text.length), text]);
    }),
  ]);

const before = (message: { readonly key?: Tuple | undefined; readonly old?: Tuple | undefined }) =>
  message.key !== undefined
    ? [tag("K"), tuple(message.key)]
    : message.old === undefined
      ? []
      : [tag("O"), tuple(message.old)];

export const encodeMessage = (message: PgoutputMessage): Uint8Array => {
  switch (message.kind) {
    case "begin":
      return join([tag("B"), int(8, 1), int(8, 2), int(4, 3)]);
    case "commit":
      return join([tag("C"), int(1, 0), int(8, 4), int(8, message.endLsn), int(8, 5)]);
    case "relation":
      return join([
        tag("R"),
        int(4, message.id),
        cstring(message.schema),
        cstring(message.name),
        int(1, 100),
        int(2, message.columns.length),
        ...message.columns.flatMap((column) => [
          int(1, column.key ? 1 : 0),
          cstring(column.name),
          int(4, column.typeOid),
          int(4, 0),
        ]),
      ]);
    case "insert":
      return join([tag("I"), int(4, message.relation), tag("N"), tuple(message.new)]);
    case "update":
      return join([
        tag("U"),
        int(4, message.relation),
        ...before(message),
        tag("N"),
        tuple(message.new),
      ]);
    case "delete":
      return join([tag("D"), int(4, message.relation), tag("K"), tuple(message.before)]);
    case "truncate":
      return join([
        tag("T"),
        int(4, message.relations.length),
        int(1, 0),
        ...message.relations.map((relation) => int(4, relation)),
      ]);
    default:
      return tag("Y");
  }
};
