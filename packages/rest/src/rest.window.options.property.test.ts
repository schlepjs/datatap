import { describe, expect, it } from "vite-plus/test";
import { http, HttpResponse } from "msw/http";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import { positionValueOf } from "./position.test-utils.ts";
import { rest } from "./rest.ts";
import type { RestResource } from "./types.ts";
import type { WindowOptions } from "./window.ts";

listenDuringTests();

const API = "https://api.example.com";
const DAY_MS = 86_400_000;

const VALID: WindowOptions = {
  from: "created_gte",
  to: "created_lt",
  start: "2024-01-01T00:00:00Z",
  size: { days: 1 },
};

const MISTAKES: ReadonlyArray<readonly [string, WindowOptions]> = [
  ["same-params", { ...VALID, to: VALID.from }],
  ["empty-from", { ...VALID, from: "" }],
  ["empty-to", { ...VALID, to: "" }],
  ["unparseable-start", { ...VALID, start: "last tuesday" }],
  ["impossible-calendar-start", { ...VALID, start: "2026-02-30T00:00:00Z" }],
  ["zoneless-start", { ...VALID, start: "2026-12-04T00:00:00" }],
  ["garbage-numeric-start", { ...VALID, start: "foo 2025" }],
  ["invalid-date-start", { ...VALID, start: new Date(Number.NaN) }],
  ["zero-size", { ...VALID, size: { days: 0, hours: 0 } }],
  ["overflow-size", { ...VALID, size: { days: 200_000_000 } }],
  ["fractional-days", { ...VALID, size: { days: 1.5 } }],
  ["negative-hours", { ...VALID, size: { days: 1, hours: -1 } }],
];

describe("rest().resource() with a window", () => {
  it.each(MISTAKES)("throws a TypeError naming the resource for %s", (_name, window) => {
    expect(() => rest({ baseUrl: API }).resource("charges", { window })).toThrow(TypeError);
    expect(() => rest({ baseUrl: API }).resource("charges", { window })).toThrow(
      /Resource "charges"/,
    );
  });

  it("accepts ISO strings with offsets and leap days for window.start and rejects non-leap Feb 29", () => {
    const api = rest({ baseUrl: API });

    expect(() =>
      api.resource("charges", { window: { ...VALID, start: "2024-01-01T02:00:00+02:00" } }),
    ).not.toThrow();
    expect(() =>
      api.resource("charges", { window: { ...VALID, start: "2024-02-29T00:00:00Z" } }),
    ).not.toThrow();
    expect(() =>
      api.resource("charges", { window: { ...VALID, start: "2026-02-29T00:00:00Z" } }),
    ).toThrow(TypeError);
  });

  it("throws a TypeError for a window on a dependent resource", () => {
    const api = rest({ baseUrl: API });
    const parents = api.resource("parents");

    expect(() =>
      api.resource(
        "items",
        Object.fromEntries([
          ["path", "parents/{id}/items"],
          ["parent", parents],
          ["window", VALID],
        ]),
      ),
    ).toThrow(/window and a parent/);
  });
});

const collectWith = async (resource: RestResource, resumeFrom: string) => {
  const positions: Array<string> = [];
  const pages: Array<unknown> = [];

  try {
    for await (const item of resource.load({
      lastValue: undefined,
      resumeFrom,
      signal: new AbortController().signal,
      setEstimatedTotal: () => undefined,
    })) {
      const value = positionValueOf(item);

      if (value === undefined) {
        pages.push(item);
      } else {
        positions.push(value);
      }
    }

    return { error: undefined, pages, positions };
  } catch (error) {
    return { error, pages, positions };
  }
};

type StoredWindowEntry =
  | "done"
  | {
      readonly method: string;
      readonly url: string;
      readonly body?: Readonly<Record<string, never>>;
    };

interface WindowPosition {
  readonly windows: Readonly<Record<string, StoredWindowEntry>>;
  readonly resource?: string;
  readonly resourceMethod?: "GET" | "POST";
  readonly start?: string;
  readonly stepMs?: number;
  readonly version?: number;
  readonly end?: string;
  readonly doneBefore?: string;
}

