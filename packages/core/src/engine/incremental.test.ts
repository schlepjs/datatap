import { describe, expect, it } from "vite-plus/test";

import { resource } from "../resource.ts";
import { compare, lastRealDay, makeCursorTracker } from "./incremental.ts";
import type { StoredCursor } from "../schema/types.ts";

const record = <Fields extends object>(fields: Fields) => fields;

const resourceWith = (options: { primaryKey?: string; start?: string | number }) =>
  resource("events", {
    primaryKey: options.primaryKey ?? [],
    cursor: { field: "updated_at", start: options.start },
    load: () => [],
  });

const admitAll = <Fields extends object>(
  tracker: ReturnType<typeof makeCursorTracker>,
  records: ReadonlyArray<Fields>,
) => records.map((fields) => tracker?.admit(fields).kind);

describe("makeCursorTracker", () => {
  it("does nothing for resources without an incremental cursor", () => {
    const plain = resource("plain", { load: () => [] });

    expect(makeCursorTracker(plain, undefined)).toBeUndefined();
  });

  it("keeps every record on the first run and remembers the highest cursor", () => {
    const tracker = makeCursorTracker(resourceWith({ primaryKey: "id" }), undefined);

    expect(
      admitAll(tracker, [
        { id: 1, updated_at: "2026-01-01" },
        { id: 2, updated_at: "2026-01-03" },
        { id: 3, updated_at: "2026-01-02" },
      ]),
    ).toStrictEqual(["keep", "keep", "keep"]);
    expect(tracker?.state()).toStrictEqual({
      field: "updated_at",
      value: "2026-01-03",
      boundary: ["[2]"],
    });
  });

  it("skips older records and boundary records it already loaded", () => {
    const stored: StoredCursor = {
      field: "updated_at",
      value: "2026-01-03",
      boundary: ["[2]"],
    };
    const tracker = makeCursorTracker(resourceWith({ primaryKey: "id" }), stored);

    expect(tracker?.lastValue).toBe("2026-01-03");
    expect(
      admitAll(tracker, [
        { id: 1, updated_at: "2026-01-01" },
        { id: 2, updated_at: "2026-01-03" },
        { id: 4, updated_at: "2026-01-03" },
        { id: 5, updated_at: "2026-01-04" },
      ]),
    ).toStrictEqual(["skip", "skip", "keep", "keep"]);
    expect(tracker?.state()).toStrictEqual({
      field: "updated_at",
      value: "2026-01-04",
      boundary: ["[5]"],
    });
  });

  it("collects every key that shares the highest cursor", () => {
    const tracker = makeCursorTracker(resourceWith({ primaryKey: "id" }), undefined);

    admitAll(tracker, [
      { id: 1, updated_at: 10 },
      { id: 2, updated_at: 10 },
    ]);

    expect(tracker?.state()?.boundary).toStrictEqual(["[1]", "[2]"]);
  });

  it("keeps the stored boundary when no newer record arrives", () => {
    const stored: StoredCursor = { field: "updated_at", value: 10, boundary: ["[1]"] };
    const tracker = makeCursorTracker(resourceWith({ primaryKey: "id" }), stored);

    expect(admitAll(tracker, [{ id: 1, updated_at: 10 }])).toStrictEqual(["skip"]);
    expect(tracker?.state()).toStrictEqual(stored);
  });

  it("reaches a higher cursor without a record and forgets the keys of the old one", () => {
    const tracker = makeCursorTracker(resourceWith({ primaryKey: "id" }), undefined);

    tracker?.reach(5);
    tracker?.admit(record({ id: 1, updated_at: 10 }));
    tracker?.reach(12);
    tracker?.reach(11);
    tracker?.reach("13");

    expect(tracker?.state()).toStrictEqual({ field: "updated_at", value: 12, boundary: [] });
  });

  it("keeps the keys of the cursor it holds when it reaches the same one", () => {
    const tracker = makeCursorTracker(resourceWith({ primaryKey: "id" }), undefined);

    tracker?.admit(record({ id: 1, updated_at: 10 }));
    tracker?.reach(10);

    expect(tracker?.state()?.boundary).toStrictEqual(["[1]"]);
  });

  it("uses a content fingerprint when there is no primary key", () => {
    const tracker = makeCursorTracker(resourceWith({}), undefined);

    admitAll(tracker, [{ updated_at: 1, value: "a" }]);

    expect(tracker?.state()?.boundary[0]).toMatch(/^[\da-f]{16}$/);
  });

  it("starts from the initial value on the first run", () => {
    const tracker = makeCursorTracker(resourceWith({ start: 5 }), undefined);

    expect(tracker?.lastValue).toBe(5);
    expect(admitAll(tracker, [{ updated_at: 4 }, { updated_at: 5 }])).toStrictEqual([
      "skip",
      "keep",
    ]);
  });

  it("ignores stored state for a different cursor field", () => {
    const stored: StoredCursor = { field: "created_at", value: 99, boundary: [] };
    const tracker = makeCursorTracker(resourceWith({}), stored);

    expect(tracker?.lastValue).toBeUndefined();
  });

  it("reads nested cursor paths and converts dates", () => {
    const nested = resource("nested", {
      cursor: { field: "meta.updated" },
      load: () => [],
    });
    const tracker = makeCursorTracker(nested, undefined);

    tracker?.admit(record({ meta: { updated: new Date("2026-02-01T00:00:00.000Z") } }));

    expect(tracker?.state()?.value).toBe("2026-02-01T00:00:00.000Z");
    expect(tracker?.admit(record({ meta: null })).kind).toBe("invalid");
    expect([compare(1, 2), compare(2, 2), compare(3, 2), compare(1, "2")]).toStrictEqual([
      -1,
      0,
      1,
      undefined,
    ]);
  });

  it("rejects records without a usable cursor", () => {
    const tracker = makeCursorTracker(resourceWith({}), undefined);

    expect(tracker?.admit(record({ updated_at: null }))).toStrictEqual({
      kind: "invalid",
      message:
        'A record has no usable value in cursor field "updated_at". It must be a string, a finite number or a valid Date.',
    });
  });

  it("rejects cursors that mix strings and numbers", () => {
    const tracker = makeCursorTracker(resourceWith({}), undefined);

    tracker?.admit(record({ updated_at: 1 }));

    expect(tracker?.admit(record({ updated_at: "2" }))).toStrictEqual({
      kind: "invalid",
      message: 'Cursor field "updated_at" mixes string and number values.',
    });
  });

  it("rejects cursors that do not match the stored cursor type", () => {
    const stored: StoredCursor = { field: "updated_at", value: 1, boundary: [] };
    const tracker = makeCursorTracker(resourceWith({}), stored);

    expect(tracker?.admit(record({ updated_at: "x" })).kind).toBe("invalid");
  });

  it("orders integer strings beyond the safe range and decimal strings exactly", () => {
    const tracker = makeCursorTracker(
      resourceWith({ primaryKey: "id", start: "9007199254740993" }),
      undefined,
    );

    expect(
      admitAll(tracker, [
        { id: 1, updated_at: "9007199254740992" },
        { id: 2, updated_at: "9007199254740994" },
      ]),
    ).toStrictEqual(["skip", "keep"]);

    const decimals = makeCursorTracker(
      resourceWith({ primaryKey: "id", start: "-1.5" }),
      undefined,
    );

    expect(
      admitAll(decimals, [
        { id: 1, updated_at: "-1.25" },
        { id: 2, updated_at: "-1.75" },
        { id: 3, updated_at: "2" },
      ]),
    ).toStrictEqual(["keep", "skip", "keep"]);
  });

  it.each([
    [
      "a day past the end of a month below the next day",
      ["2024-02-31", "2024-03-01"],
      "2024-03-01",
    ],
    [
      "a day past the end of a month above the last instant of the month",
      ["1960-02-30", "1960-02-29T23:59:59.999999Z"],
      "1960-02-30",
    ],
    [
      "times on one day past the end of a month",
      ["2024-02-30 09:00:00", "2024-02-30 10:00:00"],
      "2024-02-30 10:00:00",
    ],
    ["month 13 below a timestamp", ["2024-13-01", "2024-01-01"], "2024-01-01"],
    ["day 32 below a timestamp", ["2024-01-32", "2024-01-01"], "2024-01-01"],
    [
      "hour 24 on an impossible day below a timestamp",
      ["2024-02-31T24:00", "2024-01-01"],
      "2024-01-01",
    ],
    ["text", ["apple", "banana", "apricot"], "banana"],
    ["text below a decimal", ["5", "abc"], "5"],
    ["text below a timestamp", ["zzz", "2026-01-01T00:00:00Z"], "2026-01-01T00:00:00Z"],
    ["a decimal below a timestamp", ["99999", "2026-01-01T00:00:00Z"], "2026-01-01T00:00:00Z"],
    ["a timestamp above a decimal", ["2026-01-01T00:00:00Z", "99999"], "2026-01-01T00:00:00Z"],
    ["a decimal above text", ["abc", "5"], "5"],
  ])("stores the highest cursor among %s", (_kinds, values, highest) => {
    const tracker = makeCursorTracker(resourceWith({ primaryKey: "id" }), undefined);

    admitAll(
      tracker,
      values.map((updated_at, id) => ({ id, updated_at })),
    );

    expect(tracker?.state()?.value).toBe(highest);
  });

  it.each([5, "9", "abc", "0000-00-00", "2024-02-29T23:00:00-05:00"])(
    "gives a source the cursor %s unchanged",
    (cursor) => {
      expect(lastRealDay(cursor)).toBe(cursor);
    },
  );

  it.each([
    ["infinite", Number.POSITIVE_INFINITY],
    ["not a number", Number.NaN],
    ["an invalid date", new Date(Number.NaN)],
    ["a boolean", true],
  ])("rejects a cursor that is %s", (_what, updated_at) => {
    const tracker = makeCursorTracker(resourceWith({}), undefined);

    expect(tracker?.admit(record({ updated_at })).kind).toBe("invalid");
  });

  it("rejects a numeric record against a text start", () => {
    const tracker = makeCursorTracker(resourceWith({ start: "2026-01-01" }), undefined);

    expect(tracker?.admit(record({ updated_at: 5 })).kind).toBe("invalid");
  });
});
