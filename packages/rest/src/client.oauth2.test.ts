import { datatap, memory, RunError } from "@datatap/core";
import { http, HttpResponse } from "msw/http";
import { describe, expect, it } from "vite-plus/test";

import { oauth2ClientCredentials } from "./auth.ts";
import { listenDuringTests, server } from "./msw.test-utils.ts";
import { API, issuing, TOKEN_URL, tokenEndpoint } from "./oauth2.test-utils.ts";
import { rest } from "./rest.ts";

listenDuringTests();

type Fetch = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

const auth = oauth2ClientCredentials({ tokenUrl: TOKEN_URL, clientId: "id", clientSecret: "s" });

const runWith = (fetch: Fetch, signal?: AbortSignal) =>
  datatap({ destination: memory() }).run(
    rest({ baseUrl: API, auth, fetch, retry: { baseDelayMs: 0, maxRetries: 2 } }).resource(
      "things",
    ),
    { signal },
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

const failingBody = () =>
  new ReadableStream({
    start: (controller) => {
      controller.error(new Error("connection lost"));
    },
  });

describe("a token request that fails below HTTP", () => {
  it("is retried as a transient failure, then reported with its URL", async () => {
    let tokenCalls = 0;

    const error = await runErrorOf(
      runWith(() => {
        tokenCalls += 1;

        return Promise.reject(new Error("no route"));
      }),
    );

    expect([error.kind, error.message, tokenCalls]).toStrictEqual([
      "transient",
      `Resource "things" failed: POST ${TOKEN_URL} failed: no route`,
      3,
    ]);
  });

  it("is retried when its body cannot be read, then reports the read", async () => {
    let tokenCalls = 0;

    const error = await runErrorOf(
      runWith(() => {
        tokenCalls += 1;

        return Promise.resolve(new Response(failingBody(), { status: 200 }));
      }),
    );

    expect(error.message).toBe(
      `Resource "things" failed: POST ${TOKEN_URL} failed while reading the body: connection lost`,
    );
    expect([error.kind, tokenCalls]).toStrictEqual(["transient", 3]);
  });

  it("is aborted when the run is aborted", async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();

    const run = runErrorOf(
      runWith(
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
});

describe("a 401 from another origin", () => {
  it("is not the token's business: no refetch, no resend", async () => {
    const token = tokenEndpoint(issuing(3600));
    const cdn: Array<string | null> = [];

    server.resetHandlers(
      token.handler,
      http.get(
        `${API}/things`,
        () =>
          new HttpResponse(null, {
            status: 307,
            headers: { location: "https://cdn.example.net/things" },
          }),
      ),
      http.get("https://cdn.example.net/things", ({ request }) => {
        cdn.push(request.headers.get("authorization"));

        return new HttpResponse(null, { status: 401 });
      }),
    );

    const error = await runErrorOf(
      datatap({ destination: memory() }).run(
        rest({ baseUrl: API, auth, retry: { maxRetries: 0 } }).resource("things"),
      ),
    );

    expect({ kind: error.kind, tokenCalls: token.calls.length, cdn }).toStrictEqual({
      kind: "auth",
      tokenCalls: 1,
      cdn: [null],
    });
  });
});