const windowPosition = ({
  windows,
  resource = "charges",
  resourceMethod = "GET",
  start = "2024-01-01T00:00:00.000Z",
  stepMs = DAY_MS,
  version = 1,
  end = "2024-01-03T00:00:00.000Z",
  doneBefore = start,
}: WindowPosition) =>
  JSON.stringify({ version, resource, resourceMethod, start, stepMs, end, doneBefore, windows });

const DONE_FIRST = {
  "2024-01-01T00:00:00.000Z": "done",
} satisfies Readonly<Record<string, StoredWindowEntry>>;

interface UnusableCase {
  readonly name: string;
  readonly stored: string;
  readonly reason: string;
  readonly method?: "GET" | "POST";
  readonly window?: WindowOptions;
}

const UNUSABLE_POSITIONS: ReadonlyArray<UnusableCase> = [
  {
    name: "single-stream",
    stored: JSON.stringify({
      version: 1,
      resource: "charges",
      resourceMethod: "GET",
      method: "GET",
      url: `${API}/charges?created_gte=1`,
    }),
    reason: "not a window position",
  },
  { name: "text", stored: "not json", reason: "not a window position" },
  {
    name: "future-version",
    stored: windowPosition({ windows: DONE_FIRST, version: 2 }),
    reason: "not a window position",
  },
  {
    name: "other-resource",
    stored: windowPosition({ windows: DONE_FIRST, resource: "other" }),
    reason: 'written by resource "other"',
  },
  {
    name: "other-resource-method",
    stored: windowPosition({ windows: DONE_FIRST, resourceMethod: "POST" }),
    reason: "written for POST requests but the resource sends GET",
  },
  {
    name: "changed-start",
    stored: windowPosition({ windows: DONE_FIRST, start: "2023-12-31T00:00:00.000Z" }),
    reason: "window option changed",
  },
  {
    name: "changed-size",
    stored: windowPosition({ windows: DONE_FIRST, stepMs: 2 * DAY_MS }),
    reason: "window option changed",
  },
  {
    name: "unparseable-end",
    stored: windowPosition({ windows: DONE_FIRST, end: "yesterday" }),
    reason: "valid end time",
  },
  {
    name: "non-canonical-end",
    stored: windowPosition({ windows: DONE_FIRST, end: "foo 2025" }),
    reason: "valid end time",
  },
  {
    name: "end-before-start",
    stored: windowPosition({ windows: DONE_FIRST, end: "2024-01-01T00:00:00.000Z" }),
    reason: "valid end time",
  },
  {
    name: "non-canonical-done-before",
    stored: windowPosition({ windows: {}, doneBefore: "foo 2025" }),
    reason: "valid window watermark",
  },
  {
    name: "done-before-before-start",
    stored: windowPosition({ windows: {}, doneBefore: "2023-12-31T00:00:00.000Z" }),
    reason: "valid window watermark",
  },
  {
    name: "done-before-at-end",
    stored: windowPosition({ windows: {}, doneBefore: "2024-01-03T00:00:00.000Z" }),
    reason: "valid window watermark",
  },
  {
    name: "unaligned-done-before",
    stored: windowPosition({ windows: {}, doneBefore: "2024-01-01T12:00:00.000Z" }),
    reason: "valid window watermark",
  },
  { name: "empty-windows", stored: windowPosition({ windows: {} }), reason: "no started windows" },
  {
    name: "unknown-window",
    stored: windowPosition({ windows: { "2024-01-01T12:00:00.000Z": "done" } }),
    reason: "window option changed",
  },
  {
    name: "non-iso-window-key",
    stored: windowPosition({ windows: { "not-a-date": "done" } }),
    reason: "window option changed",
  },
  {
    name: "before-start-window-key",
    stored: windowPosition({ windows: { "2023-12-31T00:00:00.000Z": "done" } }),
    reason: "window option changed",
  },
  {
    name: "before-done-before-window-key",
    stored: windowPosition({
      doneBefore: "2024-01-02T00:00:00.000Z",
      windows: { "2024-01-01T00:00:00.000Z": "done" },
    }),
    reason: "window option changed",
  },
  {
    name: "at-end-window-key",
    stored: windowPosition({ windows: { "2024-01-03T00:00:00.000Z": "done" } }),
    reason: "window option changed",
  },
  {
    name: "after-end-window-key",
    stored: windowPosition({ windows: { "2024-01-04T00:00:00.000Z": "done" } }),
    reason: "window option changed",
  },
  {
    name: "other-method",
    stored: windowPosition({
      windows: {
        "2024-01-01T00:00:00.000Z": {
          method: "POST",
          url: `${API}/charges?created_gte=1`,
          body: {},
        },
      },
    }),
    reason: "it is a POST request but the resource sends GET",
  },
  {
    name: "credentials-url",
    stored: windowPosition({
      windows: {
        "2024-01-01T00:00:00.000Z": {
          method: "GET",
          url: "https://user:pw@api.example.com/charges",
        },
      },
    }),
    reason: "its URL",
  },
  {
    name: "cross-origin-post",
    stored: windowPosition({
      resourceMethod: "POST",
      windows: {
        "2024-01-01T00:00:00.000Z": {
          method: "POST",
          url: "https://other.example.com/charges",
          body: {},
        },
      },
    }),
    reason: "another origin",
    method: "POST",
  },
  {
    name: "get-on-post",
    stored: windowPosition({
      resourceMethod: "GET",
      windows: {
        "2024-01-01T00:00:00.000Z": { method: "GET", url: `${API}/charges?page=2` },
      },
    }),
    reason: "written for GET requests",
    method: "POST",
  },
  {
    name: "far-future-bad-key",
    stored: windowPosition({
      stepMs: 3_600_000,
      end: "9999-12-31T00:00:00.000Z",
      windows: { "2024-01-01T00:30:00.000Z": "done" },
    }),
    reason: "window option changed",
    window: { ...VALID, size: { hours: 1 } },
  },
];

