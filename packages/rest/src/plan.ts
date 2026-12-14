import type { CursorValue, Resource } from "@datatap/core";
import type { Effect, Layer } from "effect";

import type { RestClient } from "./client.ts";
import type { ResponseError } from "./errors.ts";
import type { JsonObject, RestRecord } from "./json.ts";
import type { ResolvedEndpoint } from "./records.ts";
import type { WindowPlan } from "./window.ts";

export interface PagedSource {
  readonly name: string;
  readonly baseUrl: string;
  readonly validate:
    | ((
        records: ReadonlyArray<JsonObject>,
        url: URL,
      ) => Effect.Effect<ReadonlyArray<RestRecord>, ResponseError>)
    | undefined;
  readonly keep: ((record: RestRecord) => boolean) | undefined;
  readonly credentialParam: string | undefined;
  readonly client: Layer.Layer<RestClient>;
}

export interface InvalidEndpoint {
  readonly kind: "invalid";
  readonly what: string;
  readonly message: string;
}

export interface ParentLink {
  readonly plan: PagedPlan;
  readonly include: ReadonlyArray<string>;
}

export interface PagedPlan extends PagedSource {
  readonly source?: "rest" | "graphql" | undefined;
  readonly parent: ParentLink | undefined;
  readonly concurrency: number;
  readonly window: WindowPlan | undefined;
  readonly endpointAt: (
    lastValue: CursorValue | undefined,
    parent: RestRecord | undefined,
  ) => ResolvedEndpoint | InvalidEndpoint;
}

const plans = new WeakMap<Resource, PagedPlan>();

export const registerPlan = (resource: Resource, plan: PagedPlan) => {
  plans.set(resource, plan);
};

export const planOf = (resource: Resource, source: "rest" | "graphql") => {
  const plan = plans.get(resource);

  return plan?.source === source ? plan : undefined;
};
