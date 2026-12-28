import type { CursorValue } from "@datatap/core";
import { changeCursor, readChangeCursor } from "@datatap/sql";

import { addGtid, countGtids, firstMissingGtid, formatGtidSet, parseGtidSet } from "./gtid.ts";
import type { GtidSet } from "./gtid.ts";

interface Anchor {
  readonly uuid: string;
  readonly gno: bigint;
  readonly time: bigint;
}

export interface Position {
  readonly table: string;
  readonly set: GtidSet;
  readonly anchor: Anchor;
}

const ANCHOR = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):([1-9]\d*)@(\d+)$/;

export const tablePath = (database: string, table: string) =>
  `${encodeURIComponent(database)}/${encodeURIComponent(table)}`;

export const holdsGtid = (set: GtidSet, { uuid, gno }: Pick<Anchor, "uuid" | "gno">) =>
  firstMissingGtid(addGtid(new Map(), uuid, gno), set) === undefined;

export const withoutGtid = (set: GtidSet, { uuid, gno }: Pick<Anchor, "uuid" | "gno">): GtidSet => {
  const rest = new Map(set);
  const intervals = (set.get(uuid) ?? []).flatMap(([start, end]) =>
    [
      [start, gno < end ? gno : end] as const,
      [gno < start ? start : gno + 1n, end] as const,
    ].filter(([from, to]) => from < to),
  );

  if (intervals.length === 0) {
    rest.delete(uuid);
  } else {
    rest.set(uuid, intervals);
  }

  return rest;
};

export const formatPosition = ({ table, set, anchor }: Position) =>
  changeCursor(
    countGtids(set),
    `${formatGtidSet(set)};${anchor.uuid}:${anchor.gno}@${anchor.time};${table}`,
  );

export const readPosition = (value: CursorValue): Position | undefined => {
  const cursor = readChangeCursor(value);
  const [gtids = "", noted = "", table = "", ...rest] = cursor?.detail.split(";") ?? [];
  const parsed = parseGtidSet(gtids);

  if (
    parsed.kind !== "set" ||
    countGtids(parsed.set) !== cursor?.count ||
    table === "" ||
    rest.length > 0
  ) {
    return undefined;
  }

  const [, uuid = "", gno = "0", time = "0"] = ANCHOR.exec(noted) ?? [];
  const anchor = { uuid, gno: BigInt(gno), time: BigInt(time) };

  return holdsGtid(parsed.set, anchor) ? { table, set: parsed.set, anchor } : undefined;
};
