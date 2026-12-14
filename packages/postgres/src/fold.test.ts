import { describe, expect, it } from "vite-plus/test";

import { foldChanges } from "./fold.ts";
import type { PgoutputMessage, Tuple } from "./pgoutput.ts";

const parse = (oid: number) => (oid === 20 ? Number : String);

const target = { schema: "public", name: "orders" };

const relation = (id: number, name: string): PgoutputMessage => ({
  kind: "relation",
  id,
  schema: "public",
  name,
  columns: [
    { name: "id", typeOid: 20, key: true },
    { name: "v", typeOid: 25, key: false },
  ],
});

const text = (value: string) => ({ kind: "text", text: value }) as const;

const inTransaction = (
  ...changes: ReadonlyArray<PgoutputMessage>
): ReadonlyArray<PgoutputMessage> => [
  relation(1, "orders"),
  relation(2, "other"),
  { kind: "begin" },
  ...changes,
  { kind: "commit", endLsn: 100n },
];

const update = (old: Tuple | undefined, after: Tuple): PgoutputMessage => ({
  kind: "update",
  relation: 1,
  key: undefined,
  old,
  new: after,
});

describe("folding changes that cannot be applied", () => {
  it("fails a TRUNCATE of the table and ignores a TRUNCATE of another one", () => {
    const hit = foldChanges(
      inTransaction({ kind: "truncate", relations: [2, 1] }),
      target,
      ["id"],
      parse,
    );
    const miss = foldChanges(
      inTransaction({ kind: "truncate", relations: [2] }),
      target,
      ["id"],
      parse,
    );

    expect([hit.kind, hit.kind === "fault" ? hit.hint : "", miss.kind]).toStrictEqual([
      "fault",
      expect.stringContaining("fullRefresh: true"),
      "ok",
    ]);
  });

  it("fails an update that left a column unchanged when Postgres sent no old row", () => {
    const folded = foldChanges(
      inTransaction(update(undefined, [text("1"), { kind: "unchanged" }])),
      target,
      ["id"],
      parse,
    );

    expect([folded.kind, folded.kind === "fault" ? folded.hint : ""]).toStrictEqual([
      "fault",
      expect.stringContaining("REPLICA IDENTITY FULL"),
    ]);
  });

  it("takes an unchanged column from the old row when Postgres sent it", () => {
    const folded = foldChanges(
      inTransaction(update([text("1"), text("kept")], [text("1"), { kind: "unchanged" }])),
      target,
      ["id"],
      parse,
    );

    expect(folded.kind === "ok" ? folded.records : []).toStrictEqual([
      { id: 1, v: "kept", _lsn: "100.000000000000" },
    ]);
  });

  it("fails a delete that does not carry the primary key", () => {
    const folded = foldChanges(
      inTransaction({
        kind: "delete",
        relation: 1,
        before: [{ kind: "null" }, { kind: "null" }],
      }),
      target,
      ["id"],
      parse,
    );

    expect([folded.kind, folded.kind === "fault" ? folded.message : ""]).toStrictEqual([
      "fault",
      expect.stringContaining('"id"'),
    ]);
  });

  it("fails a primary key that is not a column of the table", () => {
    const folded = foldChanges(
      inTransaction({
        kind: "delete",
        relation: 1,
        before: [text("1"), { kind: "null" }],
      }),
      target,
      ["nope"],
      parse,
    );

    expect([folded.kind, folded.kind === "fault" ? folded.message : ""]).toStrictEqual([
      "fault",
      expect.stringContaining("has no column"),
    ]);
  });

  it("fails a message that cannot be read", () => {
    const folded = foldChanges(
      [{ kind: "malformed", reason: "it is empty" }],
      target,
      ["id"],
      parse,
    );

    expect([folded.kind, folded.kind === "fault" ? folded.message : ""]).toStrictEqual([
      "fault",
      expect.stringContaining("it is empty"),
    ]);
  });

  it("fails a row that has fewer columns than the table", () => {
    const folded = foldChanges(
      inTransaction({ kind: "insert", relation: 1, new: [text("1")] }),
      target,
      ["id"],
      parse,
    );

    expect(folded.kind).toBe("fault");
  });

  it("fails a key tuple that is shorter than the key", () => {
    const folded = foldChanges(
      inTransaction({ kind: "delete", relation: 1, before: [] }),
      target,
      ["id"],
      parse,
    );

    expect(folded.kind).toBe("fault");
  });

  it("fails an update whose old row also leaves the column unchanged", () => {
    const folded = foldChanges(
      inTransaction(update([text("1"), { kind: "unchanged" }], [text("1"), { kind: "unchanged" }])),
      target,
      ["id"],
      parse,
    );

    expect(folded.kind).toBe("fault");
  });
});

describe("folding changes that need no care", () => {
  it("keeps a NULL column as null", () => {
    const folded = foldChanges(
      inTransaction({ kind: "insert", relation: 1, new: [text("1"), { kind: "null" }] }),
      target,
      ["id"],
      parse,
    );

    expect(folded.kind === "ok" ? folded.records : []).toStrictEqual([
      { id: 1, v: null, _lsn: "100.000000000000" },
    ]);
  });

  it("skips a message of a kind it does not read and a change to a table it never heard of", () => {
    const folded = foldChanges(
      inTransaction(
        { kind: "other" },
        { kind: "insert", relation: 77, new: [text("1")] },
        { kind: "insert", relation: 1, new: [text("2"), text("kept")] },
      ),
      target,
      ["id"],
      parse,
    );

    expect(folded.kind === "ok" ? folded.records : []).toStrictEqual([
      { id: 2, v: "kept", _lsn: "100.000000000000" },
    ]);
  });

  it("does not turn an error of its own parser into a failed run", () => {
    expect(() =>
      foldChanges(
        inTransaction({ kind: "insert", relation: 1, new: [text("1"), text("x")] }),
        target,
        ["id"],
        () => () => {
          throw new Error("parser bug");
        },
      ),
    ).toThrow("parser bug");
  });

  it("forgets the changes of a transaction once it is committed", () => {
    const folded = foldChanges(
      [
        relation(1, "orders"),
        { kind: "begin" },
        { kind: "insert", relation: 1, new: [text("1"), text("a")] },
        { kind: "commit", endLsn: 100n },
        { kind: "begin" },
        { kind: "commit", endLsn: 200n },
      ],
      target,
      ["id"],
      parse,
    );

    expect(folded.kind === "ok" ? folded.records.length : -1).toBe(1);
  });
});
