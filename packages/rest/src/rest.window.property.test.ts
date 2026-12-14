import { datatap, memory, RunError } from "@datatap/core";
import type { MemoryDestination } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import type { JsonObject } from "./json.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import { positionValueOf } from "./position.test-utils.ts";
import { rest } from "./rest.ts";
import type { WindowSize } from "./window.ts";

listenDuringTests();

const API = "https://api.example.com";

const CHARGES = `${API}/charges`;

const KEY = "sekret-key-4711";

const HOUR_MS = 3_600_000;

const SIZES: ReadonlyArray<{ readonly size: WindowSize; readonly ms: number }> = [
  { size: { hours: 6 }, ms: 6 * HOUR_MS },
  { size: { hours: 12 }, ms: 12 * HOUR_MS },
  { size: { days: 1 }, ms: 24 * HOUR_MS },
  { size: { days: 1, hours: 12 }, ms: 36 * HOUR_MS },
];

const Range = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const Scenario = Schema.Struct({
  sizeIndex: Range(0, SIZES.length - 1),
  windows: Range(1, 5),
  offsets: Schema.Array(
    Schema.Struct({ window: Range(0, 4), place: Schema.Literals(["start", "middle", "last-ms"]) }),
  ).check(Schema.isMaxLength(12)),
  pageSize: Range(1, 3),
  concurrency: Range(1, 4),
  format: Schema.Literals(["iso", "epoch-ms"]),
  keyInQuery: Schema.Boolean,
  post: Schema.Boolean,
  crashes: Schema.Array(Range(0, 14)).check(Schema.isMaxLength(3)),
});

type Scenario = typeof Scenario.Type;

interface Charge {
  readonly id: number;
  readonly created: number;
}

interface Layout {
  readonly start: number;
  readonly stepMs: number;
  readonly size: WindowSize;
  readonly charges: ReadonlyArray<Charge>;
}

const layoutOf = (scenario: Scenario): Layout => {
  const { size, ms } = SIZES[scenario.sizeIndex] ?? SIZES[0] ?? { size: { hours: 6 }, ms: HOUR_MS };
  const start = Date.now() - (scenario.windows - 1) * ms - ms / 2;
  const charges = scenario.offsets.map(({ window, place }, index) => {
    const within = window % scenario.windows;
    const offset = place === "start" ? 0 : place === "middle" ? ms / 4 : ms / 2 - 1;

    return { id: index + 1, created: start + within * ms + offset };
  });

  return { start, stepMs: ms, size, charges };
};

const instant = (text: string) => (/^\d+$/.test(text) ? Number(text) : Date.parse(text));

const Body = Schema.Record(Schema.String, Schema.Json);

interface Seen {
  readonly run: number;
  readonly url: URL;
  readonly body: JsonObject | undefined;
  readonly params: Readonly<Record<string, string>>;
}

const paramsOf = (url: URL, body: JsonObject | undefined) => ({
  ...Object.fromEntries(url.searchParams),
  ...Object.fromEntries(
    Object.entries(body ?? {}).map(([name, value]) => [
      name,
      typeof value === "string" ? value : JSON.stringify(value),
    ]),
  ),
});

interface Serving {
  readonly seen: Array<Seen>;
  readonly crashes: ReadonlySet<number>;
  readonly run: () => number;
  readonly gate: (() => Promise<void>) | undefined;
}

const serve = (scenario: Scenario, charges: ReadonlyArray<Charge>, serving: Serving) => {
  let requestNumber = 0;

  server.resetHandlers(
    http.all(CHARGES, async ({ request }) => {
      const url = new URL(request.url);
      const sent: unknown = request.method === "POST" ? await request.json() : undefined;
      const body = Schema.is(Body)(sent) ? sent : undefined;
      const params = paramsOf(url, body);
      const number = requestNumber;

      requestNumber += 1;
      serving.seen.push({ run: serving.run(), url, body, params });
      await serving.gate?.();

      if (serving.crashes.has(number)) {
        return new HttpResponse(null, { status: 503 });
      }

      if (scenario.keyInQuery && url.searchParams.get("key") !== KEY) {
        return new HttpResponse(null, { status: 401 });
      }

      const bound = (name: string) => {
        const text = params[name];

        return text === undefined ? undefined : instant(text);
      };
      const from = bound("created_gte");
      const to = bound("created_lt");
      const since = bound("since");
      const matching = charges.filter(
        ({ created }) =>
          (from === undefined || created >= from) &&
          (to === undefined || created < to) &&
          (since === undefined || created >= since),
      );
      const after = Number(params["after"] ?? 0);
      const next = new URL(url);

      next.searchParams.set("after", String(after + scenario.pageSize));

      return HttpResponse.json({
        items: matching.slice(after, after + scenario.pageSize),
        next: after + scenario.pageSize < matching.length ? next.href : null,
      });
    }),
  );
};

