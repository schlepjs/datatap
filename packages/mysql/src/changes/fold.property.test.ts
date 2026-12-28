import { zstdCompressSync } from "node:zlib";

import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { binlogFold } from "./fold.ts";
import type { FoldOptions } from "./fold.ts";
import { formatGtidSet, parseGtidSet } from "./gtid.ts";

const UUID = "3e11fa47-71ca-11e1-9e33-c80aa9429562";

const uint = (value: number, bytes: number) => {
  const out = Buffer.alloc(bytes);

  out.writeUIntLE(value, 0, bytes);

  return out;
};

const long = (value: bigint) => {
  const out = Buffer.alloc(8);

  out.writeBigInt64LE(value);

  return out;
};

const counted = (value: string | Buffer) => {
  const bytes = Buffer.from(value);

  return Buffer.concat([uint(bytes.length, 1), bytes]);
};

const wide = (marker: number, bytes: number, value: number) =>
  Buffer.concat([uint(marker, 1), uint(value, bytes)]);

const event = (type: number, body: Buffer, flags = 0) => {
  const header = Buffer.alloc(19);

  header.writeUInt8(type, 4);
  header.writeUInt32LE(header.length + body.length, 9);
  header.writeUInt16LE(flags, 17);

  return Buffer.concat([header, body]);
};

const HIGHEST_BIT = 1n << 55n;

const micros = (time: bigint) => long(time).subarray(0, 7);

const timeOf = (gno: number) => 1_798_395_309_000_000n + BigInt(gno);

const stamps = (immediate: bigint, original = immediate) =>
  Buffer.concat([
    uint(2, 1),
    Buffer.alloc(16),
    ...(original === immediate
      ? [micros(immediate)]
      : [micros(immediate | HIGHEST_BIT), micros(original)]),
  ]);

const gtid = (gno: number, type = 33, committed = stamps(timeOf(gno))) =>
  event(
    type,
    Buffer.concat([
      uint(0, 1),
      Buffer.from(UUID.replaceAll("-", ""), "hex"),
      long(BigInt(gno)),
      committed,
    ]),
  );

const UTF8MB4 = Buffer.concat([
  uint(0, 1),
  Buffer.alloc(4, 9),
  uint(1, 1),
  Buffer.alloc(8),
  uint(6, 1),
  counted("std"),
  uint(3, 1),
  Buffer.alloc(4, 9),
  uint(4, 1),
  uint(255, 2),
  Buffer.alloc(4),
]);

const query = (statement: string | Buffer, status = UTF8MB4) =>
  event(
    2,
    Buffer.concat([
      Buffer.alloc(8),
      uint(4, 1),
      Buffer.alloc(2),
      uint(status.length, 2),
      status,
      Buffer.from("shop\0"),
      Buffer.from(statement),
    ]),
  );

const xid = event(16, Buffer.alloc(8));

const xaPrepare = (onePhase: boolean) => event(38, uint(onePhase ? 1 : 0, 1));

const tableMap = (
  id: number,
  table: string,
  names: ReadonlyArray<string> | null = ["id", "note"],
  types: ReadonlyArray<number> = [8, 15],
  noteBytes = 40,
  skipped = Buffer.alloc(0),
) =>
  event(
    19,
    Buffer.concat([
      uint(id, 6),
      uint(0, 2),
      counted("shop"),
      uint(0, 1),
      counted(table),
      uint(0, 1),
      uint(types.length, 1),
      Buffer.from(types),
      uint(2, 1),
      uint(noteBytes, 2),
      uint(0, 1),
      skipped,
      ...(names === null ? [] : [uint(4, 1), counted(Buffer.concat(names.map(counted)))]),
    ]),
  );

interface Image {
  readonly id?: number | null;
  readonly note?: string | null;
}

const bits = (flags: ReadonlyArray<boolean>) =>
  uint(
    flags.reduce((total, flag, index) => total + (flag ? 1 << index : 0), 0),
    1,
  );

const image = ({ id, note }: Image) => {
  const shown = [id, note].filter((value) => value !== undefined);

  return Buffer.concat([
    bits(shown.map((value) => value === null)),
    ...(typeof id === "number" ? [long(BigInt(id))] : []),
    ...(typeof note === "string" ? [counted(note)] : []),
  ]);
};

const presence = ({ id, note }: Image) => bits([id !== undefined, note !== undefined]);

