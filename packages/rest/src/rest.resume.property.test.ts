import { datatap, memory, RunError } from "@datatap/core";
import type { MemoryDestination } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import type { JsonObject } from "./json.ts";
import type { Paginate } from "./pagination.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import { rest } from "./rest.ts";
import type { RestResource } from "./types.ts";

listenDuringTests();

const API = "https://api.example.com";

const KEY = "sekret-key-4711";

const THINGS = `${API}/things`;

const Range = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const Style = Schema.Literals([
  "link-header",
  "next-url",
  "cursor",
  "offset",
  "page-number",
  "post-cursor",
]);

type Style = typeof Style.Type;

const Scenario = Schema.Struct({
  style: Style,
  total: Range(0, 9),
  pageSize: Range(1, 3),
  crashes: Schema.Array(Range(0, 8)).check(Schema.isMaxLength(3)),
  auth: Schema.Literals(["none", "query", "query-echoed", "header"]),
  filtered: Schema.Boolean,
});

type Scenario = typeof Scenario.Type;

const dataParamOf = (auth: Scenario["auth"]) => (auth === "header" ? "&key=public" : "");

const rawLink = (page: number) => `${THINGS}?p=${page}&tag=a%20b~`;

interface Seen {
  readonly run: number;
  readonly method: string;
  readonly url: URL;
  readonly body: unknown;
}

const kept = ({ id }: { readonly id: number }) => id % 3 !== 0;

const idsOf = ({ total, filtered }: Scenario) =>
  Array.from({ length: total }, (_, index) => index + 1).filter((id) => !filtered || kept({ id }));

const pageIndexOf = (style: Style, pageSize: number, url: URL, body: unknown) => {
  switch (style) {
    case "offset": {
      return Number(url.searchParams.get("offset") ?? 0) / pageSize;
    }
    case "page-number": {
      return Number(url.searchParams.get("page") ?? 1) - 1;
    }
    case "cursor": {
      return Number(url.searchParams.get("after") ?? 0) / pageSize;
    }
    case "post-cursor": {
      const after = Schema.is(Schema.Struct({ after: Schema.Finite }))(body) ? body.after : 0;

      return after / pageSize;
    }
    case "next-url":
    case "link-header": {
      return Number(url.searchParams.get("p") ?? 0);
    }
  }
};

const paginateOf = (style: Style, pageSize: number): Paginate => {
  switch (style) {
    case "offset": {
      return { type: "offset", limit: pageSize } as const;
    }
    case "page-number": {
      return { type: "page-number" } as const;
    }
    case "cursor":
    case "post-cursor": {
      return { type: "cursor", path: "next_cursor", param: "after" } as const;
    }
    case "next-url": {
      return { type: "next-url", path: "next" } as const;
    }
    case "link-header": {
      return "link-header";
    }
  }
};

const serve = (
  scenario: Scenario,
  crashes: ReadonlySet<number>,
  seen: Array<Seen>,
  run: () => number,
) => {
  const { style, total, pageSize, auth } = scenario;
  let requestNumber = 0;

  const linkTo = (page: number) =>
    auth === "query-echoed"
      ? `${rawLink(page)}&key=${KEY}`
      : `${rawLink(page)}${dataParamOf(auth)}`;

  server.resetHandlers(
    http.all(THINGS, async ({ request }) => {
      const url = new URL(request.url);
      const body: unknown = request.method === "POST" ? await request.json() : undefined;
      const number = requestNumber;

      requestNumber += 1;
      seen.push({ run: run(), method: request.method, url, body });

      if (crashes.has(number)) {
        return new HttpResponse(null, { status: 503 });
      }

      const page = pageIndexOf(style, pageSize, url, body);
      const items = Array.from({ length: total }, (_, index) => ({ id: index + 1 })).slice(
        page * pageSize,
        (page + 1) * pageSize,
      );
      const more = (page + 1) * pageSize < total;
      const lastId = items.at(-1)?.id ?? 0;

      if (style === "link-header") {
        return HttpResponse.json(
          items,
          more ? { headers: { link: `<${linkTo(page + 1)}>; rel="next"` } } : {},
        );
      }

      return HttpResponse.json({
        items,
        next: more ? linkTo(page + 1) : null,
        next_cursor: more ? lastId : null,
      });
    }),
  );
};

const resourceOf = (scenario: Scenario) => {
  const { style, pageSize, auth, filtered } = scenario;

  return rest({
    baseUrl: API,
    retry: { maxRetries: 0 },
    auth:
      auth === "none"
        ? undefined
        : {
            type: "api-key",
            name: "key",
            value: KEY,
            location: auth === "header" ? "header" : "query",
          },
  }).resource("things", {
    dataPath: style === "link-header" ? undefined : "items",
    paginate: paginateOf(style, pageSize),
    method: style === "post-cursor" ? "POST" : "GET",
    filter: filtered ? (record: JsonObject) => kept({ id: Number(record["id"]) }) : undefined,
  });
};

