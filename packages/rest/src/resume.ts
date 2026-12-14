import { position } from "@datatap/core";
import { Effect, Schema } from "effect";

import { fetchProblem } from "./client.ts";
import { ResponseError } from "./errors.ts";
import type { PageRequest } from "./request.ts";

const POSITION_VERSION = 1;

export const DONE = "done";

const RequestMethod = Schema.Literals(["GET", "POST"]);

const GetRequest = Schema.Struct({ method: Schema.Literal("GET"), url: Schema.String });

const PostRequest = Schema.Struct({
  method: Schema.Literal("POST"),
  url: Schema.String,
  body: Schema.Record(Schema.String, Schema.Json),
});

const StoredRequest = Schema.Union([GetRequest, PostRequest]);

type StoredRequest = typeof StoredRequest.Type;

const Versioned = Schema.Struct({
  version: Schema.Literal(POSITION_VERSION),
  resource: Schema.String,
  resourceMethod: RequestMethod,
});

const StoredPosition = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ ...Versioned.fields, ...GetRequest.fields }),
    Schema.Struct({ ...Versioned.fields, ...PostRequest.fields }),
  ]),
);

const StoredWindows = Schema.fromJsonString(
  Schema.Struct({
    ...Versioned.fields,
    start: Schema.String,
    stepMs: Schema.Finite,
    end: Schema.String,
    doneBefore: Schema.String,
    windows: Schema.Record(Schema.String, Schema.Union([Schema.Literal(DONE), StoredRequest])),
  }),
);

export type WindowState = PageRequest | typeof DONE;

interface WindowSpec {
  readonly start: number;
  readonly stepMs: number;
}

interface ResumedWindows {
  readonly end: number;
  readonly doneBefore: number;
  readonly states: ReadonlyMap<string, WindowState>;
}

const withoutCredential = (url: URL, credentialParam: string | undefined) => {
  if (credentialParam === undefined || !url.searchParams.has(credentialParam)) {
    return url.href;
  }

  const stripped = new URL(url);

  stripped.searchParams.delete(credentialParam);

  return stripped.href;
};

const storedRequest = (
  request: PageRequest,
  credentialParam: string | undefined,
): StoredRequest => {
  const url = withoutCredential(request.url, credentialParam);

  return request.method === "POST"
    ? { method: "POST", url, body: request.body }
    : { method: "GET", url };
};

export const positionOfNext = (
  resource: string,
  resourceMethod: PageRequest["method"],
  request: PageRequest,
  credentialParam: string | undefined,
) =>
  position(
    JSON.stringify({
      version: POSITION_VERSION,
      resource,
      resourceMethod,
      ...storedRequest(request, credentialParam),
    }),
  );

const isoOf = (millis: number) => new Date(millis).toISOString();

export const positionOfWindows = (
  resource: string,
  resourceMethod: PageRequest["method"],
  window: WindowSpec,
  { end, doneBefore, states }: ResumedWindows,
  credentialParam: string | undefined,
) => {
  const windows: Record<string, typeof DONE | ReturnType<typeof storedRequest>> = {};

  for (const [key, state] of states) {
    windows[key] = state === DONE ? DONE : storedRequest(state, credentialParam);
  }

  return position(
    JSON.stringify({
      version: POSITION_VERSION,
      resource,
      resourceMethod,
      start: isoOf(window.start),
      stepMs: window.stepMs,
      end: isoOf(end),
      doneBefore: isoOf(doneBefore),
      windows,
    }),
  );
};

interface Resource {
  readonly name: string;
  readonly baseUrl: string;
}

const refusalOf = (resource: Resource, stored: string) => (detail: string) =>
  new ResponseError({
    url: resource.baseUrl,
    message: `Resource "${resource.name}" cannot resume from its stored position: ${detail}. Run with restart: true to start again from the last completed cursor.`,
    cause: stored,
  });

const canonicalInstant = (value: string) => {
  const parsed = Date.parse(value);

  return !Number.isNaN(parsed) && new Date(parsed).toISOString() === value ? parsed : undefined;
};