const rows = (type: 30 | 31 | 32 | 39, id: number, images: ReadonlyArray<Image>) => {
  const [first = {}, second = first] = images;
  const updates = type === 31 || type === 39;

  return event(
    type,
    Buffer.concat([
      uint(id, 6),
      uint(0, 2),
      uint(2, 2),
      uint(2, 1),
      presence(first),
      ...(updates ? [presence(second)] : []),
      ...images.flatMap((one, index) =>
        type === 39 && index % 2 === 1 ? [uint(0, 1), image(one)] : [image(one)],
      ),
    ]),
  );
};

const payload = (events: ReadonlyArray<Buffer>, compression = 0, sizeError = 0) => {
  const inner = Buffer.concat([...events]);
  const data = compression === 0 ? zstdCompressSync(inner) : inner;
  const field = (type: number, value: number) =>
    Buffer.concat([uint(type, 1), uint(4, 1), uint(0xfd, 1), uint(value, 3)]);

  return event(
    40,
    Buffer.concat([
      field(2, compression),
      field(3, inner.length + sizeError),
      field(1, data.length),
      uint(0, 1),
      data,
    ]),
  );
};

const setOf = (count: number) => {
  const parsed = parseGtidSet(count === 0 ? "" : `${UUID}:1-${count}`);

  if (parsed.kind !== "set") {
    throw new Error("Expected a GTID set.");
  }

  return parsed.set;
};

const fold = (events: ReadonlyArray<Buffer>, options: Partial<FoldOptions> = {}) => {
  const folding = binlogFold({
    database: "shop",
    table: "orders",
    ignoresCase: false,
    keys: [{ name: "id", kind: "int", unsigned: false }],
    from: setOf(0),
    until: setOf(1),
    anchors: [],
    maxChanges: 10_000,
    ...options,
  });
  const stopped: Array<boolean> = [];

  for (const bytes of events) {
    const stop = folding.push(bytes);

    stopped.push(stop);

    if (stop) {
      break;
    }
  }

  const result = folding.result();

  return result.kind === "fault"
    ? { stopped, fault: result.message, hint: result.hint }
    : {
        stopped,
        ids: result.keys.map(([part]) => Number(part?.value)).toSorted((a, b) => a - b),
        reached: formatGtidSet(result.reached),
        anchor: result.anchor && [Number(result.anchor.gno), result.anchor.time],
      };
};

const anchorAt = (gno: number) => ({ uuid: UUID, gno: BigInt(gno) });

const timedAnchor = (gno: number, time = timeOf(gno)) => ({ ...anchorAt(gno), time });

const Id = Schema.Int.check(Schema.isBetween({ minimum: -3, maximum: 3 }));

const Change = Schema.Struct({
  kind: Schema.Literals(["write", "update", "partial", "minimal", "delete"]),
  id: Id,
  moved: Id,
  note: Schema.NullOr(Schema.Literals(["", "a", "é"])),
  ours: Schema.Boolean,
});

const Transaction = Schema.Struct({
  changes: Schema.Array(Change).check(Schema.isMaxLength(3)),
  commit: Schema.Literals(["xid", "COMMIT", "ROLLBACK"]),
  compressed: Schema.Literals(["no", "zstd", "plain"]),
});

const Log = Schema.Struct({
  transactions: Schema.Array(Transaction).check(Schema.isMaxLength(5)),
  had: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  maxChanges: Schema.Literals([1, 3, 100]),
  anchorAfter: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
});

const rowsOf = ({ kind, id, moved, note, ours }: typeof Change.Type) => {
  const table = ours ? 1 : 2;

  switch (kind) {
    case "write":
      return rows(30, table, [{ id, note }]);
    case "delete":
      return rows(32, table, [{ id, note }]);
    case "update":
      return rows(31, table, [
        { id, note },
        { id: moved, note },
      ]);
    case "partial":
      return rows(39, table, [
        { id, note },
        { id: moved, note },
      ]);
    case "minimal":
      return rows(31, table, [{ id }, { note }]);
  }
};

const idsOf = ({ kind, id, moved, ours }: typeof Change.Type) => {
  if (!ours) {
    return [];
  }

  return kind === "update" || kind === "partial" ? [id, moved] : [id];
};