const STATE = Schema.fromJsonString(
  Schema.Struct({
    progress: Schema.optional(Schema.Struct({ position: Schema.String })),
  }),
);

const PositionJson = Schema.fromJsonString(
  Schema.Struct({
    method: Schema.String,
    url: Schema.String,
    body: Schema.optional(Schema.Unknown),
  }),
);

const decodePosition = Schema.decodeSync(PositionJson);

const storedState = async (destination: MemoryDestination) => {
  const connection = await destination.connect();
  const raw = await connection.readState("things", new AbortController().signal);

  await connection.close();

  return raw === undefined ? undefined : Schema.decodeSync(STATE)(raw);
};

const finalState = async (destination: MemoryDestination) => ({
  state: await storedState(destination),
  ids: destination.tables().length === 0 ? [] : destination.rows("things").map((row) => row["id"]),
});

const runUntilLoaded = async (
  destination: MemoryDestination,
  scenario: Scenario,
  crashes: ReadonlySet<number>,
) => {
  const seen: Array<Seen> = [];
  const stored: Array<string | undefined> = [];
  let run = 0;

  serve(scenario, crashes, seen, () => run);

  const tap = datatap({ destination, batchSize: 1 });
  const thing = resourceOf(scenario);

  for (;;) {
    const outcome = await tap.run(thing).then(
      (result) => result.resources[0]?.status,
      (error: unknown) => (error instanceof RunError ? "failed" : String(error)),
    );

    stored.push((await storedState(destination))?.progress?.position);

    if (outcome !== "failed") {
      return { outcome, seen, stored, runs: run + 1 };
    }

    run += 1;
  }
};

const withoutKey = (url: URL) => {
  const shown = new URL(url);

  shown.searchParams.delete("key");

  return shown.href;
};

const shown = (request: Seen | undefined) => ({
  method: request?.method,
  url: request === undefined ? undefined : withoutKey(request.url),
  body: request?.body,
});

describe("a rest resource that yields positions", () => {
  it.effect.prop(
    "resumes from stored positions without storing api keys, and matches an uninterrupted run",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const crashed = memory();
        const reference = memory();
        const resumed = await runUntilLoaded(crashed, scenario, new Set(scenario.crashes));
        await runUntilLoaded(reference, scenario, new Set());

        const after = await finalState(crashed);
        const resumedRuns = Array.from({ length: resumed.runs - 1 }, (_, index) => index + 1);
        const expectedFirsts = resumedRuns.map((run) => {
          const position = resumed.stored[run - 1];

          if (position === undefined) {
            return shown(resumed.seen[0]);
          }

          const decoded = decodePosition(position);

          return { ...decoded, url: withoutKey(new URL(decoded.url)) };
        });
        const links = scenario.style === "next-url" || scenario.style === "link-header";
        const storedUrls = resumed.stored.flatMap((position) =>
          position === undefined ? [] : [decodePosition(position).url],
        );
        const untouched = links && scenario.auth !== "query-echoed";

        expect(resumed.outcome).toBe("loaded");
        expect(after.state?.progress).toBeUndefined();
        expect(after.ids.toSorted((left, right) => Number(left) - Number(right))).toStrictEqual(
          idsOf(scenario),
        );
        expect(after).toStrictEqual(await finalState(reference));
        expect(
          resumedRuns.map((run) => shown(resumed.seen.find((request) => request.run === run))),
        ).toStrictEqual(expectedFirsts.map(({ method, url, body }) => ({ method, url, body })));
        expect(untouched ? storedUrls : []).toStrictEqual(
          untouched
            ? storedUrls.map(
                (url) =>
                  `${rawLink(Number(new URL(url).searchParams.get("p")))}${dataParamOf(scenario.auth)}`,
              )
            : [],
        );
        expect(resumed.stored.filter((position) => position?.includes(KEY) === true)).toStrictEqual(
          [],
        );
      }),
    { arbitrary: { runs: 110 } },
  );
});

const GET_POSITION =
  '{"version":1,"resource":"things","resourceMethod":"GET","method":"GET","url":"https://api.example.com/things?p=2"}';

const POST_POSITION =
  '{"version":1,"resource":"things","resourceMethod":"POST","method":"POST","url":"https://api.example.com/things","body":{"after":2}}';

const validPosition = (post: boolean, fields: Readonly<Record<string, string | number>>) =>
  JSON.stringify(
    post
      ? {
          version: 1,
          resource: "things",
          resourceMethod: "POST",
          method: "POST",
          url: THINGS,
          body: {},
          ...fields,
        }
      : {
          version: 1,
          resource: "things",
          resourceMethod: "GET",
          method: "GET",
          url: THINGS,
          ...fields,
        },
  );

