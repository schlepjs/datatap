import { datatap, memory, RunError } from "@datatap/core";
import type { CursorValue } from "@datatap/core";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { http, HttpResponse } from "msw/http";

import { bearer, graphql } from "./index.ts";
import { dataAt, ENDPOINT } from "./connection.test-utils.ts";
import {
  API,
  ISSUES_QUERY,
  Scenario,
  TOKEN,
  cursorAt,
  idsOf,
  rowsOf,
  issuesOf,
  serve,
} from "./graphql.test-utils.ts";
import type { Seen } from "./graphql.test-utils.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";

listenDuringTests();

const VARIABLES = { owner: "acme", states: ["OPEN", "CLOSED"], first: 3 };

const source = () =>
  graphql({
    url: API,
    auth: bearer(TOKEN),
    headers: { "x-custom": "yes" },
    retry: { maxRetries: 0 },
  });

const toVariable = (value: CursorValue) => `${String(value)}Z`;

const pagesOf = ({ titles, pageSize }: Scenario) =>
  Math.max(1, Math.ceil(titles.length / pageSize));

describe("a graphql resource over a connection", () => {
  it.effect.prop(
    "stores every record once and in order, and asks for each page with the previous endCursor and every other variable kept",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];
        const destination = memory();

        serve(scenario, seen, () => 0);

        const issues = source().resource("issues", {
          query: ISSUES_QUERY,
          variables: VARIABLES,
          dataPath: scenario.dataPath,
        });
        const result = await datatap({ destination }).run(issues);

        expect({
          status: result.resources[0]?.status,
          rows: rowsOf(destination),
          requests: seen.map(
            ({ query, variables, authorization, accept, contentType, custom }) => ({
              query,
              variables,
              authorization,
              accept,
              contentType,
              custom,
            }),
          ),
        }).toStrictEqual({
          status: "loaded",
          rows: issuesOf(scenario.titles),
          requests: Array.from({ length: pagesOf(scenario) }, (_, page) => ({
            query: ISSUES_QUERY,
            variables:
              page === 0 ? VARIABLES : { ...VARIABLES, after: cursorAt(page * scenario.pageSize) },
            authorization: `Bearer ${TOKEN}`,
            accept: "application/json",
            contentType: "application/json",
            custom: "yes",
          })),
        });
      }),
    { arbitrary: { runs: 40 } },
  );

  it.effect.prop(
    "sends the cursor variable as toVariable of the last value on the next run, and loads nothing twice",
    [
      Scenario.mapFields((fields) => ({
        ...fields,
        titles: Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z]{1,8}$/))).check(
          Schema.isBetweenLength(1, 9),
        ),
      })),
      Schema.Boolean,
      Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))),
    ],
    ([scenario, converted, start]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];
        const destination = memory();
        let run = 0;
        serve(scenario, seen, () => run);

        const issues = source().resource("issues", {
          query: ISSUES_QUERY,
          variables: VARIABLES,
          dataPath: scenario.dataPath,
          cursor: {
            field: "updatedAt",
            variable: "since",
            start,
            toVariable: converted ? toVariable : undefined,
          },
        });
        const tap = datatap({ destination });

        await tap.run(issues);
        run = 1;
        await tap.run(issues);

        const firstOf = (number: number) => seen.find((request) => request.run === number);
        const sent = (value: CursorValue | undefined) =>
          value === undefined ? undefined : converted ? toVariable(value) : value;

        expect({
          ids: idsOf(destination),
          first: firstOf(0)?.variables["since"],
          second: firstOf(1)?.variables["since"],
        }).toStrictEqual({
          ids: issuesOf(scenario.titles)
            .filter(({ id }) => id > (start ?? 0))
            .map(({ id }) => id),
          first: sent(start),
          second: sent(Math.max(start ?? 0, scenario.titles.length)),
        });
      }),
    { arbitrary: { runs: 40 } },
  );
});

