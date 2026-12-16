import { isRetryableKind } from "@datatap/core";
import { Clock, Context, Duration, Effect, Layer, Predicate, Ref, Schedule, Schema } from "effect";

import { authorize } from "./auth.ts";
import type { Auth } from "./auth.ts";
import { HttpError, RequestError, ResponseError } from "./errors.ts";
import type { BodyFailureOf } from "./page.ts";
import type { JsonValue } from "./json.ts";
import { redact, TokenResponse, tokenFailureOf, tokenRequestOf } from "./oauth2.ts";
import type { ClientCredentials } from "./oauth2.ts";
import { followRedirect } from "./request.ts";
import type { PageRequest } from "./request.ts";
import { failureOfResponse, nextSlot, retryAfterMillis } from "./timing.ts";
import { accessToken, discardToken } from "./token-cache.ts";
import type { TokenCache } from "./token-cache.ts";
import type { RestOptions } from "./types.ts";

export interface RestRequest {
  readonly request: PageRequest;
  readonly headers: Headers;
  readonly signal: AbortSignal;
  readonly failureOf?: BodyFailureOf | undefined;
}

export interface RestResponse {
  readonly request: PageRequest;
  readonly headers: Headers;
  readonly body: JsonValue;
}

type FetchError = RequestError | HttpError | ResponseError;

const DEFAULT_RETRY = { maxRetries: 5, baseDelayMs: 500, maxDelayMs: 60_000 };

const EXCERPT_LENGTH = 200;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const MAX_REDIRECTS = 20;

const decodeJsonText = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));

const encodeBody = (body: JsonValue) => JSON.stringify(body);

const describe = (cause: unknown) => (Predicate.isError(cause) ? cause.message : String(cause));

const excerptOfText = (text: string, secrets: ReadonlyArray<string>) =>
  text === "" ? "" : `: ${redact(text, secrets).slice(0, EXCERPT_LENGTH)}`;

const excerptOf = (response: Response, secrets: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: () => response.text(),
    catch: describe,
  }).pipe(
    Effect.map((text) => excerptOfText(text, secrets)),
    Effect.orElseSucceed(() => ""),
  );

const discardBody = (response: Response, url: URL | string) =>
  Effect.tryPromise({
    try: () => response.body?.cancel() ?? Promise.resolve(),
    catch: describe,
  }).pipe(
    Effect.ignore({
      log: "Warn",
      message: `Discarding the response body from ${String(url)} failed`,
    }),
  );

export const fetchProblem = (url: URL) => {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "is not an http or https URL";
  }

  return url.username === "" && url.password === ""
    ? undefined
    : "includes a user name or password, which fetch refuses";
};

export const redacted = (url: URL) => {
  const shown = new URL(url);

  shown.username = "";
  shown.password = "";

  return shown.href;
};

const isRetryable = (request: RestRequest) => (error: FetchError) =>
  !request.signal.aborted && isRetryableKind(error.kind);

const secretsOf = (auth: Auth | undefined): ReadonlyArray<string> => {
  switch (auth?.type) {
    case "bearer": {
      return [auth.token];
    }
    case "api-key": {
      return [auth.value];
    }
    case "basic": {
      return [auth.password];
    }
    case "oauth2-client-credentials": {
      return [auth.clientSecret];
    }
    case undefined: {
      return [];
    }
  }
};

export class RestClient extends Context.Service<
  RestClient,
  { readonly get: (request: RestRequest) => Effect.Effect<RestResponse, FetchError> }
