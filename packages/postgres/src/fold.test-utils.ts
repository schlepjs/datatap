import { Schema } from "effect";

import type { PgoutputMessage, Tuple } from "./pgoutput.ts";

const KEYS = 4;

const ORDERS_RELATION = 1;

export const Op = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("insert"),
    key: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: KEYS })),
    value: Schema.String.check(Schema.isPattern(/^[a-z]{1,4}$/)),
  }),
  Schema.Struct({
    kind: Schema.Literal("update"),
    key: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: KEYS })),
    value: Schema.String.check(Schema.isPattern(/^[a-z]{1,4}$/)),
    moveTo: Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: KEYS }))),
  }),
  Schema.Struct({
    kind: Schema.Literal("delete"),
    key: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: KEYS })),
  }),
  Schema.Struct({ kind: Schema.Literal("elsewhere"), relation: Schema.Literals([2, 3]) }),
]);

export const Identity = Schema.Literals(["default", "full"]);

export type Identity = typeof Identity.Type;

export type Op = typeof Op.Type;

export const Transactions = Schema.Array(Schema.Array(Op).check(Schema.isMaxLength(5))).check(
  Schema.isMaxLength(6),
);

export const FirstLsn = Schema.BigInt.check(
  Schema.makeFilter((value: bigint) => value > 0n && value < 2n ** 62n),
);

const text = (value: string | number) => ({ kind: "text", text: String(value) }) as const;

const row = (key: number, value: string): Tuple => [text(key), text(value)];

const keyOnly = (key: number): Tuple => [text(key), { kind: "null" }];

const RELATIONS: ReadonlyArray<PgoutputMessage> = [
  {
    kind: "relation",
    id: ORDERS_RELATION,
    schema: "public",
    name: "orders",
    columns: [
      { name: "id", typeOid: 20, key: true },
      { name: "v", typeOid: 25, key: false },
    ],
  },
  {
    kind: "relation",
    id: 2,
    schema: "public",
    name: "other",
    columns: [{ name: "id", typeOid: 20, key: true }],
  },
  {
    kind: "relation",
    id: 3,
    schema: "archive",
    name: "orders",
    columns: [
      { name: "id", typeOid: 20, key: true },
      { name: "v", typeOid: 25, key: false },
    ],
  },
];

const apply = (
  state: Map<number, string>,
  op: Op,
  identity: Identity,
): ReadonlyArray<PgoutputMessage> => {
  switch (op.kind) {
    case "insert":
      if (state.has(op.key)) {
        return [];
      }

      state.set(op.key, op.value);

      return [{ kind: "insert", relation: ORDERS_RELATION, new: row(op.key, op.value) }];
    case "update": {
      const target = op.moveTo ?? op.key;

      if (!state.has(op.key) || (target !== op.key && state.has(target))) {
        return [];
      }

      const was = row(op.key, state.get(op.key) ?? "");

      state.delete(op.key);
      state.set(target, op.value);

      return [
        {
          kind: "update",
          relation: ORDERS_RELATION,
          key: identity === "default" && target !== op.key ? keyOnly(op.key) : undefined,
          old: identity === "full" ? was : undefined,
          new: row(target, op.value),
        },
      ];
    }
    case "delete": {
      const value = state.get(op.key);

      if (value === undefined) {
        return [];
      }

      state.delete(op.key);

      return [
        {
          kind: "delete",
          relation: ORDERS_RELATION,
          before: identity === "full" ? row(op.key, value) : keyOnly(op.key),
        },
      ];
    }
    default:
      return [
        op.relation === 2
          ? { kind: "insert", relation: 2, new: [text(1)] }
          : { kind: "insert", relation: 3, new: row(1, "archived") },
      ];
  }
};

export const simulate = (
  transactions: ReadonlyArray<ReadonlyArray<Op>>,
  firstLsn: bigint,
  initial: ReadonlyMap<number, string>,
  identity: Identity,
) => {
  const state = new Map(initial);
  const messages: Array<PgoutputMessage> = [...RELATIONS];

  transactions.forEach((operations, index) => {
    messages.push({ kind: "begin" }, ...operations.flatMap((op) => apply(state, op, identity)), {
      kind: "commit",
      endLsn: firstLsn + BigInt(index) * 40n,
    });
  });

  return { messages, expected: state };
};