describe("a graphql resource that is given an after variable", () => {
  it.effect.prop(
    "starts the connection there and pages on from it",
    [Scenario, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 }))],
    ([scenario, start]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];
        const destination = memory();

        serve(scenario, seen, () => 0);

        const issues = source().resource("issues", {
          query: ISSUES_QUERY,
          variables: { after: cursorAt(start) },
          dataPath: scenario.dataPath,
        });

        await datatap({ destination }).run(issues);

        expect({
          ids: idsOf(destination),
          after: seen.map(({ variables }) => variables["after"]),
        }).toStrictEqual({
          ids: issuesOf(scenario.titles)
            .slice(start)
            .map(({ id }) => id),
          after: Array.from({ length: seen.length }, (_, page) =>
            cursorAt(start + page * scenario.pageSize),
          ),
        });
      }),
    { arbitrary: { runs: 30 } },
  );
});

const Issue = Schema.toStandardSchemaV1(Schema.Struct({ id: Schema.Finite, title: Schema.String }));

describe("a graphql resource with a schema and a filter", () => {
  it.effect.prop(
    "validates each record with the schema and keeps only what the filter accepts",
    [Scenario, Schema.Boolean],
    ([scenario, filtered]) =>
      Effect.promise(async () => {
        const destination = memory();

        serve(scenario, [], () => 0);

        const issues = source().resource("issues", {
          query: ISSUES_QUERY,
          dataPath: scenario.dataPath,
          schema: Issue,
          filter: filtered ? ({ id }) => id % 2 === 1 : undefined,
        });

        await datatap({ destination }).run(issues);

        expect(rowsOf(destination)).toStrictEqual(
          issuesOf(scenario.titles)
            .filter(({ id }) => !filtered || id % 2 === 1)
            .map(({ id, title }) => ({ id, title, updatedAt: undefined })),
        );
      }),
    { arbitrary: { runs: 30 } },
  );

  it.effect.prop(
    "fails the run as a data error, storing nothing, when a record does not match the schema",
    [Scenario],
    ([scenario]) =>
      Effect.promise(async () => {
        const destination = memory();

        serve(
          scenario,
          [],
          () => 0,
          () =>
            HttpResponse.json(
              dataAt(scenario.dataPath, {
                nodes: [{ id: 1, title: 5 }],
                pageInfo: { hasNextPage: false, endCursor: "end" },
              }),
            ),
        );

        const issues = source().resource("issues", {
          query: ISSUES_QUERY,
          dataPath: scenario.dataPath,
          schema: Issue,
        });
        const error = await datatap({ destination })
          .run(issues)
          .then(
            () => undefined,
            (error_: unknown) => error_,
          );

        expect({
          kind: error instanceof RunError ? error.kind : error,
          rows: rowsOf(destination),
        }).toStrictEqual({
          kind: "data",
          rows: [],
        });
      }),
    { arbitrary: { runs: 10 } },
  );

  it.effect.prop(
    "sends no cursor variable when it has no cursor, whatever last value it is handed",
    [Scenario, Schema.Union([Schema.String, Schema.Int])],
    ([scenario, lastValue]) =>
      Effect.promise(async () => {
        const seen: Array<Seen> = [];

        serve(scenario, seen, () => 0);

        const issues = source().resource("issues", {
          query: ISSUES_QUERY,
          dataPath: scenario.dataPath,
        });

        for await (const _item of issues.load({
          lastValue,
          resumeFrom: undefined,
          signal: new AbortController().signal,
          setEstimatedTotal: () => undefined,
        })) {
          continue;
        }

        expect(seen.flatMap(({ variables }) => Object.keys(variables)).includes("since")).toBe(
          false,
        );
      }),
    { arbitrary: { runs: 15 } },
  );

  it("deletes the rows of nodes the deleted function marks", async () => {
    let nodes = [
      { id: 1, removed: false },
      { id: 2, removed: false },
      { id: 3, removed: false },
    ];

    server.use(
      http.post(ENDPOINT, () =>
        HttpResponse.json({
          data: { things: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } },
        }),
      ),
    );

    const destination = memory();
    const tap = datatap({ destination });
    const things = graphql({ url: ENDPOINT }).resource("things", {
      query: "query ($after: String) { things(after: $after) { nodes { id removed } } }",
      write: "merge",
      primaryKey: "id",
      deleted: (node) => node["removed"] === true,
    });

    await tap.run(things);
    nodes = [{ id: 2, removed: true }];

    const second = await tap.run(things);

    expect(destination.rows("things").map((row) => row["id"])).toStrictEqual([1, 3]);
    expect([second.resources[0]?.rowCount, second.resources[0]?.deletedCount]).toStrictEqual([
      0, 1,
    ]);
  });
});