>()("@datatap/rest/client/RestClient") {
  static readonly layer = (
    options: RestOptions,
    nextAllowedAt: Ref.Ref<number>,
    tokens: TokenCache<FetchError>,
  ) =>
    Layer.sync(RestClient, () => {
      const fetchImpl = options.fetch ?? globalThis.fetch;
      const origin = new URL(options.baseUrl).origin;
      const clientSecrets = secretsOf(options.auth).filter((secret) => secret !== "");
      const retry = {
        maxRetries: options.retry?.maxRetries ?? DEFAULT_RETRY.maxRetries,
        baseDelayMs: options.retry?.baseDelayMs ?? DEFAULT_RETRY.baseDelayMs,
        maxDelayMs: options.retry?.maxDelayMs ?? DEFAULT_RETRY.maxDelayMs,
      };
      const maxDelay = Duration.millis(retry.maxDelayMs);
      const interval = 1000 / (options.requestsPerSecond ?? Number.POSITIVE_INFINITY);

      const throttle = Effect.fnUntraced(function* () {
        const now = yield* Clock.currentTimeMillis;
        const wait = yield* Ref.modify(nextAllowedAt, (at) => {
          const slot = nextSlot(at, now, interval);

          return [slot.wait, slot.nextAllowedAt] as const;
        });

        if (wait > 0) {
          yield* Effect.sleep(Duration.millis(wait));
        }
      });

      const schedule = Schedule.exponential(Duration.millis(retry.baseDelayMs)).pipe(
        Schedule.jittered,
        Schedule.setInputType<FetchError>(),
        Schedule.modifyDelay(({ input, duration }) => {
          const retryAfter = input._tag === "HttpError" ? input.retryAfterMs : undefined;

          return Effect.succeed(
            Duration.min(
              retryAfter === undefined ? duration : Duration.millis(retryAfter),
              maxDelay,
            ),
          );
        }),
      );

      const grantOf = Effect.fnUntraced(function* (auth: ClientCredentials, signal: AbortSignal) {
        const url = auth.tokenUrl;
        const { headers, body } = tokenRequestOf(auth);
        const response = yield* Effect.tryPromise({
          try: (interrupt) =>
            fetchImpl(url, {
              method: "POST",
              headers,
              body,
              redirect: "manual",
              signal: AbortSignal.any([interrupt, signal]),
            }),
          catch: (cause) =>
            new RequestError({
              url,
              message: `POST ${url} failed: ${describe(cause)}`,
              cause,
            }),
        });

        if (response.status >= 300 && response.status < 400) {
          yield* discardBody(response, url);

          return yield* new ResponseError({
            url,
            message: `POST ${url} returned ${response.status}, but a token endpoint must not redirect.`,
            cause: undefined,
          });
        }

        if (!response.ok) {
          const now = yield* Clock.currentTimeMillis;

          yield* discardBody(response, url);

          return yield* new HttpError({
            url,
            status: response.status,
            message: `POST ${url} returned ${response.status} ${redact(response.statusText, clientSecrets)}`,
            retryAfterMs: retryAfterMillis(response.headers.get("retry-after"), now),
            ...tokenFailureOf(response.status, response.headers),
          });
        }

        const text = yield* Effect.tryPromise({
          try: () => response.text(),
          catch: (cause) =>
            new RequestError({
              url,
              message: `POST ${url} failed while reading the body: ${describe(cause)}`,
              cause,
            }),
        });
        const token = yield* Schema.decodeEffect(TokenResponse)(text).pipe(
          Effect.mapError(
            () =>
              new ResponseError({
                url,
                message: `POST ${url} did not return a JSON object with an access_token of visible ASCII characters and an optional non-negative expires_in.`,
                cause: undefined,
              }),
          ),
        );

        return { token: token.access_token, expiresIn: token.expires_in };
      });

      const credentialsFor = Effect.fnUntraced(function* (url: URL, signal: AbortSignal) {
        const { auth } = options;

        if (auth?.type !== "oauth2-client-credentials") {
          return { auth, token: undefined };
        }

        if (url.origin !== origin) {
          return { auth: undefined, token: undefined };
        }

        const grant = grantOf(auth, signal).pipe(
          Effect.catchIf(
            () => signal.aborted,
            () => Effect.interrupt,
          ),
        );
        const token = yield* accessToken(tokens, grant);

        return { auth: { type: "bearer", token } as const, token };
      });

      const attempt = Effect.fnUntraced(function* (request: RestRequest) {
        const first = request.request;
        const href = first.url.href;
        const secrets = [...clientSecrets];

        const sendOnce = Effect.fnUntraced(function* (current: PageRequest) {
          const credentials = yield* credentialsFor(current.url, request.signal);

          yield* throttle();

          const target = authorize(credentials.auth, origin, current.url, request.headers);

          if (credentials.token !== undefined) {
            secrets.push(credentials.token);
          }

          if (current.method === "POST") {
            target.headers.set("content-type", "application/json");
          }

          const response = yield* Effect.tryPromise({
            try: (interrupt) =>
              fetchImpl(target.url, {
                method: current.method,
                headers: target.headers,
                body: current.method === "POST" ? encodeBody(current.body) : null,
                redirect: "manual",
                signal: AbortSignal.any([interrupt, request.signal]),
              }),
            catch: (cause) =>
              new RequestError({
                url: href,
                message: `${current.method} ${current.url.href} failed: ${describe(cause)}`,
                cause,
              }),
          });

          return { response, token: credentials.token };
        });

        const send = Effect.fnUntraced(function* (current: PageRequest) {
          const sent = yield* sendOnce(current);

          if (sent.response.status !== 401 || sent.token === undefined) {
            return sent.response;
          }

          yield* discardBody(sent.response, current.url);
          yield* discardToken(tokens, sent.token);

          return (yield* sendOnce(current)).response;
        });

        let current = first;
        let response = yield* send(current);

        for (let redirects = 0; REDIRECT_STATUSES.has(response.status); redirects += 1) {
          const location = response.headers.get("location");

          if (redirects === MAX_REDIRECTS) {
            return yield* new ResponseError({
              url: href,
              message: `${first.method} ${href} redirected more than ${MAX_REDIRECTS} times.`,
              cause: location,
            });
          }

          if (location === null || !URL.canParse(location, current.url)) {
            return yield* new ResponseError({
              url: href,
              message: `${current.method} ${current.url.href} returned ${response.status} without a valid Location header.`,
              cause: location,
            });
          }

          const target = new URL(location, current.url);
          const problem = fetchProblem(target);

          if (problem !== undefined) {
            return yield* new ResponseError({
              url: href,
              message: `${current.method} ${current.url.href} returned ${response.status} with a Location that ${problem}: ${redacted(target)}`,
              cause: undefined,
            });
          }

          const next = followRedirect(current, response.status, target);

          if (next.method === "POST" && target.origin !== current.url.origin) {
            return yield* new ResponseError({
              url: href,
              message: `POST ${current.url.href} returned ${response.status} with a Location on another origin, ${redacted(target)}, and datatap does not send a POST body from ${current.url.origin} to another origin.`,
              cause: undefined,
            });
          }

          yield* discardBody(response, current.url.href);
          current = next;
          response = yield* send(current);
        }

        if (!response.ok) {
          const now = yield* Clock.currentTimeMillis;
          const excerpt = yield* excerptOf(response, secrets);

          return yield* new HttpError({
            url: href,
            status: response.status,
            message: `${first.method} ${href} returned ${response.status} ${redact(response.statusText, secrets)}${excerpt}`,
            retryAfterMs: retryAfterMillis(response.headers.get("retry-after"), now),
            ...failureOfResponse(response.status, response.headers),
          });
        }

        const text = yield* Effect.tryPromise({
          try: () => response.text(),
          catch: (cause) =>
            new RequestError({
              url: href,
              message: `${first.method} ${href} failed while reading the body: ${describe(cause)}`,
              cause,
            }),
        });
        const body = yield* decodeJsonText(text).pipe(
          Effect.mapError(
            (cause) =>
              new ResponseError({
                url: href,
                message: `${first.method} ${href} did not return valid JSON.`,
                cause,
              }),
          ),
        );
        const failure = request.failureOf?.(response.headers, body);

        if (failure !== undefined) {
          const now = yield* Clock.currentTimeMillis;

          return yield* new HttpError({
            url: href,
            status: response.status,
            message: `${first.method} ${href} returned ${response.status} ${redact(response.statusText, secrets)}${excerptOfText(failure.message, secrets)}`,
            retryAfterMs: retryAfterMillis(response.headers.get("retry-after"), now),
            kind: failure.kind,
            hint: failure.hint,
          });
        }

        const result: RestResponse = { request: current, headers: response.headers, body };

        return result;
      });

      const get = Effect.fn("RestClient.get")(function* (request: RestRequest) {
        yield* Effect.annotateCurrentSpan({
          method: request.request.method,
          url: request.request.url.href,
        });

        return yield* attempt(request).pipe(
          Effect.retry({ schedule, times: retry.maxRetries, while: isRetryable(request) }),
        );
      });

      return RestClient.of({ get });
    });
}
