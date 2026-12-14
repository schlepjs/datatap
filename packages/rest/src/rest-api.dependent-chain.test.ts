import { datatap, memory, RunError } from "@datatap/core";
import { Schema } from "effect";
import { http, HttpResponse } from "msw/http";
import { describe, expect, it } from "vite-plus/test";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import { rest } from "./rest.ts";

listenDuringTests();

const API = "https://api.example.com";

describe("a child with an incremental cursor", () => {
  it("sends its own cursor to every parent's request and never the parent's", async () => {
    const calls: Array<string> = [];
    let comments = [
      { id: 11, at: "2026-02-01" },
      { id: 12, at: "2026-02-02" },
      { id: 21, at: "2026-02-03" },
    ];

    server.use(
      http.get(`${API}/issues`, ({ request }) => {
        calls.push(request.url.replace(API, ""));

        return HttpResponse.json([
          { number: 1, updated: "2026-03-01" },
          { number: 2, updated: "2026-03-02" },
        ]);
      }),
      http.get(`${API}/issues/:number/comments`, ({ request, params }) => {
        const since = new URL(request.url).searchParams.get("since") ?? "";

        calls.push(request.url.replace(API, ""));

        return HttpResponse.json(
          comments.filter(
            (comment) =>
              String(comment.id).startsWith(String(params["number"])) && comment.at >= since,
          ),
        );
      }),
    );

    const destination = memory();
    const tap = datatap({ destination });
    const api = rest({ baseUrl: API, paginate: "single-page" });
    const issues = api.resource("issues", {
      cursor: { field: "updated", param: "updated_since", start: "2026-01-01" },
    });
    const github = [
      issues,
      api.resource("comments", {
        path: "issues/{number}/comments",
        parent: issues,
        include: ["number"],
        write: "merge",
        primaryKey: "id",
        cursor: { field: "at", param: "since", start: "2026-01-01" },
      }),
    ];

    const first = await tap.run(github);

    comments = [...comments, { id: 13, at: "2026-02-04" }];
    const second = await tap.run(github);

    expect(first.resources.map((load) => load.rowCount)).toStrictEqual([2, 3]);
    expect(second.resources.map((load) => load.rowCount)).toStrictEqual([0, 1]);
    expect(
      destination.rows("comments").map((row) => [row["id"], row["_issues_number"]]),
    ).toStrictEqual([
      [11, 1],
      [12, 1],
      [21, 2],
      [13, 1],
    ]);
    expect(calls).toStrictEqual([
      "/issues?updated_since=2026-01-01",
      "/issues",
      "/issues/1/comments?since=2026-01-01",
      "/issues/2/comments?since=2026-01-01",
      "/issues?updated_since=2026-03-02",
      "/issues",
      "/issues/1/comments?since=2026-02-03",
      "/issues/2/comments?since=2026-02-03",
    ]);
  });
});

describe("a chain of three resources", () => {
  it("reads each placeholder and included field from the parent record its schema decoded", async () => {
    server.use(
      http.get(`${API}/orgs`, () => HttpResponse.json([{ login: "acme", plan: "pro" }])),
      http.get(`${API}/orgs/:login/repos`, ({ params }) =>
        HttpResponse.json([
          { slug: `${String(params["login"])}-web`, stars: "3" },
          { slug: `${String(params["login"])}-api`, stars: "5" },
        ]),
      ),
      http.get(`${API}/repos/:slug/issues`, ({ params }) =>
        HttpResponse.json([{ id: `${String(params["slug"])}#1` }]),
      ),
    );

    const destination = memory();

    const api = rest({ baseUrl: API });
    const orgs = api.resource("orgs");
    const repos = api.resource("repos", {
      path: "orgs/{login}/repos",
      parent: orgs,
      include: ["plan"],
      schema: Schema.toStandardSchemaV1(
        Schema.Struct({ slug: Schema.String, stars: Schema.FiniteFromString }),
      ),
    });

    await datatap({ destination }).run([
      orgs,
      repos,
      api.resource("issues", {
        path: "repos/{slug}/issues",
        parent: repos,
        include: ["slug", "stars"],
      }),
    ]);

    expect(destination.rows("repos")).toMatchObject([
      { slug: "acme-web", stars: 3, _orgs_plan: "pro" },
      { slug: "acme-api", stars: 5, _orgs_plan: "pro" },
    ]);
    expect(
      destination.rows("issues").map((row) => [row["id"], row["_repos_slug"], row["_repos_stars"]]),
    ).toStrictEqual([
      ["acme-web#1", "acme-web", 3],
      ["acme-api#1", "acme-api", 5],
    ]);
  });
});

describe("included parent fields", () => {
  it("fail the run instead of overwriting a field the child record already has", async () => {
    server.use(
      http.get(`${API}/parents`, () => HttpResponse.json([{ id: 1 }])),
      http.get(`${API}/parents/:id/items`, () =>
        HttpResponse.json([{ id: 9, _parents_id: "mine" }]),
      ),
    );

    const api = rest({ baseUrl: API });
    const parents = api.resource("parents");
    const failure = await datatap({ destination: memory() })
      .run([
        parents,
        api.resource("items", { path: "parents/{id}/items", parent: parents, include: ["id"] }),
      ])
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(RunError);
    expect(failure).toMatchObject({
      kind: "data",
      retryable: false,
      message: expect.stringContaining('"_parents_id"'),
    });
  });

  it("add no parent field to a child that does not ask for any", async () => {
    server.use(
      http.get(`${API}/parents`, () => HttpResponse.json([{ id: 1, name: "one" }])),
      http.get(`${API}/parents/:id/items`, () => HttpResponse.json([{ id: 9 }])),
    );

    const api = rest({ baseUrl: API });
    const items = api.resource("items", {
      path: "parents/{id}/items",
      parent: api.resource("parents"),
    });
    const yielded: Array<unknown> = [];

    for await (const page of items.load({
      lastValue: undefined,
      resumeFrom: undefined,
      signal: new AbortController().signal,
      setEstimatedTotal: () => undefined,
    })) {
      yielded.push(page);
    }

    expect(yielded).toStrictEqual([[{ id: 9 }]]);
  });
});
