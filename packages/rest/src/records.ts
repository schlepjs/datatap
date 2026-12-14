import type { CursorValue } from "@datatap/core";
import { Effect, Option, Stream } from "effect";

import { RestClient } from "./client.ts";
import { PaginationError, ResponseError } from "./errors.ts";
import { selectRecords } from "./json.ts";
import type { JsonObject } from "./json.ts";
import { estimatedTotalOf, firstPage, nextPage } from "./pagination.ts";
import type { Paginator } from "./pagination.ts";
import type { BodyFailureOf, PageReader } from "./page.ts";
import { describeRequest, withParam } from "./request.ts";
import type { PageRequest } from "./request.ts";

const LEADING_SLASHES = /^\/+/;

export interface ResolvedEndpoint {
  readonly request: PageRequest;
  readonly headers: Headers;
  readonly reader: PageReader;
  readonly failureOf?: BodyFailureOf | undefined;
}

const restReader = (paginator: Paginator, dataPath: string | undefined): PageReader => ({
  first: (request) => firstPage(paginator, request),
  select: (body) => selectRecords(body, dataPath),
  next: (page) => nextPage(paginator, page),
  estimatedTotal: (page) => estimatedTotalOf(paginator, page),
});

const endpointHeaders = (spec: RestEndpoint) => {
  const headers = new Headers({ accept: "application/json", ...spec.headers });

  if (spec.postBody !== undefined) {
    headers.delete("content-type");
  }

  return headers;
};

interface CursorParam {
  readonly param: string;
  readonly toParam: ((value: CursorValue) => string) | undefined;
}

export interface RestEndpoint {
  readonly baseUrl: string;
  readonly params: Readonly<Record<string, string | number | boolean>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly dataPath: string | undefined;
  readonly postBody: JsonObject | undefined;
  readonly paginator: Paginator;
  readonly cursor: CursorParam | undefined;
}

export const resolveEndpoint = (
  spec: RestEndpoint,
  path: string,
  lastValue: CursorValue | undefined,
): ResolvedEndpoint => {
  const base = spec.baseUrl.endsWith("/") ? spec.baseUrl : `${spec.baseUrl}/`;
  const url = new URL(path.replace(LEADING_SLASHES, ""), base);
  const { cursor } = spec;

  for (const [name, value] of Object.entries(spec.params)) {
    url.searchParams.set(name, String(value));
  }

  const request: PageRequest =
    spec.postBody === undefined
      ? { method: "GET", url }
      : { method: "POST", url, body: spec.postBody };

  return {
    request:
      cursor !== undefined && lastValue !== undefined
        ? withParam(
            request,
            cursor.param,
            cursor.toParam === undefined ? lastValue : cursor.toParam(lastValue),
          )
        : request,
    headers: endpointHeaders(spec),
    reader: restReader(spec.paginator, spec.dataPath),
  };
};

export interface RecordPage {
  readonly records: ReadonlyArray<JsonObject>;
  readonly url: URL;
  readonly next: PageRequest | undefined;
}

export const streamPages = (
  endpoint: ResolvedEndpoint,
  resumeAt: PageRequest | undefined,
  signal: AbortSignal,
  setEstimatedTotal: ((count: number) => void) | undefined,
) =>
  Stream.suspend(() => {
    const visited = new Set<string>();

    const fetchPage = Effect.fnUntraced(function* (request: PageRequest) {
      const client = yield* RestClient;
      const { url } = request;

      visited.add(describeRequest(request));

      const response = yield* client.get({
        request,
        headers: endpoint.headers,
        signal,
        failureOf: endpoint.failureOf,
      });

      if (response.request !== request) {
        visited.add(describeRequest(response.request));
      }

      const selection = endpoint.reader.select(response.body);

      if (selection.kind === "invalid") {
        return yield* new ResponseError({
          url: url.href,
          message: `${request.method} ${url.href}: ${selection.message}`,
          cause: response.body,
        });
      }

      const page = {
        request: response.request,
        headers: response.headers,
        body: response.body,
        recordCount: selection.records.length,
      };
      const next = endpoint.reader.next(page);
      const estimatedTotal = endpoint.reader.estimatedTotal(page);

      if (estimatedTotal !== undefined) {
        setEstimatedTotal?.(estimatedTotal);
      }

      if (next.kind === "invalid") {
        return yield* new PaginationError({
          url: url.href,
          message: `${request.method} ${url.href}: ${next.message}`,
        });
      }

      if (next.kind === "next" && visited.has(describeRequest(next.request))) {
        return yield* new PaginationError({
          url: url.href,
          message: `The paginator asked for ${describeRequest(next.request)} again after ${describeRequest(response.request)}, which would never end.`,
        });
      }

      const pages: ReadonlyArray<RecordPage> = [
        {
          records: selection.records,
          url,
          next: next.kind === "next" ? next.request : undefined,
        },
      ];
      const result = [
        pages,
        next.kind === "next" ? Option.some(next.request) : Option.none<PageRequest>(),
      ] as const;

      return result;
    });

    return Stream.paginate(resumeAt ?? endpoint.reader.first(endpoint.request), fetchPage);
  });