const checkedRequest = Effect.fnUntraced(function* (
  resource: Resource,
  refuse: (detail: string) => ResponseError,
  method: PageRequest["method"],
  decoded: StoredRequest,
) {
  if (method === "GET" && decoded.method !== "GET") {
    return yield* refuse(
      `it is a ${decoded.method} request but the resource sends ${method} requests`,
    );
  }

  if (!URL.canParse(decoded.url)) {
    return yield* refuse(`"${decoded.url}" is not a valid URL`);
  }

  const url = new URL(decoded.url);
  const problem = fetchProblem(url);

  if (problem !== undefined) {
    return yield* refuse(`its URL ${problem}`);
  }

  if (decoded.method === "POST" && url.origin !== new URL(resource.baseUrl).origin) {
    return yield* refuse(
      `its URL points to another origin (${url.origin}), so datatap will not send a POST body there`,
    );
  }

  const request: PageRequest =
    decoded.method === "POST"
      ? { method: "POST", url, body: decoded.body }
      : { method: "GET", url };

  return request;
});

export const requestAt = Effect.fnUntraced(function* (
  resource: Resource,
  method: PageRequest["method"],
  stored: string,
) {
  const refuse = refusalOf(resource, stored);
  const decoded = yield* Schema.decodeEffect(StoredPosition)(stored).pipe(
    Effect.mapError(() => refuse("it is not a position that datatap/rest wrote")),
  );

  if (decoded.resource !== resource.name) {
    return yield* refuse(
      `it was written by resource "${decoded.resource}", not "${resource.name}"`,
    );
  }

  if (decoded.resourceMethod !== method) {
    return yield* refuse(
      `it was written for ${decoded.resourceMethod} requests but the resource sends ${method} requests`,
    );
  }

  return yield* checkedRequest(resource, refuse, method, decoded);
});

export const windowsAt = Effect.fnUntraced(function* (
  resource: Resource,
  method: PageRequest["method"],
  window: WindowSpec,
  stored: string,
) {
  const refuse = refusalOf(resource, stored);
  const decoded = yield* Schema.decodeEffect(StoredWindows)(stored).pipe(
    Effect.mapError(() => refuse("it is not a window position that datatap/rest wrote")),
  );

  if (decoded.resource !== resource.name) {
    return yield* refuse(
      `it was written by resource "${decoded.resource}", not "${resource.name}"`,
    );
  }

  if (decoded.resourceMethod !== method) {
    return yield* refuse(
      `it was written for ${decoded.resourceMethod} requests but the resource sends ${method} requests`,
    );
  }

  const expectedStart = isoOf(window.start);

  if (decoded.start !== expectedStart || decoded.stepMs !== window.stepMs) {
    return yield* refuse("its window option changed");
  }

  const end = canonicalInstant(decoded.end);

  if (end === undefined || end <= window.start) {
    return yield* refuse(`"${decoded.end}" is not a valid end time`);
  }

  const doneBefore = canonicalInstant(decoded.doneBefore);

  if (
    doneBefore === undefined ||
    doneBefore < window.start ||
    doneBefore >= end ||
    (doneBefore - window.start) % window.stepMs !== 0
  ) {
    return yield* refuse(`"${decoded.doneBefore}" is not a valid window watermark`);
  }

  const entries = Object.entries(decoded.windows);

  if (doneBefore === window.start && entries.length === 0) {
    return yield* refuse("it has no started windows");
  }

  const states = new Map<string, WindowState>();

  for (const [key, state] of entries) {
    const at = canonicalInstant(key);

    if (
      at === undefined ||
      at < doneBefore ||
      at >= end ||
      (at - window.start) % window.stepMs !== 0
    ) {
      return yield* refuse(
        `its window "${key}" is not one of the windows of this resource, so its window option changed`,
      );
    }

    states.set(key, state === DONE ? DONE : yield* checkedRequest(resource, refuse, method, state));
  }

  const resumed: ResumedWindows = { end, doneBefore, states };

  return resumed;
});