const chargesOf = (scenario: Scenario, layout: Layout, windowed: boolean) =>
  rest({
    baseUrl: API,
    concurrency: scenario.concurrency,
    retry: { maxRetries: 0 },
    auth: scenario.keyInQuery
      ? { type: "api-key", name: "key", value: KEY, location: "query" }
      : undefined,
  }).resource("charges", {
    dataPath: "items",
    method: scenario.post ? "POST" : "GET",
    paginate: { type: "next-url", path: "next" },
    cursor: { field: "created", param: "since" },
    window: windowed
      ? {
          from: "created_gte",
          to: "created_lt",
          start: new Date(layout.start),
          size: layout.size,
          toParam: scenario.format === "iso" ? undefined : (when) => String(when.getTime()),
        }
      : undefined,
  });

const STATE = Schema.fromJsonString(
  Schema.Struct({ progress: Schema.optional(Schema.Struct({ position: Schema.String })) }),
);

const Windows = Schema.fromJsonString(
  Schema.Struct({
    end: Schema.String,
    doneBefore: Schema.String,
    windows: Schema.Record(
      Schema.String,
      Schema.Union([
        Schema.Literal("done"),
        Schema.Struct({ url: Schema.String, body: Schema.optional(Schema.Unknown) }),
      ]),
    ),
  }),
);

const decodeWindows = Schema.decodeSync(Windows);

const statesOf = (position: string) => decodeWindows(position).windows;

const requestKey = (url: URL, body: unknown) => {
  const shown = new URL(url);

  shown.searchParams.delete("key");

  return `${shown.search} ${JSON.stringify(body ?? null)}`;
};

const storedState = async (destination: MemoryDestination) => {
  const connection = await destination.connect();
  const raw = await connection.readState("charges", new AbortController().signal);

  await connection.close();

  return raw === undefined ? undefined : Schema.decodeSync(STATE)(raw);
};

const finalState = async (destination: MemoryDestination) => ({
  state: await storedState(destination),
  ids: destination.tables().length === 0 ? [] : destination.rows("charges").map((row) => row["id"]),
});

const byNumber = (left: unknown, right: unknown) => Number(left) - Number(right);

