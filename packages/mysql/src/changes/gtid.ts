export type GtidSet = ReadonlyMap<string, ReadonlyArray<readonly [start: bigint, end: bigint]>>;

type ParsedGtidSet =
  | { readonly kind: "set"; readonly set: GtidSet }
  | { readonly kind: "tagged" | "invalid" };

type Intervals = NonNullable<ReturnType<GtidSet["get"]>>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTERVAL = /^([1-9]\d*)(?:-([1-9]\d*))?$/;
const TAG = /^[a-z_]\w*$/i;

const merged = (intervals: Intervals): Intervals => {
  const result: Array<readonly [bigint, bigint]> = [];

  for (const [start, end] of intervals.toSorted(([left], [right]) => (left < right ? -1 : 1))) {
    const last = result.at(-1);

    if (last === undefined || start > last[1]) {
      result.push([start, end]);
    } else if (end > last[1]) {
      result[result.length - 1] = [last[0], end];
    }
  }

  return result;
};

export const parseGtidSet = (text: string): ParsedGtidSet => {
  const set = new Map<string, Intervals>();

  for (const part of text.replaceAll(/\s/g, "").split(",").filter(Boolean)) {
    const [uuid = "", ...segments] = part.split(":");
    const intervals = [...(set.get(uuid.toLowerCase()) ?? [])];

    if (!UUID.test(uuid) || segments.length === 0) {
      return { kind: "invalid" };
    }

    for (const segment of segments) {
      const match = INTERVAL.exec(segment);

      if (match === null) {
        return { kind: TAG.test(segment) ? "tagged" : "invalid" };
      }

      const [, first = "", last = first] = match;

      if (BigInt(last) < BigInt(first)) {
        return { kind: "invalid" };
      }

      intervals.push([BigInt(first), BigInt(last) + 1n]);
    }

    set.set(uuid.toLowerCase(), merged(intervals));
  }

  return { kind: "set", set };
};

const sorted = (set: GtidSet) => [...set].toSorted(([left], [right]) => (left < right ? -1 : 1));

export const formatGtidSet = (set: GtidSet) =>
  sorted(set)
    .map(([uuid, intervals]) =>
      [
        uuid,
        ...intervals.map(([start, end]) =>
          end - start === 1n ? `${start}` : `${start}-${end - 1n}`,
        ),
      ].join(":"),
    )
    .join(",");

export const countGtids = (set: GtidSet) =>
  [...set.values()].flat().reduce((count, [start, end]) => count + end - start, 0n);

export const addGtid = (set: GtidSet, uuid: string, gno: bigint): GtidSet =>
  new Map(set).set(uuid, merged([...(set.get(uuid) ?? []), [gno, gno + 1n]]));

export const firstMissingGtid = (wanted: GtidSet, had: GtidSet) => {
  for (const [uuid, intervals] of wanted) {
    for (const [start, end] of intervals) {
      const cover = had.get(uuid)?.find(([from, to]) => from <= start && start < to);
      const gno = cover === undefined ? start : cover[1];

      if (gno < end) {
        return `${uuid}:${gno}`;
      }
    }
  }

  return undefined;
};
