import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, inject } from "vite-plus/test";

import { readbackPool, select } from "../readback.test-utils.ts";
import { addGtid, countGtids, firstMissingGtid, formatGtidSet, parseGtidSet } from "./gtid.ts";

let admin: Pool;

beforeAll(() => {
  admin = readbackPool(inject("mysqlUrl"));
});

afterAll(async () => {
  await admin.end();
});

const UUIDS = [
  "00000000-0000-0000-0000-000000000001",
  "3e11fa47-71ca-11e1-9e33-c80aa9429562",
  "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
] as const;

const Uuid = Schema.Literals([...UUIDS]);

const Gno = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 }));

const Entry = Schema.Struct({
  uuid: Uuid,
  upper: Schema.Boolean,
  start: Gno,
  length: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
});

const Entries = Schema.Array(Entry).check(Schema.isMaxLength(6));

const textOf = (entries: typeof Entries.Type) =>
  entries
    .map(({ uuid, upper, start, length }) => {
      const interval = length === 0 ? `${start}` : `${start}-${start + length}`;

      return `${upper ? uuid.toUpperCase() : uuid}:${interval}`;
    })
    .join(",\n");

const membersOf = (entries: typeof Entries.Type) =>
  new Set(
    entries.flatMap(({ uuid, start, length }) =>
      Array.from({ length: length + 1 }, (_, index) => `${uuid}:${start + index}`),
    ),
  );

const setOf = (text: string) => {
  const parsed = parseGtidSet(text);

  if (parsed.kind !== "set") {
    throw new Error(`Expected a GTID set, got ${parsed.kind}: ${text}`);
  }

  return parsed.set;
};

const onServer = async (sql: string, values: ReadonlyArray<string>) =>
  String((await select(admin, `SELECT ${sql} AS v`, values))[0]?.["v"]).replaceAll("\n", "");

describe("GTID sets", () => {
  it.effect.prop(
    "are written, joined and compared the way MySQL does",
    [Entries, Entries, Uuid, Gno],
    ([left, right, uuid, gno]) =>
      Effect.promise(async () => {
        const [a, b] = [textOf(left), textOf(right)];
        const [setA, setB] = [setOf(a), setOf(b)];
        const members = membersOf(left);
        const missing = [...members].filter((member) => !membersOf(right).has(member));
        const subset = await onServer("GTID_SUBSET(?, ?)", [a, b]);
        const first = firstMissingGtid(setA, setB);

        expect(formatGtidSet(setA)).toBe(await onServer("GTID_SUBTRACT(?, '')", [a]));
        expect(formatGtidSet(addGtid(setA, uuid, BigInt(gno)))).toBe(
          await onServer("GTID_SUBTRACT(?, '')", [`${a},${uuid}:${gno}`]),
        );
        expect(countGtids(setA)).toBe(BigInt(members.size));
        expect(first === undefined).toBe(subset === "1");
        expect(first === undefined ? missing : missing.includes(first)).toStrictEqual(
          first === undefined ? [] : true,
        );
      }),
    { arbitrary: { runs: 60 } },
  );

  it.each([
    ["not-a-uuid:1", "invalid"],
    [UUIDS[0], "invalid"],
    [`${UUIDS[0]}x:1`, "invalid"],
    [`x${UUIDS[0]}:1`, "invalid"],
    [`${UUIDS[0]}:0`, "invalid"],
    [`${UUIDS[0]}:5-3`, "invalid"],
    [`${UUIDS[0]}:1-`, "invalid"],
    [`${UUIDS[0]}:1x`, "invalid"],
    [`${UUIDS[0]}:1.5`, "invalid"],
    [`${UUIDS[0]}:mytag:1-3`, "tagged"],
    [`${UUIDS[0]}:1-3:_t:4`, "tagged"],
  ])("does not read %s as a set", (text, kind) => {
    expect(parseGtidSet(text)).toStrictEqual({ kind });
  });
});
