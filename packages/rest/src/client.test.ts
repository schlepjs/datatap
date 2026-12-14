import { datatap, memory, RunError } from "@datatap/core";
import { http, HttpResponse } from "msw/http";
import { describe, expect, it } from "vite-plus/test";

import { listenDuringTests, server } from "./msw.test-utils.ts";
import { rest } from "./rest.ts";

listenDuringTests();

const API = "https://api.example.com";

const runOnce = (options: { readonly maxRetries?: number } = {}) =>
  datatap({ destination: memory() }).run(
    rest({ baseUrl: API, retry: { baseDelayMs: 0, maxRetries: options.maxRetries ?? 3 } }).resource(
      "things",
    ),
  );

const runErrorOf = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => undefined,
    (error_: unknown) => error_,
  );

  if (!(error instanceof RunError)) {
    throw new Error(`Expected a RunError, got ${String(error)}`);
  }

  return error;
};

const respondInOrder = (responses: ReadonlyArray<() => Response>) => {
  let calls = 0;

  server.use(
    http.get(`${API}/things`, () => {
      const respond =
        responses[Math.min(calls, responses.length - 1)] ?? (() => HttpResponse.json([]));

      calls += 1;

      return respond();
    }),
  );

  return () => calls;
};

describe("retries", () => {
  it("retries server errors and succeeds", async () => {
    const calls = respondInOrder([
      () => new HttpResponse(null, { status: 503 }),
      () => new HttpResponse(null, { status: 502 }),
      () => HttpResponse.json([{ id: 1 }]),
    ]);

    const result = await runOnce();

    expect(result.resources[0]?.rowCount).toBe(1);
    expect(calls()).toBe(3);
  });

  it("retries rate limits that carry Retry-After", async () => {
    const calls = respondInOrder([
      () => new HttpResponse(null, { status: 429, headers: { "retry-after": "0" } }),
      () => HttpResponse.json([{ id: 1 }]),
    ]);

    await runOnce();

    expect(calls()).toBe(2);
  });

  it("fails at once on client errors, quoting the response", async () => {
    const calls = respondInOrder([
      () => HttpResponse.json({ error: "not found" }, { status: 404 }),
    ]);

    const error = await runErrorOf(runOnce());

    expect(error.message).toBe(
      `Resource "things" failed: GET ${API}/things returned 404 Not Found: {"error":"not found"}`,
    );
    expect(error.cause).toMatchObject({ _tag: "ExtractError", resource: "things" });
    expect([error.kind, error.retryable]).toStrictEqual(["data", false]);
    expect(calls()).toBe(1);
  });

  it("waits for Retry-After, capped at maxDelayMs, instead of the backoff", async () => {
    const calls = respondInOrder([
      () => new HttpResponse(null, { status: 429, headers: { "retry-after": "3600" } }),
      () => HttpResponse.json([{ id: 1 }]),
    ]);
    const maxDelayMs = 100;
    const startedAt = Date.now();

    await datatap({ destination: memory() }).run(
      rest({ baseUrl: API, retry: { baseDelayMs: 0, maxDelayMs } }).resource("things"),
    );

    expect(calls()).toBe(2);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(maxDelayMs);
  });

  it.each([
    ["at most 200 characters of", "x".repeat(300), `: ${"x".repeat(200)}`],
    ["nothing from", "", ""],
  ])("quotes %s an error response body", async (_quote, body, quoted) => {
    respondInOrder([() => new HttpResponse(body, { status: 400 })]);

    const error = await runErrorOf(runOnce());

    expect(error.message).toBe(
      `Resource "things" failed: GET ${API}/things returned 400 Bad Request${quoted}`,
    );
  });

  it("fails at once on rejected credentials, as a non-retryable auth error", async () => {
    const calls = respondInOrder([() => new HttpResponse("bad token", { status: 401 })]);

    const error = await runErrorOf(runOnce());

    expect([error.kind, error.retryable, error.hint]).toStrictEqual([
      "auth",
      false,
      "Check the credentials in the auth option of rest().",
    ]);
    expect(calls()).toBe(1);
  });

  it("gives up after the configured number of retries", async () => {
    const calls = respondInOrder([() => new HttpResponse("down", { status: 500 })]);

    const error = await runErrorOf(runOnce({ maxRetries: 2 }));

    expect(error.message).toBe(
      `Resource "things" failed: GET ${API}/things returned 500 Internal Server Error: down`,
    );
    expect([error.kind, error.retryable]).toStrictEqual(["transient", true]);
    expect(calls()).toBe(3);
  });

  it("keeps the default retry limit when maxRetries is explicitly undefined", async () => {
    const calls = respondInOrder([() => new HttpResponse(null, { status: 503 })]);

    await expect(
      datatap({ destination: memory() }).run(
        rest({ baseUrl: API, retry: { baseDelayMs: 0, maxRetries: undefined } }).resource("things"),
      ),
    ).rejects.toMatchObject({ _tag: "RunError", cause: { _tag: "ExtractError" } });
    expect(calls()).toBe(6);
  });

  it("retries network failures", async () => {
    const calls = respondInOrder([
      () => HttpResponse.error(),
      () => HttpResponse.json([{ id: 1 }]),
    ]);

    await runOnce();

    expect(calls()).toBe(2);
  });
});