describe("a windowed rest resource handed a position it cannot use", () => {
  it.each(UNUSABLE_POSITIONS)(
    "fails as a data error ($name) that says to run with restart: true, before sending any request",
    async ({ stored, reason, method, window }) => {
      const requests: Array<string> = [];

      server.resetHandlers(
        http.all("*", ({ request }) => {
          requests.push(request.url);

          return HttpResponse.json([]);
        }),
      );

      const { error } = await collectWith(
        rest({ baseUrl: API }).resource("charges", {
          method,
          window: window ?? VALID,
        }),
        stored,
      );

      expect(error).toMatchObject({
        _tag: "ResponseError",
        kind: "data",
        message: expect.stringContaining("restart: true"),
      });
      expect(error).toMatchObject({ message: expect.stringContaining(reason) });
      expect(requests).toStrictEqual([]);
    },
  );

  it("skips done windows, resumes started ones, omits empty pages and emits no position after the last window finishes", async () => {
    const requests: Array<string> = [];
    const second = "2024-01-02T00:00:00.000Z";
    const third = "2024-01-03T00:00:00.000Z";
    const end = "2024-01-04T00:00:00.000Z";
    const thirdFirst = `${API}/charges?created_gte=2024-01-03T00%3A00%3A00.000Z&created_lt=2024-01-04T00%3A00%3A00.000Z`;

    server.resetHandlers(
      http.all("*", ({ request }) => {
        requests.push(request.url);

        if (request.url === thirdFirst) {
          return HttpResponse.json({
            items: [{ id: 1 }],
            next: `${API}/charges?page=8`,
          });
        }

        return HttpResponse.json({ items: [], next: null });
      }),
    );

    const result = await collectWith(
      rest({ baseUrl: API }).resource("charges", {
        dataPath: "items",
        paginate: { type: "next-url", path: "next" },
        window: VALID,
      }),
      windowPosition({
        end,
        doneBefore: second,
        windows: {
          [second]: { method: "GET", url: `${API}/charges?page=7` },
        },
      }),
    );

    expect(result).toStrictEqual({
      error: undefined,
      pages: [[{ id: 1 }]],
      positions: [
        windowPosition({ end, doneBefore: third, windows: {} }),
        windowPosition({
          end,
          doneBefore: third,
          windows: { [third]: { method: "GET", url: `${API}/charges?page=8` } },
        }),
      ],
    });
    expect(requests).toStrictEqual([`${API}/charges?page=7`, thirdFirst, `${API}/charges?page=8`]);
  });
});