const UNUSABLE_CASES: ReadonlyArray<readonly [string, boolean, string]> = [
  ["empty", false, ""],
  ["text", false, "not json"],
  ["number", false, "42"],
  ["object", false, "{}"],
  ["future-version", false, validPosition(false, { version: 2 })],
  ["other-resource", false, validPosition(false, { resource: "other" })],
  ["unknown-method", false, validPosition(false, { method: "PUT" })],
  ["unparseable-url", false, validPosition(false, { url: "nope" })],
  ["ftp-url", false, validPosition(false, { url: "ftp://api.example.com/things" })],
  [
    "credentials-url",
    false,
    validPosition(false, { url: "https://user:pw@api.example.com/things" }),
  ],
  [
    "post-on-get",
    false,
    '{"version":1,"resource":"things","resourceMethod":"GET","method":"POST","url":"https://api.example.com/things","body":{"after":2}}',
  ],
  ["get-on-post", true, GET_POSITION],
  [
    "missing-body",
    true,
    '{"version":1,"resource":"things","resourceMethod":"POST","method":"POST","url":"https://api.example.com/things"}',
  ],
  [
    "cross-origin-post",
    true,
    '{"version":1,"resource":"things","resourceMethod":"POST","method":"POST","url":"https://other.example.com/things","body":{"after":2}}',
  ],
];

const loadWith = async (resource: RestResource, resumeFrom: string) => {
  try {
    for await (const _item of resource.load({
      lastValue: undefined,
      resumeFrom,
      signal: new AbortController().signal,
      setEstimatedTotal: () => undefined,
    })) {
      continue;
    }

    return undefined;
  } catch (error) {
    return error;
  }
};

describe("a rest resource handed a position it cannot use", () => {
  it.each(UNUSABLE_CASES)(
    "fails (%s) as a data error that says to run with restart: true, before sending any request",
    async (_name, post, stored) => {
      const requests: Array<string> = [];

      server.resetHandlers(
        http.all("*", ({ request }) => {
          requests.push(request.url);

          return HttpResponse.json([]);
        }),
      );

      const error = await loadWith(
        rest({ baseUrl: API }).resource("things", { method: post ? "POST" : "GET" }),
        stored,
      );

      expect(error).toMatchObject({
        _tag: "ResponseError",
        kind: "data",
        message: expect.stringContaining("restart: true"),
      });
      expect(requests).toStrictEqual([]);
    },
  );

  it.each([
    { method: "GET" as const, stored: GET_POSITION, expectedUrl: `${THINGS}?p=2` },
    { method: "POST" as const, stored: POST_POSITION, expectedUrl: THINGS },
  ])("continues from a $method position", async ({ method, stored, expectedUrl }) => {
    const requests: Array<{ readonly method: string; readonly url: string }> = [];

    server.resetHandlers(
      http.all("*", ({ request }) => {
        requests.push({ method: request.method, url: request.url });

        return HttpResponse.json([]);
      }),
    );

    const error = await loadWith(rest({ baseUrl: API }).resource("things", { method }), stored);

    expect({ error, requests }).toStrictEqual({
      error: undefined,
      requests: [{ method, url: expectedUrl }],
    });
  });

  it("resumes a POST resource whose previous page followed a 303 redirect to GET on another origin", async () => {
    const destination = memory();
    const otherOrigin = "https://results.example.com";
    let failedOnce = false;

    server.resetHandlers(
      http.post(THINGS, () => HttpResponse.redirect(`${otherOrigin}/job-1?page=1`, 303)),
      http.get(`${otherOrigin}/job-1`, ({ request }) => {
        const page = new URL(request.url).searchParams.get("page");

        if (page === "1") {
          return HttpResponse.json({
            items: [{ id: 1 }],
            next: `${otherOrigin}/job-1?page=2`,
          });
        }

        if (!failedOnce) {
          failedOnce = true;

          return new HttpResponse(null, { status: 503 });
        }

        return HttpResponse.json({ items: [{ id: 2 }], next: null });
      }),
    );

    const search = rest({ baseUrl: API, retry: { maxRetries: 0 } }).resource("things", {
      method: "POST",
      dataPath: "items",
      paginate: { type: "next-url", path: "next" },
    });
    const tap = datatap({ destination, batchSize: 1 });

    await expect(tap.run(search)).rejects.toThrow(RunError);

    const resumed = await tap.run(search);

    expect({
      status: resumed.resources[0]?.status,
      ids: destination.rows("things").map((row) => row["id"]),
    }).toStrictEqual({ status: "loaded", ids: [1, 2] });
  });
});
