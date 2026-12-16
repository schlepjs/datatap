import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema, Stream } from "effect";
import { http, HttpResponse } from "msw/http";

import { pagedClient } from "./facade/shared.ts";
import { isJsonObject } from "./json.ts";
import type { JsonValue } from "./json.ts";
import { loadPages } from "./load.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import { API, liveSignal } from "./oauth2.test-utils.ts";
import type { BodyFailureOf, Page, PageReader } from "./page.ts";
import type { PagedPlan } from "./plan.ts";
import { positionValueOf } from "./position.test-utils.ts";
import { withParam } from "./request.ts";
import type { PageRequest } from "./request.ts";

listenDuringTests();

const THINGS = `${API}/things`;

const FIRST_PAGE = `${THINGS}?page=1`;

const pageNumber = (request: PageRequest) => Number(request.url.searchParams.get("page"));

const numbered: PageReader = {
  first: (request) => withParam(request, "page", 1),
  select: (body) =>
    isJsonObject(body) && Array.isArray(body["items"])
      ? { kind: "records", records: body["items"].filter(isJsonObject) }
      : { kind: "invalid", message: "no items" },
  next: (page: Page) =>
    isJsonObject(page.body) && page.body["more"] === true
      ? { kind: "next", request: withParam(page.request, "page", pageNumber(page.request) + 1) }
      : { kind: "done" },
  estimatedTotal: (page: Page) =>
    isJsonObject(page.body) && typeof page.body["total"] === "number"
      ? page.body["total"]
      : undefined,
};

const rejectsErrors: BodyFailureOf = (_headers, body) =>
  isJsonObject(body) && "errors" in body
    ? { kind: "data", hint: "Check the query.", message: "errors in body" }
    : undefined;

const planOf = (
  endpointAt: PagedPlan["endpointAt"],
  name = "things",
  parent: PagedPlan["parent"] = undefined,
): PagedPlan => ({
  name,
  baseUrl: API,
  validate: undefined,
  keep: undefined,
  credentialParam: undefined,
  client: pagedClient({ baseUrl: API, retry: { maxRetries: 0 } }),
  parent,
  concurrency: 1,
  window: undefined,
  endpointAt,
});

const endpointOf = (failureOf: BodyFailureOf | undefined) => ({
  request: { method: "GET", url: new URL(THINGS) } satisfies PageRequest,
  headers: new Headers(),
  reader: numbered,
  failureOf,
});

const Sizes = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 }))).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4),
);

const Word = Schema.String.check(Schema.isPattern(/^[a-z]{1,8}$/));

const Total = Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 50 })));

const serve = (
  pages: ReadonlyArray<ReadonlyArray<JsonValue>>,
  total: number | undefined,
  failAt: number | undefined,
) => {
  server.resetHandlers(
    http.get(THINGS, ({ request }) => {
      const number = Number(new URL(request.url).searchParams.get("page"));
      const items = pages[number - 1] ?? [];

      return HttpResponse.json({
        items,
        more: number < pages.length,
        total,
        errors: number === failAt ? [{ message: "nope" }] : undefined,
      });
    }),
  );
};

const pagesOf = (sizes: ReadonlyArray<number>) =>
  sizes.map((size, index) =>
    Array.from({ length: size }, (_, row) => ({ id: index * 10 + row + 1 })),
  );

const collectFrom = (
  plan: PagedPlan,
  resumeFrom: string | undefined,
  setEstimatedTotal: (count: number) => void,
) =>
  Stream.runCollect(
    loadPages(plan, {
      lastValue: undefined,
      resumeFrom,
      signal: liveSignal(),
      setEstimatedTotal,
    }),
  );

const collect = (resumeFrom: string | undefined, setEstimatedTotal: (count: number) => void) =>
  collectFrom(
    planOf(() => endpointOf(rejectsErrors)),
    resumeFrom,
    setEstimatedTotal,
  );

const shapeOf = (items: ReadonlyArray<unknown>) =>
  items.map((item) => positionValueOf(item) ?? item);

describe("loadPages with a plan of its own", () => {
  it.effect.prop(
    "yields each page's records, then the position of the next page, and resumes from any of them",
    [Sizes, Total],
    ([sizes, total]) =>
      Effect.gen(function* () {
        const pages = pagesOf(sizes);

        serve(pages, total, undefined);

        const totals: Array<number> = [];
        const items = yield* collect(undefined, (count) => totals.push(count));
        const shaped = shapeOf(items);
        const positions = items.flatMap((item) => positionValueOf(item) ?? []);
        const resumed = yield* Effect.forEach(
          positions,
          (position) => collect(position, () => undefined).pipe(Effect.map(shapeOf)),
          { concurrency: 1 },
        );

        expect({
          records: items.filter((item) => positionValueOf(item) === undefined),
          positions: positions.length,
          totals: [...new Set(totals)],
          resumed,
        }).toStrictEqual({
          records: pages,
          positions: pages.length - 1,
          totals: total === undefined ? [] : [total],
          resumed: positions.map((position) => shaped.slice(shaped.indexOf(position) + 1)),
        });
      }),
    { arbitrary: { runs: 20 } },
  );

  it.effect.prop(
    "fails with the body failure's kind and hint on the page the hook rejects",
    [Sizes, Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 }))],
    ([sizes, at]) =>
      Effect.gen(function* () {
        const failAt = Math.min(at, sizes.length);

        serve(pagesOf(sizes), undefined, failAt);

        const error = yield* Effect.flip(collect(undefined, () => undefined));

        expect(error).toMatchObject({
          _tag: "HttpError",
          status: 200,
          kind: "data",
          hint: "Check the query.",
        });
      }),
    { arbitrary: { runs: 15 } },
  );

  it.effect.prop(
    "fails with a response error that names the resource and what it cannot build, before any request",
    [Word, Word],
    ([what, message]) =>
      Effect.gen(function* () {
        serve(pagesOf([1]), undefined, undefined);

        const error = yield* Effect.flip(
          collectFrom(
            planOf(() => ({ kind: "invalid", what, message })),
            undefined,
            () => undefined,
          ),
        );

        expect(error).toMatchObject({
          _tag: "ResponseError",
          url: API,
          message: `Resource "things" cannot build ${what}: ${message}.`,
        });
      }),
    { arbitrary: { runs: 10 } },
  );

  it.effect.prop(
    "fails a child with a response error that names the child, what it cannot build and the parent's URL",
    [Word, Word],
    ([what, message]) =>
      Effect.gen(function* () {
        serve(pagesOf([1]), undefined, undefined);

        const error = yield* Effect.flip(
          collectFrom(
            planOf(() => ({ kind: "invalid", what, message }), "children", {
              plan: planOf(() => endpointOf(rejectsErrors)),
              include: [],
            }),
            undefined,
            () => undefined,
          ),
        );

        expect(error).toMatchObject({
          _tag: "ResponseError",
          url: FIRST_PAGE,
          message: `Resource "children" cannot build ${what} from the parent record fetched from ${FIRST_PAGE}: ${message}.`,
        });
      }),
    { arbitrary: { runs: 10 } },
  );
});