const runUntilLoaded = async (
  destination: MemoryDestination,
  scenario: Scenario,
  layout: Layout,
  windowed: boolean,
  crashes: ReadonlySet<number>,
) => {
  const seen: Array<Seen> = [];
  const stored: Array<string | undefined> = [];
  let run = 0;

  serve(scenario, layout.charges, { seen, crashes, run: () => run, gate: undefined });

  const tap = datatap({ destination, batchSize: 1 });
  const charges = chargesOf(scenario, layout, windowed);

  for (;;) {
    const outcome = await tap.run(charges).then(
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

describe("a windowed rest resource", () => {
  it.effect.prop(
    "stores exactly the records a sequential run stores, with at most min(concurrency, windows) requests in flight",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const layout = layoutOf(scenario);
        const expectedInFlight = Math.min(scenario.concurrency, scenario.windows);
        const started = Promise.withResolvers<void>();
        let inFlight = 0;
        let maxInFlight = 0;
        const seen: Array<Seen> = [];
        const windowed = memory();

        serve(scenario, layout.charges, {
          seen,
          crashes: new Set(),
          run: () => 0,
          gate: async () => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);

            if (inFlight >= expectedInFlight) {
              started.resolve();
            }

            await started.promise;
            inFlight -= 1;
          },
        });

        await datatap({ destination: windowed }).run(chargesOf(scenario, layout, true));

        const sequential = memory();

        await runUntilLoaded(sequential, scenario, layout, false, new Set());

        const after = await finalState(windowed);

        expect(maxInFlight).toBe(expectedInFlight);
        expect(after.ids.toSorted(byNumber)).toStrictEqual(layout.charges.map(({ id }) => id));
        expect(after.ids.toSorted(byNumber)).toStrictEqual(
          (await finalState(sequential)).ids.toSorted(byNumber),
        );
      }),
    { arbitrary: { runs: 30 } },
  );

  it.effect.prop(
    "resumes every window at its stored request, skips finished windows, never stores the api key, and matches an uninterrupted run",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const layout = layoutOf(scenario);
        const crashed = memory();
        const reference = memory();
        const resumed = await runUntilLoaded(
          crashed,
          scenario,
          layout,
          true,
          new Set(scenario.crashes),
        );
        const { seen: clean } = await runUntilLoaded(reference, scenario, layout, true, new Set());
        const after = await finalState(crashed);
        const expected = await finalState(reference);
        const cleanFirst = new Map(
          [...Map.groupBy(clean, ({ params }) => params["created_gte"])].map(([from, requests]) => [
            from,
            requests[0]?.params["after"],
          ]),
        );
        const observed = Array.from({ length: resumed.runs - 1 }, (_, index) => index + 1).flatMap(
          (run) => {
            const position = resumed.stored[run - 1];
            const decoded = position === undefined ? undefined : decodeWindows(position);
            const doneBefore = decoded === undefined ? undefined : instant(decoded.doneBefore);
            const states = decoded === undefined ? [] : Object.entries(decoded.windows);
            const byWindow = Map.groupBy(
              resumed.seen.filter((request) => request.run === run),
              ({ params }) => params["created_gte"],
            );

            return [...byWindow].map(([from, requests]) => {
              const fromMs = from === undefined ? undefined : instant(from);
              const compacted =
                doneBefore !== undefined && fromMs !== undefined && fromMs < doneBefore;
              const state = states.find(([key]) => fromMs !== undefined && instant(key) === fromMs);

              return {
                actual:
                  !compacted && state === undefined
                    ? requests[0]?.params["after"]
                    : requests[0] === undefined
                      ? undefined
                      : requestKey(requests[0].url, requests[0].body),
                expected: compacted
                  ? "no request"
                  : state === undefined
                    ? cleanFirst.get(from)
                    : state[1] === "done"
                      ? "no request"
                      : requestKey(new URL(state[1].url), state[1].body),
              };
            });
          },
        );
        const positions = resumed.stored.flatMap((position) =>
          position === undefined ? [] : [decodeWindows(position)],
        );
        const kept = positions.slice(1).flatMap((current, index) => {
          const before = positions[index];

          if (before === undefined) {
            return [];
          }

          const currentDoneBefore = instant(current.doneBefore);
          const beforeDoneBefore = instant(before.doneBefore);

          return [
            currentDoneBefore >= beforeDoneBefore,
            ...Object.entries(before.windows).map(([key, state]) => {
              const compacted = instant(key) < currentDoneBefore;

              return (
                compacted ||
                (current.windows[key] !== undefined &&
                  (state !== "done" || current.windows[key] === "done"))
              );
            }),
          ];
        });

        expect(resumed.outcome).toBe("loaded");
        expect(after.state?.progress).toBeUndefined();
        expect(after.ids.toSorted(byNumber)).toStrictEqual(layout.charges.map(({ id }) => id));
        expect({ ...after, ids: after.ids.toSorted(byNumber) }).toStrictEqual({
          ...expected,
          ids: expected.ids.toSorted(byNumber),
        });
        expect(kept.every(Boolean)).toBe(true);
        expect(resumed.stored.filter((position) => position?.includes(KEY) === true)).toStrictEqual(
          [],
        );
        expect(observed.map(({ actual }) => actual)).toStrictEqual(
          observed.map(({ expected: want }) => want),
        );
      }),
    { arbitrary: { runs: 80 } },
  );

  it.effect.prop(
    "ignores window when a cursor is stored, and fetches one sequential stream from it",
    [
      Scenario.mapFields((fields) => ({
        ...fields,
        offsets: fields.offsets.check(Schema.isMinLength(2)),
      })),
    ],
    ([scenario]) =>
      Effect.promise(async () => {
        const layout = layoutOf(scenario);
        const destination = memory();
        const { charges } = layout;
        const first = charges.slice(0, Math.ceil(charges.length / 2));
        const latest = Math.max(0, ...first.map(({ created }) => created));
        const later = charges
          .slice(first.length)
          .map(({ id }, index) => ({ id, created: latest + 1 + index }));
        const seen: Array<Seen> = [];
        const tap = datatap({ destination });
        const resource = chargesOf(scenario, layout, true);

        serve(scenario, first, { seen, crashes: new Set(), run: () => 0, gate: undefined });
        await tap.run(resource);

        const before = seen.length;

        serve(scenario, [...first, ...later], {
          seen,
          crashes: new Set(),
          run: () => 1,
          gate: undefined,
        });
        await tap.run(resource);

        const second = seen.filter((request) => request.run === 1);

        expect(seen.length - before).toBe(second.length);
        expect(
          second.map(({ params }) => ["created_gte" in params, "created_lt" in params]),
        ).toStrictEqual(second.map(() => [false, false]));

        expect(second.map(({ params }) => params["since"])).toStrictEqual(
          second.map(() => String(latest)),
        );

        expect((await finalState(destination)).ids.toSorted(byNumber)).toStrictEqual(
          charges.map(({ id }) => id),
        );
      }),
    { arbitrary: { runs: 30 } },
  );

  it("resumes a windowed POST resource after a 303 redirect to GET", async () => {
    const destination = memory();
    const start = new Date(Date.now() - 1.5 * HOUR_MS);
    let failedOnce = false;

    server.resetHandlers(
      http.post(CHARGES, async ({ request }) => {
        const body: unknown = await request.json();
        const from = Schema.is(Schema.Struct({ created_gte: Schema.String }))(body)
          ? body.created_gte
          : "";

        return HttpResponse.redirect(
          `${API}/results?window=${encodeURIComponent(from)}&page=1`,
          303,
        );
      }),
      http.get(`${API}/results`, ({ request }) => {
        const url = new URL(request.url);
        const page = url.searchParams.get("page");
        const windowKey = url.searchParams.get("window") ?? "";
        const id = windowKey === start.toISOString() ? 1 : 2;

        if (page === "1") {
          const next = new URL(url);

          next.searchParams.set("page", "2");

          return HttpResponse.json({ items: [{ id }], next: next.href });
        }

        if (!failedOnce) {
          failedOnce = true;

          return new HttpResponse(null, { status: 503 });
        }

        return HttpResponse.json({ items: [{ id: id + 10 }], next: null });
      }),
    );

    const charges = rest({ baseUrl: API, concurrency: 1, retry: { maxRetries: 0 } }).resource(
      "charges",
      {
        method: "POST",
        dataPath: "items",
        paginate: { type: "next-url", path: "next" },
        window: { from: "created_gte", to: "created_lt", start, size: { hours: 1 } },
      },
    );
    const tap = datatap({ destination, batchSize: 1 });

    await expect(tap.run(charges)).rejects.toThrow(RunError);

    const resumed = await tap.run(charges);

    expect({
      status: resumed.resources[0]?.status,
      ids: destination
        .rows("charges")
        .map((row) => row["id"])
        .toSorted(byNumber),
    }).toStrictEqual({ status: "loaded", ids: [1, 2, 11, 12] });
  });

  it("caps total in-flight requests to concurrency when a child resource reads from a windowed parent", async () => {
    const start = new Date(Date.now() - 3.5 * HOUR_MS);
    const concurrency = 2;
    let inFlight = 0;
    let maxInFlight = 0;
    const reached = Promise.withResolvers<void>();

    const track = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);

      if (inFlight >= concurrency) {
        reached.resolve();
      }

      await reached.promise;
      inFlight -= 1;
    };

    server.resetHandlers(
      http.get(`${API}/parents`, async ({ request }) => {
        await track();
        const from = new URL(request.url).searchParams.get("created_gte") ?? "";
        const index = Math.max(1, Math.round((Date.parse(from) - start.getTime()) / HOUR_MS) + 1);

        return HttpResponse.json([{ id: index * 10 }, { id: index * 10 + 1 }]);
      }),
      http.get(`${API}/parents/:id/items`, async ({ params }) => {
        await track();

        return HttpResponse.json([{ itemId: Number(params["id"]) * 100 }]);
      }),
    );

    const api = rest({ baseUrl: API, concurrency, retry: { maxRetries: 0 } });
    const parents = api.resource("parents", {
      window: { from: "created_gte", to: "created_lt", start, size: { hours: 1 } },
    });
    const items = api.resource("items", {
      parent: parents,
      path: "/parents/{id}/items",
      include: ["id"],
    });
    const destination = memory();

    await datatap({ destination }).run(items);

    expect(maxInFlight).toBeLessThanOrEqual(concurrency);
    expect(destination.rows("items")).toHaveLength(8);
  });

  it("caps each rest() client's in-flight requests to its own concurrency across a cross-client windowed parent chain", async () => {
    const start = new Date(Date.now() - 3.5 * HOUR_MS);
    const otherApi = "https://other.example.com";
    let inFlightA = 0;
    let maxInFlightA = 0;
    const reached = Promise.withResolvers<void>();

    const trackA = async () => {
      inFlightA += 1;
      maxInFlightA = Math.max(maxInFlightA, inFlightA);

      if (inFlightA >= 2) {
        reached.resolve();
      }

      await reached.promise;
      inFlightA -= 1;
    };

    server.resetHandlers(
      http.get(`${API}/groups`, async ({ request }) => {
        await trackA();
        const from = new URL(request.url).searchParams.get("created_gte") ?? "";
        const index = Math.max(1, Math.round((Date.parse(from) - start.getTime()) / HOUR_MS) + 1);

        return HttpResponse.json([{ id: index * 10 }, { id: index * 10 + 1 }]);
      }),
      http.get(`${API}/groups/:id/parents`, async ({ params }) => {
        await trackA();

        return HttpResponse.json([{ id: Number(params["id"]) * 10 }]);
      }),
      http.get(`${otherApi}/parents/:id/leaves`, ({ params }) =>
        HttpResponse.json([{ leafId: Number(params["id"]) * 10 }]),
      ),
    );

    const clientA = rest({ baseUrl: API, concurrency: 2, retry: { maxRetries: 0 } });
    const clientB = rest({ baseUrl: otherApi, concurrency: 6, retry: { maxRetries: 0 } });
    const groups = clientA.resource("groups", {
      window: { from: "created_gte", to: "created_lt", start, size: { hours: 1 } },
    });
    const parents = clientA.resource("parents", {
      parent: groups,
      path: "/groups/{id}/parents",
    });
    const leaves = clientB.resource("leaves", {
      parent: parents,
      path: "/parents/{id}/leaves",
    });
    const destination = memory();

    await datatap({ destination }).run(leaves);

    expect(maxInFlightA).toBeLessThanOrEqual(2);
    expect(destination.rows("leaves")).toHaveLength(8);
  });

  it.effect.prop(
    "keeps stored window entries bounded by concurrency as completed prefix windows advance",
    [
      Schema.Struct({
        windowCount: Range(10, 24),
        concurrency: Range(1, 4),
      }),
    ],
    ([{ windowCount, concurrency }]) =>
      Effect.promise(async () => {
        const start = new Date(Date.now() - (windowCount - 0.5) * HOUR_MS);
        const positions: Array<string> = [];

        server.resetHandlers(
          http.get(CHARGES, ({ request }) => {
            const from = new URL(request.url).searchParams.get("created_gte") ?? "";

            return HttpResponse.json([{ id: from }]);
          }),
        );

        const charges = rest({ baseUrl: API, concurrency, retry: { maxRetries: 0 } }).resource(
          "charges",
          {
            window: { from: "created_gte", to: "created_lt", start, size: { hours: 1 } },
          },
        );

        for await (const item of charges.load({
          lastValue: undefined,
          resumeFrom: undefined,
          signal: new AbortController().signal,
          setEstimatedTotal: () => undefined,
        })) {
          const encoded = positionValueOf(item);

          if (encoded !== undefined) {
            positions.push(encoded);
          }
        }

        const largest = Math.max(
          0,
          ...positions.map((encoded) => Object.keys(statesOf(encoded)).length),
        );

        expect(positions.length).toBeGreaterThanOrEqual(windowCount - 1);
        expect(largest).toBeLessThanOrEqual(concurrency);
      }),
    { arbitrary: { runs: 10 } },
  );
});