const runWithFetch = (
  fetch: (url: string | URL | Request, init?: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
) =>
  datatap({ destination: memory() }).run(
    rest({ baseUrl: API, fetch, retry: { baseDelayMs: 0, maxRetries: 2 } }).resource("things"),
    { signal },
  );

const failingBody = () =>
  new ReadableStream({
    start: (controller) => {
      controller.error(new Error("connection lost"));
    },
  });

describe("unreadable bodies", () => {
  it("quotes nothing when an error response body cannot be read", async () => {
    const error = await runErrorOf(
      runWithFetch(() =>
        Promise.resolve(new Response(failingBody(), { status: 400, statusText: "Bad Request" })),
      ),
    );

    expect(error.message).toBe(
      `Resource "things" failed: GET ${API}/things returned 400 Bad Request`,
    );
  });

  it("retries a success response whose body cannot be read, then reports the read", async () => {
    let calls = 0;

    const error = await runErrorOf(
      runWithFetch(() => {
        calls += 1;

        return Promise.resolve(new Response(failingBody(), { status: 200 }));
      }),
    );

    expect(error.message).toContain(`GET ${API}/things failed while reading the body: `);
    expect([error.kind, calls]).toStrictEqual(["transient", 3]);
  });
});

describe("cancellation", () => {
  it("aborts the request in flight when the run is aborted", async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();

    const run = runErrorOf(
      runWithFetch(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted.resolve();
              reject(new Error("aborted"));
            });
            started.resolve();
          }),
        controller.signal,
      ),
    );

    await started.promise;
    controller.abort();
    await aborted.promise;

    expect((await run).message).toBe("The run was cancelled.");
  });

  it("does not retry once the run is aborted", async () => {
    const controller = new AbortController();
    let calls = 0;

    await runErrorOf(
      runWithFetch(() => {
        calls += 1;
        controller.abort();

        return Promise.resolve(new Response(null, { status: 503 }));
      }, controller.signal),
    );

    expect(calls).toBe(1);
  });
});

describe("progress", () => {
  it("reports the total an offset paginator reads from the response", async () => {
    const totals: Array<number | undefined> = [];

    server.use(
      http.get(`${API}/things`, ({ request }) => {
        const offset = Number(new URL(request.url).searchParams.get("offset"));

        return HttpResponse.json({
          total: 3,
          items: offset === 0 ? [{ id: 1 }, { id: 2 }] : [{ id: 3 }],
        });
      }),
    );

    await datatap({ destination: memory(), batchSize: 2 }).run(
      rest({ baseUrl: API }).resource("things", {
        path: "things",
        dataPath: "items",
        paginate: { type: "offset", limit: 2, totalPath: "total" },
      }),
      {
        onProgress: (event) => {
          if (event.kind === "batch-loaded") {
            totals.push(event.estimatedTotal);
          }
        },
      },
    );

    expect(totals).toStrictEqual([3, 3]);
  });
});

