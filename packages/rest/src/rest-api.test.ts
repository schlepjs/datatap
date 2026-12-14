import { datatap, memory } from "@datatap/core";
import { http, HttpResponse } from "msw/http";
import { describe, expect, it } from "vite-plus/test";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import { bearer } from "./auth.ts";
import { rest } from "./rest.ts";

listenDuringTests();

const API = "https://api.example.com";

const columnValues = (destination: ReturnType<typeof memory>, table: string, column: string) =>
  destination.rows(table).map((row) => row[column]);

describe("rest", () => {
  it("pages through Link headers with bearer auth and loads incrementally into a merge table", async () => {
    const seen: Array<{ readonly since: string | null; readonly auth: string | null }> = [];
    let issues = [
      { id: 1, title: "Crash", updated_at: "2026-01-01" },
      { id: 2, title: "Typo", updated_at: "2026-01-02" },
      { id: 3, title: "Docs", updated_at: "2026-01-03" },
    ];

    server.use(
      http.get(`${API}/repos/acme/app/issues`, ({ request }) => {
        const url = new URL(request.url);
        const since = url.searchParams.get("since") ?? "";
        const pageNumber = Number(url.searchParams.get("page") ?? "1");
        const matching = issues.filter((issue) => issue.updated_at >= since);
        const slice = matching.slice((pageNumber - 1) * 2, pageNumber * 2);
        const hasMore = matching.length > pageNumber * 2;

        seen.push({
          since: url.searchParams.get("since"),
          auth: request.headers.get("authorization"),
        });

        return HttpResponse.json(slice, {
          headers: hasMore
            ? {
                link: `<${API}/repos/acme/app/issues?since=${since}&page=${pageNumber + 1}>; rel="next"`,
              }
            : {},
        });
      }),
    );

    const github = rest({
      baseUrl: `${API}/repos/acme/app`,
      auth: bearer("secret"),
      paginate: "link-header",
    }).resource("issues", {
      write: "merge",
      primaryKey: "id",
      cursor: { field: "updated_at", param: "since", start: "2026-01-01" },
    });
    const destination = memory();
    const tap = datatap({ destination });

    const first = await tap.run(github);

    issues = [...issues, { id: 2, title: "Typo fixed", updated_at: "2026-01-04" }].filter(
      (issue, index, all) => all.findLastIndex(({ id }) => id === issue.id) === index,
    );
    const second = await tap.run(github);

    expect(first.resources[0]?.rowCount).toBe(3);
    expect(second.resources[0]?.rowCount).toBe(1);
    expect(seen).toStrictEqual([
      { since: "2026-01-01", auth: "Bearer secret" },
      { since: "2026-01-01", auth: "Bearer secret" },
      { since: "2026-01-03", auth: "Bearer secret" },
    ]);
    expect(columnValues(destination, "issues", "title")).toStrictEqual([
      "Crash",
      "Typo fixed",
      "Docs",
    ]);
  });

  it("reads records under a dataPath with offset pagination", async () => {
    const all = Array.from({ length: 5 }, (_, index) => ({ id: index + 1 }));

    server.use(
      http.get(`${API}/users`, ({ request }) => {
        const url = new URL(request.url);
        const offset = Number(url.searchParams.get("offset"));
        const limit = Number(url.searchParams.get("limit"));

        return HttpResponse.json({ data: all.slice(offset, offset + limit), total: all.length });
      }),
    );

    const destination = memory();

    await datatap({ destination }).run(
      rest({ baseUrl: API }).resource("users", {
        path: "/users",
        dataPath: "data",
        paginate: { type: "offset", limit: 2, totalPath: "total" },
      }),
    );

    expect(columnValues(destination, "users", "id")).toStrictEqual([1, 2, 3, 4, 5]);
  });

  it("follows cursors and page numbers, and keeps only the records the filter accepts", async () => {
    server.use(
      http.get(`${API}/events`, ({ request }) => {
        const after = new URL(request.url).searchParams.get("after");

        return HttpResponse.json(
          after === null
            ? {
                items: [
                  { id: 1, kind: "a" },
                  { id: 2, kind: "b" },
                ],
                next: "c1",
              }
            : { items: [{ id: 3, kind: "a" }], next: null },
        );
      }),
      http.get(`${API}/tags`, ({ request }) => {
        const pageNumber = Number(new URL(request.url).searchParams.get("page"));

        return HttpResponse.json(pageNumber <= 2 ? [{ tag: `t${pageNumber}` }] : []);
      }),
    );

    const destination = memory();

    const api = rest({ baseUrl: API });

    await datatap({ destination }).run([
      api.resource("events", {
        paginate: { type: "cursor", path: "next", param: "after" },
        filter: (record) => record["kind"] === "a",
      }),
      api.resource("tags", { paginate: { type: "page-number" } }),
    ]);

    expect(columnValues(destination, "events", "id")).toStrictEqual([1, 3]);
    expect(columnValues(destination, "tags", "tag")).toStrictEqual(["t1", "t2"]);
  });

  it("builds request URLs from the base URL, endpoint, params and incremental cursor", async () => {
    const hrefs: Array<string> = [];

    server.use(
      http.all(`${API}/v1/*`, ({ request }) => {
        hrefs.push(request.url);

        return HttpResponse.json([{ id: 1, at: 7 }]);
      }),
    );

    const tap = datatap({ destination: memory() });
    const v1 = rest({ baseUrl: `${API}/v1/` });
    const api = [
      v1.resource("plain", { path: "/renamed" }),
      v1.resource("filtered", { params: { limit: 5, full: true } }),
      v1.resource("fresh", { cursor: { field: "at", param: "since" } }),
      v1.resource("mapped", {
        cursor: { field: "at", param: "after", toParam: (value) => `id-${value}` },
      }),
    ];

    await tap.run(api);
    hrefs.length = 0;
    await tap.run(api);

    expect(hrefs).toStrictEqual([
      `${API}/v1/renamed`,
      `${API}/v1/filtered?limit=5&full=true`,
      `${API}/v1/fresh?since=7`,
      `${API}/v1/mapped?after=id-7`,
    ]);
  });

  it("sends no incremental parameter before a value is known", async () => {
    const hrefs: Array<string> = [];

    server.use(
      http.get(`${API}/fresh`, ({ request }) => {
        hrefs.push(request.url);

        return HttpResponse.json([{ id: 1, at: 7 }]);
      }),
    );

    await datatap({ destination: memory() }).run(
      rest({ baseUrl: API }).resource("fresh", { cursor: { field: "at", param: "since" } }),
    );

    expect(hrefs).toStrictEqual([`${API}/fresh`]);
  });

  it("keeps the write mode of a resource", async () => {
    server.use(http.get(`${API}/things`, () => HttpResponse.json([{ id: 1 }])));

    const destination = memory();
    const tap = datatap({ destination });
    const api = rest({ baseUrl: API }).resource("things", { write: "replace" });

    await tap.run(api);
    await tap.run(api);

    expect(columnValues(destination, "things", "id")).toStrictEqual([1]);
  });

  it("deletes the rows of records the deleted function marks", async () => {
    let things = [
      { id: 1, removed: false },
      { id: 2, removed: false },
      { id: 3, removed: false },
    ];

    server.use(http.get(`${API}/things`, () => HttpResponse.json(things)));

    const destination = memory();
    const tap = datatap({ destination });
    const api = rest({ baseUrl: API }).resource("things", {
      write: "merge",
      primaryKey: "id",
      deleted: (thing) => thing["removed"] === true,
    });

    await tap.run(api);

    things = [{ id: 2, removed: true }];

    const second = await tap.run(api);

    expect(columnValues(destination, "things", "id")).toStrictEqual([1, 3]);
    expect([second.resources[0]?.rowCount, second.resources[0]?.deletedCount]).toStrictEqual([
      0, 1,
    ]);
  });
});
