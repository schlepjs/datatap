import { resource as coreResource } from "@datatap/core";
import type { CursorValue, FieldPath, Resource, Writes } from "@datatap/core";
import { requireNumber, safeIntegerAtLeast } from "@datatap/core/internal";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Predicate, Stream } from "effect";

import { jsonSnapshot, pagedClient, validatorFor } from "./facade/shared.ts";
import type { JsonObject, RestRecord } from "./json.ts";
import { loadPages } from "./load.ts";
import type { Paginate, Paginator } from "./pagination.ts";
import { requireNonEmpty, validateOptions } from "./facade/options.ts";
import { fillPath, placeholdersOf } from "./parent.ts";
import { planOf, registerPlan } from "./plan.ts";
import type { PagedPlan, ParentLink } from "./plan.ts";
import { resolveEndpoint } from "./records.ts";
import type { RestEndpoint } from "./records.ts";
import type {
  ItemOf,
  RestOptions,
  RestResource,
  RestResourceOptions,
  RestSource,
} from "./types.ts";
import type { WindowOptions, WindowPlan } from "./window.ts";

type AnyResourceOptions = {
  readonly path?: string | undefined;
  readonly parent?: RestResource | undefined;
  readonly include?: ReadonlyArray<string> | undefined;
  readonly params?: Readonly<Record<string, string | number | boolean>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly dataPath?: string | undefined;
  readonly method?: string | undefined;
  readonly body?: unknown;
  readonly paginate?: Paginate | undefined;
  readonly schema?: StandardSchemaV1<unknown, object> | undefined;
  readonly filter?: ((record: RestRecord) => boolean) | undefined;
  readonly table?: string | undefined;
  readonly cursor?:
    | {
        readonly field: string;
        readonly param: string;
        readonly start?: CursorValue | undefined;
        readonly toParam?: ((value: CursorValue) => string) | undefined;
      }
    | undefined;
  readonly window?: WindowOptions | undefined;
} & Writes;

const toPaginator = (paginate: Paginate): Paginator =>
  typeof paginate === "string" ? { type: paginate } : paginate;

const parentLinkOf = (
  name: string,
  path: string,
  options: AnyResourceOptions,
): ParentLink | undefined => {
  const placeholders = placeholdersOf(path);
  const include = options.include ?? [];

  if (options.parent === undefined) {
    if (placeholders.length > 0) {
      throw new TypeError(
        `Resource "${name}" uses {${placeholders.join("}, {")}} in its path but has no parent. Add a parent resource or remove the placeholder.`,
      );
    }

    if (include.length > 0) {
      throw new TypeError(`Resource "${name}" includes parent fields but has no parent.`);
    }

    return undefined;
  }

  const plan = planOf(options.parent);

  if (plan === undefined) {
    throw new TypeError(
      `Resource "${name}" has a parent that rest().resource() did not create. Pass a resource from rest().resource() as the parent.`,
    );
  }

  if (placeholders.length === 0) {
    throw new TypeError(
      `Resource "${name}" has the parent "${plan.name}" but its path "${path}" has no {field} placeholder, so every parent record would fetch the same URL.`,
    );
  }

  return { plan, include };
};

const postBodyOf = (name: string, { method, body }: AnyResourceOptions): JsonObject | undefined => {
  if (method !== undefined && method !== "GET" && method !== "POST") {
    throw new TypeError(
      `Resource "${name}" has method ${JSON.stringify(method)}, but only "GET" and "POST" are supported.`,
    );
  }

  if (method !== "POST") {
    if (body !== undefined) {
      throw new TypeError(`Resource "${name}" has a body but its method is not "POST".`);
    }

    return undefined;
  }

  if (body === undefined) {
    return {};
  }

  const snapshot = jsonSnapshot(body);

  if (snapshot === undefined) {
    throw new TypeError(`Resource "${name}" has a body that is not a plain object of JSON values.`);
  }

  return snapshot;
};

const HOUR_MS = 3_600_000;

const DAY_MS = 24 * HOUR_MS;

const ISO_INSTANT =
  /^((\d{4})-(\d{2})-(\d{2}))T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

const parseIsoInstant = (value: string) => {
  const match = ISO_INSTANT.exec(value);

  if (match === null) {
    return undefined;
  }

  const calendar = new Date(0);

  calendar.setUTCFullYear(Number(match[2]), Number(match[3]) - 1, Number(match[4]));

  return calendar.toISOString().startsWith(`${match[1]}T`) ? Date.parse(value) : undefined;
};