describe("response problems", () => {
  it("stops a paginator that would loop forever", async () => {
    respondInOrder([() => HttpResponse.json({ items: [{ id: 1 }], next: `${API}/things` })]);

    await expect(runOnce()).rejects.toMatchObject({
      message: `Resource "things" failed: The paginator asked for ${API}/things again after ${API}/things, which would never end.`,
    });
  });

  it("retries 403 rate-limit responses and fails after retries with rate-limit kind", async () => {
    const calls = respondInOrder([
      () => new HttpResponse(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
      () => new HttpResponse(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
      () => new HttpResponse(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
      () => new HttpResponse(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    ]);

    const error = await runErrorOf(runOnce());

    expect([error.kind, error.retryable, calls()]).toStrictEqual(["rate-limit", true, 4]);
  });
});

const redirect = (location: string, status = 302) =>
  new HttpResponse(null, { status, headers: { location } });

describe("redirects", () => {
  it("discards the body of a redirect response before following it", async () => {
    const discarded = Promise.withResolvers<void>();
    const body = new ReadableStream({
      cancel: () => {
        discarded.resolve();
      },
    });
    let calls = 0;

    const result = await runWithFetch(() => {
      calls += 1;

      return Promise.resolve(
        calls === 1
          ? new Response(body, { status: 302, headers: { location: "/elsewhere" } })
          : Response.json([{ id: 1 }]),
      );
    });

    await discarded.promise;
    expect(result.resources[0]?.rowCount).toBe(1);
  });

  it("fails as a data error, without retrying, after 20 redirects", async () => {
    let calls = 0;

    server.use(
      http.get(`${API}/things`, () => {
        calls += 1;

        return redirect(`${API}/things`);
      }),
    );

    const error = await runErrorOf(runOnce());

    expect(error.message).toBe(
      `Resource "things" failed: GET ${API}/things redirected more than 20 times.`,
    );
    expect([error.kind, error.retryable, calls]).toStrictEqual(["data", false, 21]);
  });

  it("fails as a data error on a redirect without a Location header", async () => {
    respondInOrder([() => new HttpResponse(null, { status: 303 })]);

    const error = await runErrorOf(runOnce());

    expect(error.message).toBe(
      `Resource "things" failed: GET ${API}/things returned 303 without a valid Location header.`,
    );
    expect([error.kind, error.retryable]).toStrictEqual(["data", false]);
  });
});

const runWith = (options: { readonly dataPath?: string; readonly cursorPath?: string }) =>
  datatap({ destination: memory() }).run(
    rest({ baseUrl: API }).resource("things", {
      dataPath: options.dataPath,
      paginate:
        options.cursorPath === undefined
          ? "single-page"
          : { type: "cursor", path: options.cursorPath, param: "after" },
    }),
  );

describe("record and pagination problems", () => {
  it("names the dataPath when records are not where it points", async () => {
    server.use(http.get(`${API}/things`, () => HttpResponse.json({ data: "nope" })));

    await expect(runWith({ dataPath: "data" })).rejects.toMatchObject({
      message: `Resource "things" failed: GET ${API}/things: The response at "data" is not an object or an array.`,
    });
  });

  it("names the cursor path when the cursor cannot be used", async () => {
    server.use(
      http.get(`${API}/things`, () => HttpResponse.json({ items: [{ id: 1 }], cursor: { a: 1 } })),
    );

    await expect(runWith({ cursorPath: "cursor" })).rejects.toMatchObject({
      message: `Resource "things" failed: GET ${API}/things: The cursor at "cursor" is not a string or number.`,
    });
  });
});

describe("configuration", () => {
  it("rejects a relative baseUrl up front", () => {
    expect(() => rest({ baseUrl: "/relative" })).toThrow(
      'baseUrl must be an absolute URL, got "/relative".',
    );
  });

  it("spaces requests across every resource of one API when a rate is set", async () => {
    server.use(
      http.get(`${API}/things`, () => HttpResponse.json([{ id: 1 }])),
      http.get(`${API}/others`, () => HttpResponse.json([{ id: 2 }])),
    );

    const requestsPerSecond = 10;
    const startedAt = Date.now();

    const api = rest({ baseUrl: API, requestsPerSecond });
    const result = await datatap({ destination: memory() }).run([
      api.resource("things"),
      api.resource("others"),
    ]);

    expect(result.resources.map(({ rowCount }) => rowCount)).toStrictEqual([1, 1]);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1000 / requestsPerSecond);
  });
});
