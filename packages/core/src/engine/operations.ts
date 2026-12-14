import { Effect } from "effect";

import type { Row } from "../destination.ts";
import { DataError } from "../errors.ts";
import { describeCause } from "../failure.ts";
import type { Resource } from "../resource.ts";
import type { DataRecord, TableSchema } from "../schema/types.ts";
import { keyColumnsOf, primaryKeyWith } from "./fingerprint.ts";

export interface SplitMerge {
  readonly live: ReadonlyArray<Row>;
  readonly gone: ReadonlyArray<Row>;
}

const NO_FLAGS: ReadonlyArray<boolean> = [];

export const markDeleted = (resource: Resource, records: ReadonlyArray<DataRecord>) => {
  const { deleted } = resource;

  return deleted === undefined
    ? Effect.succeed(NO_FLAGS)
    : Effect.try({
        try: () =>
          records.map((record) => {
            const verdict: unknown = deleted(record);

            if (typeof verdict !== "boolean") {
              throw new TypeError(`it returned ${String(verdict)}, not a boolean`);
            }

            return verdict;
          }),
        catch: (cause) =>
          new DataError({
            resource: resource.name,
            message: `The deleted function of resource "${resource.name}" failed: ${describeCause(cause)}`,
          }),
      });
};

export const countDeleted = (flags: ReadonlyArray<boolean>) => {
  let count = 0;

  for (const flag of flags) {
    if (flag) {
      count += 1;
    }
  }

  return count;
};

export const splitMergeBatch = (
  rows: ReadonlyArray<Row>,
  flags: ReadonlyArray<boolean>,
  table: TableSchema,
  deletedCount: number,
): SplitMerge => {
  const keyColumns = keyColumnsOf(table);

  if (deletedCount === 0) {
    const byKey = new Map<string, Row>();

    for (const row of rows) {
      byKey.set(primaryKeyWith(keyColumns, row), row);
    }

    return { live: [...byKey.values()], gone: [] };
  }

  const byKey = new Map<string, { readonly row: Row; readonly deleted: boolean }>();

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];

    if (row !== undefined) {
      byKey.set(primaryKeyWith(keyColumns, row), { row, deleted: flags[index] === true });
    }
  }

  const live: Array<Row> = [];
  const gone: Array<Row> = [];

  for (const entry of byKey.values()) {
    if (entry.deleted) {
      const keyRow: Record<string, Row[string]> = {};

      for (const column of keyColumns) {
        keyRow[column.name] = entry.row[column.name] ?? null;
      }

      gone.push(keyRow);
    } else {
      live.push(entry.row);
    }
  }

  return { live, gone };
};