const transactionOf = ({ changes, commit, compressed }: typeof Transaction.Type, index: number) => {
  const body = [
    query("BEGIN"),
    tableMap(1, "orders"),
    tableMap(2, "busy"),
    ...changes.map(rowsOf),
    commit === "xid" ? xid : query(commit),
  ];

  return [
    gtid(index + 1),
    ...(compressed === "no" ? body : [payload(body, compressed === "zstd" ? 0 : 255)]),
  ];
};

describe("the binlog fold", () => {
  it.prop(
    "collects the changed keys of the transactions it lacks, up to maxChanges and past its anchor",
    [Log],
    ([{ transactions, had, maxChanges, anchorAfter }]) => {
      const from = Math.min(had, transactions.length);
      const logged = transactions.slice(from).map((one, index) => transactionOf(one, from + index));
      const anchored = from > 0 && logged.length >= anchorAfter;
      const ids = new Set<number>();
      let changed = 0;
      let reached = from;

      for (const { changes } of transactions.slice(from)) {
        reached += 1;

        for (const change of changes) {
          changed += change.ours ? 1 : 0;

          for (const id of idsOf(change)) {
            ids.add(id);
          }
        }

        if (changed >= maxChanges && !(anchored && reached - from < anchorAfter)) {
          break;
        }
      }

      if (anchored) {
        logged.splice(anchorAfter, 0, [gtid(from), query("BEGIN"), tableMap(1, "orders")]);
      }

      const result = fold(logged.flat(), {
        from: setOf(from),
        until: setOf(transactions.length),
        anchors: anchored ? [timedAnchor(from)] : [],
        maxChanges,
      });
      const newest = anchored && reached - from <= anchorAfter ? from : reached;

      expect([result.fault, result.ids, result.reached, result.anchor]).toStrictEqual([
        undefined,
        [...ids].toSorted((a, b) => a - b),
        formatGtidSet(setOf(reached)),
        reached > from || anchored ? [newest, timeOf(newest)] : undefined,
      ]);
    },
  );

  const changed = rows(30, 1, [{ id: 1, note: "a" }]);
  const opened = [gtid(1), query("BEGIN"), tableMap(1, "orders")];
  const branch = (gno: number, table: string, xaName = "a") => [
    gtid(gno),
    query(`XA START ${xaName}`),
    tableMap(1, table),
    changed,
    query(`XA END ${xaName}`),
    xaPrepare(false),
  ];

  it.each([
    ["a change outside a transaction", [changed], "outside a transaction"],
    ["a table map outside a transaction", [tableMap(1, "orders")], "outside a transaction"],
    ["a commit outside a transaction", [xid], "outside a transaction"],
    ["a transaction without an end", [...opened, gtid(2)], "without a commit"],
    ["rows of an unnamed table", [...opened, rows(30, 9, [{ id: 1 }])], "did not name"],
    ["unknown events", [gtid(1), event(99, Buffer.alloc(1))], "unknown type 99"],
    ["an incident", [gtid(1), event(26, Buffer.alloc(1))], "incident"],
    ["an old row event", [gtid(1), event(24, Buffer.alloc(1))], "before MySQL 5.6"],
    ["a transaction without a GTID", [event(34, Buffer.alloc(1))], "without a GTID"],
    ["an event cut short", [xid.subarray(0, 20)], "another size"],
    ["an event shorter than a header", [xid.subarray(0, 12)], "another size"],
    ["a query cut short", [gtid(1), event(2, Buffer.alloc(9))], "shorter than its fields"],
    ["an unknown checksum", [event(15, Buffer.from([2, 0, 0, 0, 0]))], "unknown checksum 2"],
    ["a NULL key", [...opened, rows(30, 1, [{ id: null, note: "a" }])], "NULL in the key"],
    ["a row without the key", [...opened, rows(30, 1, [{ note: "a" }])], "whole primary key"],
    [
      "an event without column names",
      [gtid(1), query("BEGIN"), tableMap(1, "orders", null), changed],
      'without a column "id"',
    ],
    [
      "an event whose columns have other names",
      [gtid(1), query("BEGIN"), tableMap(1, "orders", ["uid", "note"]), changed],
      'without a column "id"',
    ],
    [
      "a key column of another type",
      [gtid(1), query("BEGIN"), tableMap(1, "orders", ["note", "id"]), changed],
      "another type",
    ],
    [
      "a column of an unknown type",
      [gtid(1), query("BEGIN"), tableMap(1, "orders", ["id", "note"], [8, 243]), changed],
      "unknown type 243",
    ],
    ["an unknown compression", [gtid(1), payload([xid], 7)], "unknown compression 7"],
    ["a payload of another size", [gtid(1), payload([xid], 0, 1)], "another size than it says"],
    ["a length that marks NULL", [gtid(1), event(40, uint(251, 1))], "a length that is not one"],
    [
      "a number too wide to read",
      [gtid(1), query("BEGIN"), tableMap(1, "orders", ["id", "note"], [8, 252], 9), changed],
      "9 byte number",
    ],
    ["a TRUNCATE", [gtid(1), query("TRUNCATE orders")], "may change the table"],
    [
      "a TRUNCATE in a latin1 session",
      [gtid(1), query(Buffer.from("TRUNCATE /* \u00e9' */ orders", "latin1"))],
      "may change the table",
    ],
    ["a commit of an unseen XA", [gtid(1), query("XA COMMIT a")], "prepared before this copy"],
    ["an XA prepare that changed the table", branch(1, "orders"), "an XA transaction changed"],
    ["a transaction the log lacks", [gtid(2), query("BEGIN"), xid], `${UUID}:1,`],
  ])("fails on %s", (_label, events, message) => {
    const result = fold(events, { until: setOf(events.length > 3 ? 2 : 1) });

    expect(result.fault).toContain(message);
  });

  it.each([
    ["two", wide(0xfc, 2, 300)],
    ["three", wide(0xfd, 3, 300)],
    ["eight", Buffer.concat([uint(0xfe, 1), long(300n)])],
  ])("reads a length held in %s bytes", (_label, length) => {
    const block = Buffer.concat([uint(1, 1), length, Buffer.alloc(300)]);
    const map = tableMap(1, "orders", ["id", "note"], [8, 15], 40, block);

    expect(fold([gtid(1), query("BEGIN"), map, changed, xid]).ids).toStrictEqual([1]);
  });

  it.each(["text", "binary", "date", "datetime", "timestamp"] as const)(
    "fails when a key that is now %s was logged as an integer",
    (kind) => {
      const keys = [{ name: "id", kind, unsigned: false }];

      expect(fold([...opened, changed], { keys }).fault).toContain("another type");
    },
  );

  it("stops at the first fault", () => {
    expect(fold([gtid(1), event(99, Buffer.alloc(1)), xid]).stopped).toStrictEqual([false, true]);
  });

  it("throws what is not a fault of the log", () => {
    const broken = event(40, Buffer.from([2, 1, 0, 0, 0xff, 0xff]));

    expect(() => fold([gtid(1), broken])).toThrow(Error);
  });

  it("reads a statement in the latin1 of its session", () => {
    expect(
      fold([gtid(1), query(Buffer.from("TRUNCATE caf\u00e9", "latin1"))], { table: "café" }).fault,
    ).toContain("may change the table");
  });

  it("fails on a statement-format LOAD DATA", () => {
    const load = query("LOAD DATA INFILE 'x' INTO TABLE orders").subarray(19);
    const extended = Buffer.concat([load.subarray(0, 13), Buffer.alloc(13), load.subarray(13)]);

    expect(fold([gtid(1), event(18, extended)]).fault).toContain("may change the table");
  });

  it("passes over a transaction whose GTID has a tag", () => {
    const unread = event(99, Buffer.alloc(1));

    expect(
      fold([...opened, changed, xid, gtid(7, 42), unread, gtid(2), query("BEGIN"), xid], {
        until: setOf(2),
      }).reached,
    ).toBe(`${UUID}:1-2`);
  });

  it("passes over events that say nothing about rows", () => {
    const format = event(15, Buffer.from([0, 0, 0, 0, 0]));

    expect(
      fold([
        format,
        event(3, Buffer.alloc(0)),
        event(35, Buffer.alloc(1)),
        event(99, Buffer.alloc(1), 0x80),
        ...opened,
        changed,
        xid,
      ]),
    ).toStrictEqual({
      stopped: [false, false, false, false, false, false, false, false, false],
      ids: [1],
      reached: `${UUID}:1`,
      anchor: [1, timeOf(1)],
    });
  });

  it("drops the checksum of each event once the format says there is one", () => {
    const summed = (bytes: Buffer) =>
      event(bytes.readUInt8(4), Buffer.concat([bytes.subarray(19), Buffer.alloc(4)]));

    expect(
      fold([
        event(15, Buffer.from([1, 0, 0, 0, 0])),
        summed(gtid(1)),
        summed(query("BEGIN")),
        summed(tableMap(1, "orders")),
        summed(changed),
        summed(xid),
      ]),
    ).toStrictEqual({
      stopped: [false, false, false, false, false, false],
      ids: [1],
      reached: `${UUID}:1`,
      anchor: [1, timeOf(1)],
    });
  });

  it("completes a statement that runs outside BEGIN as a transaction of its own", () => {
    expect(fold([gtid(1), query("CREATE TABLE busy (id INT)")])).toStrictEqual({
      stopped: [false, false],
      ids: [],
      reached: `${UUID}:1`,
      anchor: [1, timeOf(1)],
    });
  });

  it("does not read the events of a transaction it has, or of one committed after it began", () => {
    const unread = event(99, Buffer.alloc(1));

    expect(
      fold([gtid(1), unread, gtid(3), unread, gtid(2, 42), unread, ...opened.slice(1), changed], {
        from: setOf(1),
        until: setOf(2),
      }),
    ).toMatchObject({ fault: expect.stringContaining(`${UUID}:2,`) });
  });

  it("keeps a prepared XA transaction of another table out of what it reached", () => {
    expect(fold(branch(1, "busy"))).toStrictEqual({
      stopped: [false, false, false, false, false, false],
      ids: [],
      reached: "",
      anchor: undefined,
    });
  });

  it.each(["XA COMMIT", "XA ROLLBACK"])("reaches a prepared transaction at its %s", (end) => {
    expect(
      fold([...branch(1, "busy"), gtid(2), query(`${end} a`)], { until: setOf(2) }).reached,
    ).toBe(`${UUID}:1-2`);
  });

  it("follows past the rollback of an unseen XA and a one-phase commit of another table", () => {
    expect(
      fold([gtid(1), query("XA ROLLBACK a"), ...branch(2, "busy").slice(0, -1), xaPrepare(true)], {
        until: setOf(2),
      }).reached,
    ).toBe(`${UUID}:1-2`);
  });

  const applied = [...opened, changed, xid];

  it("reads past all it wanted, to the first transaction committed after it began", () => {
    expect(fold([...applied, gtid(2), ...applied])).toMatchObject({
      stopped: [false, false, false, false, false, true],
      reached: `${UUID}:1`,
    });
  });

  it.each([
    ["a transaction without a GTID", event(34, Buffer.alloc(1)), "without a GTID"],
    ["an incident", event(26, Buffer.alloc(1)), "incident"],
  ])("fails on %s that follows a transaction it has", (_label, lost, message) => {
    expect(fold([gtid(1), lost], { from: setOf(1), anchors: [anchorAt(1)] }).fault).toContain(
      message,
    );
  });

  const had = [gtid(1), query("BEGIN"), tableMap(1, "orders"), changed, xid];
  const wanted = [gtid(2), query("BEGIN"), tableMap(1, "orders"), rows(30, 1, [{ id: 2 }]), xid];
  const next = [gtid(3), query("BEGIN"), tableMap(1, "orders"), rows(30, 1, [{ id: 3 }]), xid];
  const behind = { from: setOf(1), until: setOf(3), anchors: [timedAnchor(1)] };

  it("fails when the anchor's GTID holds a transaction of another time", () => {
    expect(fold(had, { ...behind, anchors: [timedAnchor(1, timeOf(1) + 1n)] })).toMatchObject({
      stopped: [true],
      fault: expect.stringContaining(`${UUID}:1 is not the one`),
      hint: expect.stringContaining("fullRefresh: true"),
    });
  });

  it("does not read the events of its anchor, and reads on when they come first", () => {
    expect(fold([...had, ...wanted, ...next], behind)).toMatchObject({
      ids: [2, 3],
      reached: `${UUID}:1-3`,
      anchor: [3, timeOf(3)],
    });
  });

  it("takes wanted transactions before the anchor, and keeps the last one logged as anchor", () => {
    expect(fold([...wanted, ...next, ...had], behind)).toMatchObject({
      ids: [2, 3],
      reached: `${UUID}:1-3`,
      anchor: [1, timeOf(1)],
    });
  });

  it("does not stop at maxChanges before it saw the anchor", () => {
    expect(fold([...wanted, ...next, ...had], { ...behind, maxChanges: 1 })).toStrictEqual({
      stopped: [...Array.from({ length: 10 }, () => false), true],
      ids: [2, 3],
      reached: `${UUID}:1-3`,
      anchor: [1, timeOf(1)],
    });
  });

  it("does not stop at a later transaction before it saw the anchor", () => {
    const later = [gtid(2), query("BEGIN"), xid];
    const other = { ...behind, until: setOf(1), anchors: [timedAnchor(1, timeOf(1) + 1n)] };

    expect(fold([...later, ...had], other).fault).toContain("is not the one");
  });

  it("fails when the anchor never arrives", () => {
    expect(fold([...wanted, ...next], behind).fault).toContain(`transaction ${UUID}:1,`);
  });

  it("stops at an anchor whose time it was asked to read", () => {
    const found = { from: setOf(1), until: setOf(1), anchors: [anchorAt(1)], maxChanges: 0 };

    expect(fold(had, found)).toStrictEqual({
      stopped: [true],
      ids: [],
      reached: `${UUID}:1`,
      anchor: [1, timeOf(1)],
    });
  });

  it("waits for every anchor it was given and takes the last one logged", () => {
    const events = [gtid(3), query("BEGIN"), xid, gtid(2), query("BEGIN"), xid, gtid(1)];
    const all = { from: setOf(3), until: setOf(3), maxChanges: 0 };

    expect(fold(events, { ...all, anchors: [anchorAt(2), anchorAt(3)] })).toMatchObject({
      stopped: [false, false, false, true],
      anchor: [2, timeOf(2)],
    });
    expect(fold(events, { ...all, anchors: [anchorAt(2), anchorAt(9)] }).fault).toContain(
      `transaction ${UUID}:9,`,
    );
  });

  it("matches the lowercase names of a log with the catalog's only when the server ignores case", () => {
    const events = [...opened, changed, xid];
    const written = { database: "Shop", table: "Orders" };

    expect(
      [true, false].map((ignoresCase) => fold(events, { ...written, ignoresCase }).ids),
    ).toStrictEqual([[1], []]);
  });

  const mode = (value: number) =>
    Buffer.concat([uint(1, 1), uint(value, 4), Buffer.alloc(4), uint(4, 1), uint(255, 2)]);
  const hidden = String.raw`ALTER TABLE orders COMMENT '\', DROP COLUMN a, COMMENT ''`;
  const comment = "ALTER TABLE busy COMMENT 'é orders'";

  it.each([
    ["whose sql_mode keeps backslashes", hidden, mode(0x10_00_00), true],
    ["whose sql_mode is empty", comment, mode(0), undefined],
    ["with every status it can read", comment, UTF8MB4, undefined],
    ["of an unnamed character set", comment, mode(0).subarray(0, 9), true],
    ["of an unnamed sql_mode", comment, mode(0).subarray(9), true],
    ["with an unknown status", comment, Buffer.concat([uint(9, 1), mode(0)]), true],
    ["without a status", comment, Buffer.alloc(0), true],
  ])("reads a statement of a session %s", (_label, statement, status, fails) => {
    const { fault } = fold([gtid(1), query(statement, status)]);

    expect(fault?.includes("may change the table")).toBe(fails);
  });

  const bare = Buffer.alloc(0);
  const untimed = Buffer.concat([uint(3, 1), Buffer.alloc(23)]);

  it.each([
    ["wanted", bare, {}],
    ["wanted", untimed, {}],
    ["anchor", untimed, { from: setOf(1), anchors: [anchorAt(1)] }],
  ])("fails when a %s transaction has no commit time", (_label, committed, options) => {
    expect(fold([gtid(1, 33, committed)], options).fault).toContain("no commit time");
  });

  it("passes over a transaction it does not need that has no commit time", () => {
    const events = [gtid(3, 33, bare), ...wanted, ...had];

    expect(fold(events, { ...behind, until: setOf(2) })).toMatchObject({ ids: [2] });
  });

  it("quotes only the start of a long statement it cannot follow", () => {
    const written = `TRUNCATE orders -- ${"x".repeat(1000)}`;

    expect(fold([gtid(1), query(written)]).fault?.length).toBeLessThan(400);
  });

  it("takes the time the transaction had where it was first committed", () => {
    const replicated = stamps(timeOf(1) + 500n, timeOf(1));

    expect(fold([gtid(1, 33, replicated), query("BEGIN"), xid]).anchor).toStrictEqual([
      1,
      timeOf(1),
    ]);
  });
});
