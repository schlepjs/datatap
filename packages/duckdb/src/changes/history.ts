import { MAX_NESTING_DEPTH } from "@datatap/core/internal";
import { Schema } from "effect";

import type { Snapshot } from "./position.ts";

export const Lifetime = Schema.Struct({ born: Schema.BigInt, ended: Schema.NullOr(Schema.BigInt) });

export const ColumnVersion = Schema.Struct({
  ...Lifetime.fields,
  column: Schema.BigInt,
  name: Schema.String,
  type: Schema.String,
  parent: Schema.NullOr(Schema.BigInt),
  initialDefault: Schema.NullOr(Schema.String),
});

export const liveAt = ({ born, ended }: typeof Lifetime.Type, snapshot: bigint) =>
  born <= snapshot && (ended === null || ended > snapshot);

export const reachableSnapshot = (
  from: Snapshot,
  later: ReadonlyArray<Snapshot>,
  counts: ReadonlyArray<{ readonly id: bigint; readonly count: bigint }>,
  maxChanges: number,
): Snapshot => {
  let reached = from;
  let taken = 0n;

  for (const snapshot of later) {
    const total = counts.reduce(
      (sum, { id, count }) => (id <= snapshot.id ? sum + count : sum),
      0n,
    );

    if (taken > 0n && total > maxChanges) {
      break;
    }

    reached = snapshot;
    taken = total;
  }

  return reached;
};

const storedAsJson = (
  copied: ReadonlyMap<bigint, typeof ColumnVersion.Type>,
  { parent }: typeof ColumnVersion.Type,
  depth = 0,
): boolean => {
  const above = parent === null ? undefined : copied.get(parent);

  return above === undefined
    ? depth > MAX_NESTING_DEPTH
    : above.type === "list" || above.type === "map" || storedAsJson(copied, above, depth + 1);
};

export const incompatibleColumn = (
  versions: ReadonlyArray<typeof ColumnVersion.Type>,
  from: bigint,
  to: bigint,
): string | undefined => {
  const copied = new Map(
    versions.flatMap((version) =>
      liveAt(version, from) ? [[version.column, version] as const] : [],
    ),
  );
  const dropped = [...copied.values()].find(
    (column) =>
      !versions.some((version) => version.column === column.column && liveAt(version, to)),
  );
  const changed = versions.find((version) => {
    if (version.ended !== null && version.ended <= from) {
      return false;
    }

    const before = copied.get(version.column);

    if (before !== undefined) {
      return version.name !== before.name || version.type !== before.type;
    }

    return (
      version.initialDefault !== null ||
      storedAsJson(copied, version) ||
      versions.some(
        (other) =>
          other.column !== version.column &&
          other.name === version.name &&
          other.parent === version.parent,
      )
    );
  });

  const broken = dropped ?? changed;

  return broken && (copied.get(broken.column)?.name ?? broken.name);
};
