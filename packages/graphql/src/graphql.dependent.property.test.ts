import { datatap, memory, RunError } from "@datatap/core";
import type { ProgressEvent } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";

import {
  COMMENTS_PATH,
  COMMENTS_QUERY,
  FAMILY_API,
  ISSUES_PATH,
  ISSUES_QUERY,
  Layout,
  PageSize,
  commentIdOf,
  family,
  numberOf,
  pageVariables,
  reactionIdOf,
  serveFamily,
  sortedJson,
} from "./graphql.family.test-utils.ts";
import type { Seen } from "./graphql.family.test-utils.ts";
import { graphql } from "./index.ts";
import { listenDuringTests } from "./msw.test-utils.ts";

listenDuringTests();

const Concurrency = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 }));

const rowsOf = (destination: ReturnType<typeof memory>, table: string) =>
  destination.tables().some(({ name }) => name === table) ? destination.rows(table) : [];

const requestsOf = (seen: ReadonlyArray<Seen>, kind: Seen["kind"]) =>
  seen.flatMap((request) => (request.kind === kind ? [request.variables] : []));

describe("a graphql resource with a parent", () => {
  it.effect.prop(
    "loads the comments of every issue in issue order, tagged with the issue number, and sends each number as an integer",
    [Layout, PageSize, Concurrency],
    ([layout, pageSize, concurrency]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];
        const totals: Array<number | undefined> = [];
        const destination = memory();
        const { comments } = family(concurrency);

        serveFamily(layout, pageSize, seen);

        await datatap({ destination }).run(comments, {
          onProgress: (event: ProgressEvent) => {
            if (event.kind === "batch-loaded") {
              totals.push(event.estimatedTotal);
            }
          },
        });

        const expectedRows = layout.flatMap((counts, issue) =>
          counts.map((_, comment) => ({
            id: commentIdOf(issue, comment),
            issue: numberOf(issue),
          })),
        );
        const expectedRequests = layout.flatMap((counts, issue) =>
          pageVariables({ number: numberOf(issue) }, counts.length, pageSize),
        );

        expect(
          rowsOf(destination, "comments").map((row) => ({
            id: row["id"],
            issue: row["_issues_number"],
          })),
        ).toStrictEqual(expectedRows);
        expect(sortedJson(requestsOf(seen, "comments"))).toStrictEqual(
          sortedJson(expectedRequests),
        );
        expect(requestsOf(seen, "issues")).toStrictEqual(
          pageVariables({}, layout.length, pageSize),
        );
        expect(totals.filter((total) => total !== undefined)).toStrictEqual([]);
      }),
    { arbitrary: { runs: 30 } },
  );

  it.effect.prop(
    "follows a chain of parents, tagging each level with its own parent's field",
    [Layout, PageSize, Concurrency],
    ([layout, pageSize, concurrency]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];
        const destination = memory();

        serveFamily(layout, pageSize, seen);

        await datatap({ destination }).run(family(concurrency).reactions);

        const expectedRows = layout.flatMap((counts, issue) =>
          counts.flatMap((count, comment) =>
            Array.from({ length: count }, (_, reaction) => ({
              id: reactionIdOf(issue, comment, reaction),
              comment: commentIdOf(issue, comment),
            })),
          ),
        );

        expect(
          rowsOf(destination, "reactions").map((row) => ({
            id: row["id"],
            comment: row["_comments_id"],
          })),
        ).toStrictEqual(expectedRows);
        expect(requestsOf(seen, "reactions").map((variables) => variables["commentId"])).toEqual(
          expect.arrayContaining(
            layout.flatMap((counts, issue) =>
              counts.map((_, comment) => commentIdOf(issue, comment)),
            ),
          ),
        );
      }),
    { arbitrary: { runs: 20 } },
  );

  it.effect.prop(
    "fetches the parent in full whatever the parent's cursor is, and puts the child's own cursor variable on every child request",
    [Layout, PageSize, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 200 }))],
    ([layout, pageSize, start]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];
        const destination = memory();
        const api = graphql({ url: FAMILY_API, retry: { maxRetries: 0 } });
        const issues = api.resource("issues", {
          query: ISSUES_QUERY,
          dataPath: ISSUES_PATH,
          cursor: { field: "number", variable: "since", start: 1_000_000 },
        });
        const comments = api.resource("comments", {
          query: COMMENTS_QUERY,
          dataPath: COMMENTS_PATH,
          parent: issues,
          parentVariables: { number: "number" },
          cursor: { field: "id", variable: "since", start },
        });

        serveFamily(layout, pageSize, seen);

        await datatap({ destination }).run(comments);

        expect(requestsOf(seen, "issues")).toStrictEqual(
          pageVariables({}, layout.length, pageSize),
        );
        expect(
          requestsOf(seen, "comments").map(({ number, since }) => [typeof number, since]),
        ).toStrictEqual(requestsOf(seen, "comments").map(() => ["number", start]));
      }),
    { arbitrary: { runs: 15 } },
  );

  it.effect.prop(
    "yields only records and no resume position, so a child load restarts from the first parent",
    [Layout, PageSize],
    ([layout, pageSize]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];

        serveFamily(layout, pageSize, seen);

        const items: Array<unknown> = [];

        for await (const item of family().comments.load({
          lastValue: undefined,
          resumeFrom: undefined,
          signal: new AbortController().signal,
          setEstimatedTotal: () => undefined,
        })) {
          items.push(item);
        }

        expect(items.every(Array.isArray)).toBe(true);
      }),
    { arbitrary: { runs: 15 } },
  );
});

