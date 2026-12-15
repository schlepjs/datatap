import { types } from "node:util";

import { isString, read } from "../read.ts";
import { keyedById } from "./tables.ts";
import type { TableStats } from "../report.ts";

export interface StoredRow {
  readonly id: number | undefined;
  readonly loadId: string | null;
  readonly status: string | undefined;
  readonly updatedAt: string | undefined;
  readonly customersId: number | undefined;
}

const isNumberOrBigInt = (candidate: unknown): candidate is number | bigint =>
  typeof candidate === "number" || typeof candidate === "bigint";

const isTimestampValue = (candidate: unknown): candidate is string | Date | bigint =>
  typeof candidate === "string" || types.isDate(candidate) || typeof candidate === "bigint";

const readNumber = (record: unknown, key: string): number | undefined => {
  const value = read(isNumberOrBigInt, record, key);

  return typeof value === "bigint" ? Number(value) : value;
};

const readTimestamp = (record: unknown, key: string): string | undefined => {
  const value = read(isTimestampValue, record, key);

  if (types.isDate(value)) {
    return value.toISOString();
  }

  if (typeof value === "bigint") {
    return new Date(Number(value / 1000n)).toISOString();
  }

  return value;
};

export const toStoredRow = (record: unknown): StoredRow => ({
  id: readNumber(record, "id"),
  loadId: read(isString, record, "_datatap_load_id") ?? null,
  status: read(isString, record, "status"),
  updatedAt: readTimestamp(record, "updated_at"),
  customersId: readNumber(record, "_customers_id"),
});

const latest = (values: ReadonlyArray<string | number | undefined>) =>
  values.reduce<string | number | null>((best, value) => {
    if (typeof value === "number") {
      return typeof best === "number" && best >= value ? best : value;
    }

    if (typeof value === "string") {
      return typeof best === "string" && Date.parse(best) >= Date.parse(value) ? best : value;
    }

    return best;
  }, null);

export const statsOf = (table: string, rows: ReadonlyArray<StoredRow>): TableStats => ({
  rows: rows.length,
  distinctIds: new Set(rows.map((row) => row.id)).size,
  loadIds: [...new Set(rows.map((row) => row.loadId))].toSorted((left, right) =>
    (left ?? "").localeCompare(right ?? ""),
  ),
  loadRows: rows.reduce<Record<string, number>>((counts, { loadId }) => {
    if (loadId !== null) {
      counts[loadId] = (counts[loadId] ?? 0) + 1;
    }

    return counts;
  }, {}),
  maxCursor: latest(rows.map((row) => (keyedById(table) ? row.id : row.updatedAt))),
});

export const idsOf = (rows: ReadonlyArray<StoredRow>) =>
  [...new Set(rows.flatMap((row) => (row.id === undefined ? [] : [row.id])))].toSorted(
    (left, right) => left - right,
  );
