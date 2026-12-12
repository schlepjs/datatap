import type { ColumnDrift, ObservedTable, TableSchema } from "@datatap/core";

import { definitionType } from "./types.ts";

const LOW_CARDINALITY = /^LowCardinality\((.*)\)$/;

export const observation = (
  expected: TableSchema,
  columns: ReadonlyArray<{ readonly name: string; readonly type: string }>,
): ObservedTable => {
  if (columns.length === 0) {
    return { kind: "absent" };
  }

  const found = new Map(columns.map(({ name, type }) => [name, type]));
  const merges = expected.writeDisposition === "merge";

  return {
    kind: "present",
    drift: expected.columns.flatMap((column): ReadonlyArray<ColumnDrift> => {
      const type = found.get(column.name);
      const needed = definitionType(column, merges);

      if (type === undefined) {
        return [{ kind: "missing", column: column.name }];
      }

      return (LOW_CARDINALITY.exec(type)?.[1] ?? type) === needed
        ? []
        : [{ kind: "wrong-type", column: column.name, found: type, needed }];
    }),
  };
};
