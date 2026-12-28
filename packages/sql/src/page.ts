import { Predicate } from "effect";

import type { SqlDialect } from "./dialect.ts";
import type { Bound, KeyValue, ReadPlan } from "./plan.ts";
import type { KeyCondition, SourceRow, TableReading } from "./reader.ts";
import type { SqlStatement, SqlValue } from "./statement.ts";

type ReadDialect = Pick<SqlDialect, "table" | "identifier" | "placeholder" | "nullsFirst">;

const wholeRow = (dialect: ReadDialect): TableReading => ({
  columns: "*",
  keyCondition: (column, operator, placeholder) =>
    `${dialect.identifier(column)} ${operator} ${placeholder}`,
});

const afterClause = (
  dialect: ReadDialect,
  plan: ReadPlan,
  key: ReadonlyArray<KeyValue>,
  keyCondition: KeyCondition,
) => {
  const values: Array<SqlValue> = [];
  const compared = (
    { name, value }: { readonly name: string; readonly value: KeyValue },
    operator: "=" | ">",
  ) => {
    values.push(value);

    return keyCondition(name, operator, dialect.placeholder(values.length), value);
  };
  const pairs = plan.orderKey.flatMap((name, index) => {
    const value = key[index];

    return value === undefined ? [] : [{ name, value }];
  });
  const disjuncts = pairs.map((pair, last) => {
    const equal = pairs.slice(0, last).map((before) => compared(before, "="));

    return `(${[...equal, compared(pair, ">")].join(" AND ")})`;
  });

  return disjuncts.length === 0 ? undefined : { sql: disjuncts.join(" OR "), values };
};

const boundClause = (
  dialect: ReadDialect,
  plan: ReadPlan,
  bound: Bound,
  keyCondition: KeyCondition,
) => {
  if (bound.kind === "after") {
    return afterClause(dialect, plan, bound.key, keyCondition);
  }

  if (bound.kind === "from" && plan.cursorField !== undefined) {
    return {
      sql: keyCondition(plan.cursorField, ">=", dialect.placeholder(1), bound.value),
      values: [bound.value],
    };
  }

  return undefined;
};

export const pageStatement = (
  dialect: ReadDialect,
  plan: ReadPlan,
  bound: Bound,
  reading: TableReading = wholeRow(dialect),
): SqlStatement => {
  const clause = boundClause(dialect, plan, bound, reading.keyCondition);
  const order = plan.orderKey.map((column, index) =>
    index === 0 && column === plan.cursorField
      ? dialect.nullsFirst(dialect.identifier(column))
      : dialect.identifier(column),
  );
  const parts = [
    `SELECT ${reading.columns} FROM ${dialect.table(plan.table)}`,
    ...(clause === undefined ? [] : [`WHERE ${clause.sql}`]),
    ...(order.length === 0 ? [] : [`ORDER BY ${order.join(", ")}`]),
    ...(plan.paged ? [`LIMIT ${plan.pageSize}`] : []),
  ];

  return { sql: parts.join(" "), values: clause?.values ?? [] };
};

const isKeyValue = (value: unknown): value is KeyValue =>
  Predicate.isString(value) ||
  Predicate.isBigInt(value) ||
  Predicate.isBoolean(value) ||
  (Predicate.isNumber(value) && Number.isFinite(value));

export type KeyOf =
  | { readonly kind: "key"; readonly key: ReadonlyArray<KeyValue> }
  | { readonly kind: "invalid"; readonly column: string };

export const keyOf = (plan: ReadPlan, row: SourceRow): KeyOf => {
  const key: Array<KeyValue> = [];

  for (const column of plan.orderKey) {
    const value = row[column];

    if (!isKeyValue(value)) {
      return { kind: "invalid", column };
    }

    key.push(value);
  }

  return { kind: "key", key };
};
