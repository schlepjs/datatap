import type { CursorValue } from "@datatap/core";
import { changeCursor, readChangeCursor } from "@datatap/sql";

export interface Snapshot {
  readonly id: bigint;
  readonly committed: bigint;
}

const DETAIL = /^([0-9a-f-]{36})@(\d+)$/;

export const lakePosition = (table: string, snapshot: Snapshot) =>
  changeCursor(snapshot.id, `${table}@${snapshot.committed}`);

export const readLakePosition = (value: CursorValue) => {
  const read = readChangeCursor(value);
  const match = DETAIL.exec(read?.detail ?? "");

  return read === undefined || match === null
    ? undefined
    : { id: read.count, table: String(match[1]), committed: BigInt(String(match[2])) };
};
