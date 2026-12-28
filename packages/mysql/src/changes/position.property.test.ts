import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { addGtid } from "./gtid.ts";
import type { GtidSet } from "./gtid.ts";
import { formatPosition, readPosition, tablePath, withoutGtid } from "./position.ts";

const UUIDS = [
  "00000000-0000-0000-0000-000000000001",
  "3e11fa47-71ca-11e1-9e33-c80aa9429562",
] as const;

const Gtid = Schema.Struct({
  uuid: Schema.Literals([...UUIDS]),
  gno: Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: 1n, maximum: 12n })),
});

const Gtids = Schema.Array(Gtid).check(Schema.isMaxLength(10));

const Time = Schema.BigInt.check(
  Schema.isBetweenBigInt({ minimum: 0n, maximum: 36_028_797_018_963_967n }),
);

const Name = Schema.Literals(["shop", "a b", "a;b", "a/b", "a%2Fb", "é", "😀"]);

const setOf = (gtids: typeof Gtids.Type) => {
  let set: GtidSet = new Map();

  for (const { uuid, gno } of gtids) {
    set = addGtid(set, uuid, gno);
  }

  return set;
};

const UUID = UUIDS[1];

const COUNTED = "00000000000000000003|";

const TABLE = "shop/orders";

describe("a stored position", () => {
  it.prop(
    "is read back as it was written",
    [Gtids, Gtid, Time, Name],
    ([gtids, at, time, name]) => {
      const table = tablePath(name, "orders");
      const position = { table, set: setOf([...gtids, at]), anchor: { ...at, time } };
      const text = formatPosition(position);

      expect(text).not.toContain(" ");
      expect(readPosition(text)).toStrictEqual(position);
    },
  );

  it.prop(
    "leaves one GTID, and only that one, out of the set the server is asked from",
    [Gtids, Gtid],
    ([gtids, left]) => {
      const kept = gtids.filter(({ uuid, gno }) => uuid !== left.uuid || gno !== left.gno);

      expect(withoutGtid(setOf(gtids), left)).toStrictEqual(setOf(kept));
    },
  );

  it("tells tables apart whose names hold the separator", () => {
    expect(tablePath("a/b", "c")).not.toBe(tablePath("a", "b/c"));
  });

  it("leaves a server out altogether with its last GTID", () => {
    const gtids = [{ uuid: UUIDS[0], gno: 7n }];

    expect(
      withoutGtid(setOf([...gtids, { uuid: UUID, gno: 1n }]), { uuid: UUID, gno: 1n }),
    ).toStrictEqual(setOf(gtids));
  });

  it.each([
    ["no count", `${UUID}:1-3;${UUID}:2@5;${TABLE}`],
    ["a count that is not the set's", `00000000000000000002|${UUID}:1-3;${UUID}:2@5;${TABLE}`],
    ["a set that is none", `${COUNTED}${UUID};${UUID}:2@5;${TABLE}`],
    ["no anchor", `${COUNTED}${UUID}:1-3;${TABLE}`],
    ["an anchor outside the set", `${COUNTED}${UUID}:1-3;${UUID}:4@5;${TABLE}`],
    ["an anchor of another server", `${COUNTED}${UUID}:1-3;${UUIDS[0]}:1@5;${TABLE}`],
    ["an anchor numbered zero", `${COUNTED}${UUID}:1-3;${UUID}:0@5;${TABLE}`],
    ["an anchor without a time", `${COUNTED}${UUID}:1-3;${UUID}:2;${TABLE}`],
    ["an empty anchor", `${COUNTED}${UUID}:1-3;;${TABLE}`],
    ["text before the anchor", `${COUNTED}${UUID}:1-3;x${UUID}:2@5;${TABLE}`],
    ["text after the anchor", `${COUNTED}${UUID}:1-3;${UUID}:2@5x;${TABLE}`],
    ["a fourth part", `${COUNTED}${UUID}:1-3;${UUID}:2@5;${TABLE};${TABLE}`],
    ["no table", `${COUNTED}${UUID}:1-3;${UUID}:2@5`],
    ["an empty table", `${COUNTED}${UUID}:1-3;${UUID}:2@5;`],
  ])("is not read with %s", (_label, text) => {
    expect(readPosition(text)).toBeUndefined();
  });
});