const windowOf = (name: string, options: AnyResourceOptions): WindowPlan | undefined => {
  const { window, parent } = options;

  if (window === undefined) {
    return undefined;
  }

  if (parent !== undefined) {
    throw new TypeError(
      `Resource "${name}" has a window and a parent. A dependent resource fetches per parent record, so it cannot also be split into windows.`,
    );
  }

  requireNonEmpty(`Resource "${name}" window.from`, window.from);
  requireNonEmpty(`Resource "${name}" window.to`, window.to);

  if (window.from === window.to) {
    throw new TypeError(
      `Resource "${name}" window.from and window.to must name different parameters, got "${window.from}" for both.`,
    );
  }

  const start = Predicate.isDate(window.start)
    ? Number.isFinite(window.start.getTime())
      ? window.start.getTime()
      : undefined
    : Predicate.isString(window.start)
      ? parseIsoInstant(window.start)
      : undefined;

  if (start === undefined) {
    throw new TypeError(
      `Resource "${name}" window.start must be a valid date or ISO timestamp with a timezone, got ${String(window.start)}.`,
    );
  }

  const { days = 0, hours = 0 } = window.size;

  requireNumber(`Resource "${name}" window.size.days`, days, safeIntegerAtLeast(0));
  requireNumber(`Resource "${name}" window.size.hours`, hours, safeIntegerAtLeast(0));

  const stepMs = days * DAY_MS + hours * HOUR_MS;

  if (!(Number.isSafeInteger(stepMs) && stepMs > 0)) {
    throw new TypeError(`Resource "${name}" window.size must be at least one hour.`);
  }

  return {
    from: window.from,
    to: window.to,
    start,
    stepMs,
    toParam: window.toParam ?? ((instant) => instant.toISOString()),
  };
};

const endpointAtOf =
  (spec: RestEndpoint, path: string): PagedPlan["endpointAt"] =>
  (lastValue, parent) => {
    const filled = fillPath(path, parent);

    return filled.kind === "invalid"
      ? { kind: "invalid", what: `its path "${path}"`, message: filled.message }
      : resolveEndpoint(spec, filled.path, lastValue);
  };

export const rest = (options: RestOptions): RestSource => {
  validateOptions(options, "baseUrl");

  const client = pagedClient(options);

  function resource<
    const Name extends string,
    const Path extends string = Name,
    Item extends object = JsonObject,
    Parent extends RestResource | undefined = undefined,
    const Include extends ReadonlyArray<FieldPath<ItemOf<Parent>>> = [],
  >(
    name: Name,
    resourceOptions?: RestResourceOptions<Path, Item, Parent, Include>,
  ): RestResource<Name, Item>;
  function resource(name: string, resourceOptions: AnyResourceOptions = {}): Resource {
    const path = resourceOptions.path ?? name;
    const { cursor, schema } = resourceOptions;
    const spec: RestEndpoint = {
      baseUrl: options.baseUrl,
      params: resourceOptions.params ?? {},
      headers: { ...options.headers, ...resourceOptions.headers },
      dataPath: resourceOptions.dataPath,
      postBody: postBodyOf(name, resourceOptions),
      paginator: toPaginator(resourceOptions.paginate ?? options.paginate ?? "auto"),
      cursor: cursor === undefined ? undefined : { param: cursor.param, toParam: cursor.toParam },
    };
    const plan: PagedPlan = {
      name,
      baseUrl: options.baseUrl,
      endpointAt: endpointAtOf(spec, path),
      validate: schema === undefined ? undefined : validatorFor(name, schema),
      keep: resourceOptions.filter,
      parent: parentLinkOf(name, path, resourceOptions),
      credentialParam:
        options.auth?.type === "api-key" && options.auth.location === "query"
          ? options.auth.name
          : undefined,
      window: windowOf(name, resourceOptions),
      concurrency: options.concurrency ?? 1,
      client,
    };
    const writes: Writes = resourceOptions;
    const created = coreResource(name, {
      ...writes,
      table: resourceOptions.table,
      cursor: cursor === undefined ? undefined : { field: cursor.field, start: cursor.start },
      load: (context) => Stream.toAsyncIterable(loadPages(plan, context)),
    });

    registerPlan(created, plan);

    return created;
  }

  return { resource };
};