const Unusable = Schema.Literals(["missing", "null", "object", "array", "unsafe"]);

const withUnusable = (kind: typeof Unusable.Type) => (issue: number) =>
  ({
    missing: { title: `t${issue}` },
    null: { number: null, title: `t${issue}` },
    object: { number: { deep: 1 }, title: `t${issue}` },
    array: { number: [1], title: `t${issue}` },
    unsafe: { number: Number.MAX_SAFE_INTEGER + 2, title: `t${issue}` },
  })[kind];

describe("a graphql child whose parent record cannot give a variable", () => {
  it.effect.prop(
    "fails the run as a data error naming the child, the variable, the field and the parent's URL, and sends no child request",
    [Layout, PageSize, Unusable],
    ([layout, pageSize, unusable]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];

        serveFamily(layout, pageSize, seen, { issueOf: withUnusable(unusable) });

        const error = await datatap({ destination: memory() })
          .run(family().comments)
          .then(
            () => undefined,
            (error_: unknown) => error_,
          );

        expect(error).toBeInstanceOf(RunError);
        expect({
          kind: error instanceof RunError ? error.kind : undefined,
          message: error instanceof RunError ? error.message : undefined,
          children: requestsOf(seen, "comments"),
        }).toStrictEqual({
          kind: "data",
          message: expect.stringMatching(
            new RegExp(
              `"comments".*${FAMILY_API.replaceAll(".", String.raw`\.`)}.*\\$number.*"number"`,
            ),
          ),
          children: [],
        });
      }),
    { arbitrary: { runs: 25 } },
  );
});

const Scalar = Schema.Union([
  Schema.String,
  Schema.Boolean,
  Schema.Int.check(Schema.isBetween({ minimum: -1000, maximum: 1000 })),
  Schema.Finite.check(Schema.isBetween({ minimum: -1000, maximum: 1000 })),
]);

describe("a graphql child's parent values", () => {
  it.effect.prop(
    "keep their JSON type and value in the variables, whatever the scalar",
    [Schema.Array(Scalar).check(Schema.isBetweenLength(1, 4)), PageSize],
    ([values, pageSize]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];
        const layout = values.map(() => []);

        serveFamily(layout, pageSize, seen, {
          issueOf: (issue) => ({ number: values[issue] ?? null }),
        });

        await datatap({ destination: memory() }).run(family().comments);

        expect(requestsOf(seen, "comments").map(({ number }) => number)).toStrictEqual(
          values.map((value) => (Object.is(value, -0) ? 0 : value)),
        );
      }),
    { arbitrary: { runs: 40 } },
  );
});

describe("a graphql child with include", () => {
  it.effect.prop(
    "fails the run as a data error naming the key when a record already has it",
    [Layout, PageSize],
    ([layout, pageSize]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];

        serveFamily(
          layout,
          pageSize,
          seen,
          layout.some((counts) => counts.length > 0)
            ? {
                commentOf: (issue, comment) => ({
                  id: commentIdOf(issue, comment),
                  _issues_number: 1,
                }),
              }
            : {},
        );

        const error = await datatap({ destination: memory() })
          .run(family().comments)
          .then(
            () => undefined,
            (error_: unknown) => error_,
          );

        expect(layout.some((counts) => counts.length > 0)).toBe(error !== undefined);
        expect(error instanceof RunError ? [error.kind, error.message] : []).toStrictEqual(
          error === undefined ? [] : ["data", expect.stringContaining('"_issues_number"')],
        );
      }),
    { arbitrary: { runs: 20 } },
  );
});

describe("a graphql child of a parent with a filter", () => {
  it.effect.prop(
    "has no children for a parent record the filter drops",
    [Layout, PageSize, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))],
    ([layout, pageSize, dropped]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];
        const destination = memory();
        const api = graphql({ url: FAMILY_API, retry: { maxRetries: 0 } });
        const issues = api.resource("issues", {
          query: ISSUES_QUERY,
          dataPath: ISSUES_PATH,
          filter: (record) => record["number"] !== numberOf(dropped),
        });
        const comments = api.resource("comments", {
          query: COMMENTS_QUERY,
          dataPath: COMMENTS_PATH,
          parent: issues,
          parentVariables: { number: "number" },
          include: ["number"],
        });

        serveFamily(layout, pageSize, seen);

        await datatap({ destination }).run(comments);

        expect(requestsOf(seen, "comments").map(({ number }) => number)).toStrictEqual(
          layout.flatMap((counts, issue) =>
            issue === dropped
              ? []
              : pageVariables({}, counts.length, pageSize).map(() => numberOf(issue)),
          ),
        );
        expect(rowsOf(destination, "comments").map((row) => row["_issues_number"])).toStrictEqual(
          layout.flatMap((counts, issue) =>
            issue === dropped ? [] : counts.map(() => numberOf(issue)),
          ),
        );
      }),
    { arbitrary: { runs: 20 } },
  );
});
