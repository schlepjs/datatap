import { resource as coreResource } from "@datatap/core";
import type { CursorValue, FieldPath, Resource, Writes } from "@datatap/core";
import type { JsonObject, JsonValue } from "@datatap/rest";
import {
  jsonSnapshot,
  loadPages,
  pagedClient,
  registerPlan,
  requireNonEmpty,
  validateOptions,
  validatorFor,
} from "@datatap/rest/internal";
import type { PagedPlan, RestRecord } from "@datatap/rest/internal";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Stream } from "effect";

import { connectionReader } from "./connection.ts";
import { graphqlFailureOf } from "./failure.ts";
import { parentOf, parentVariablesOf } from "./parent.ts";
import type { ParentOptions } from "./parent.ts";
import type {
  GraphqlOptions,
  GraphqlResource,
  GraphqlResourceOptions,
  GraphqlSource,
  ItemOf,
} from "./types.ts";

type AnyResourceOptions = ParentOptions & {
  readonly query: string;
  readonly variables?: JsonObject | undefined;
  readonly dataPath?: string | undefined;
  readonly schema?: StandardSchemaV1<unknown, object> | undefined;
  readonly filter?: ((record: RestRecord) => boolean) | undefined;
  readonly table?: string | undefined;
  readonly cursor?:
    | {
        readonly field: string;
        readonly variable: string;
        readonly start?: CursorValue | undefined;
        readonly toVariable?: ((value: CursorValue) => JsonValue) | undefined;
      }
    | undefined;
} & Writes;

const PAGE_VARIABLE = "after";

const variablesOf = (name: string, variables: JsonObject | undefined) => {
  if (variables === undefined) {
    return {};
  }

  const snapshot = jsonSnapshot(variables);

  if (snapshot === undefined) {
    throw new TypeError(
      `Resource "${name}" has variables that are not a plain object of JSON values.`,
    );
  }

  return snapshot;
};

const reservedVariables = (
  variables: JsonObject,
  cursor: { readonly variable: string } | undefined,
) =>
  new Map<string, string>([
    ...Object.keys(variables).map((key) => [key, "which is also a key of variables"] as const),
    ...(cursor === undefined ? [] : ([[cursor.variable, "which is the cursor.variable"]] as const)),
    [PAGE_VARIABLE, "which datatap sets to the page cursor of the connection"],
  ]);

const validateCursor = (name: string, { variable }: { readonly variable: string }) => {
  requireNonEmpty(`Resource "${name}" cursor.variable`, variable);

  if (variable === PAGE_VARIABLE) {
    throw new TypeError(
      `Resource "${name}" cursor.variable must not be "${PAGE_VARIABLE}", which datatap sets to the page cursor of the connection.`,
    );
  }
};

export const graphql = (options: GraphqlOptions): GraphqlSource => {
  const restOptions = { ...options, baseUrl: options.url };

  validateOptions(restOptions, "url");

  const client = pagedClient(restOptions);

  function resource<
    const Name extends string,
    Item extends object = JsonObject,
    Parent extends GraphqlResource | undefined = undefined,
    const Include extends ReadonlyArray<FieldPath<ItemOf<Parent>>> = [],
  >(
    name: Name,
    resourceOptions: GraphqlResourceOptions<Item, Parent, Include>,
  ): GraphqlResource<Name, Item>;
  function resource(name: string, resourceOptions: AnyResourceOptions): Resource {
    const { query, cursor, schema, dataPath = name } = resourceOptions;

    requireNonEmpty(`Resource "${name}" query`, query);
    requireNonEmpty(`Resource "${name}" dataPath`, dataPath);

    if (cursor !== undefined) {
      validateCursor(name, cursor);
    }

    const variables = variablesOf(name, resourceOptions.variables);
    const { link, mapping } = parentOf(name, resourceOptions, reservedVariables(variables, cursor));
    const reader = connectionReader(dataPath);
    const variablesAt = (lastValue: CursorValue | undefined): JsonObject => {
      if (cursor === undefined || lastValue === undefined) {
        return variables;
      }

      return {
        ...variables,
        [cursor.variable]:
          cursor.toVariable === undefined ? lastValue : cursor.toVariable(lastValue),
      };
    };
    const plan: PagedPlan = {
      source: "graphql",
      name,
      baseUrl: options.url,
      validate: schema === undefined ? undefined : validatorFor(name, schema),
      keep: resourceOptions.filter,
      credentialParam:
        options.auth?.type === "api-key" && options.auth.location === "query"
          ? options.auth.name
          : undefined,
      client,
      parent: link,
      concurrency: options.concurrency ?? 1,
      window: undefined,
      endpointAt: (lastValue, parentRecord) => {
        const fromParent = parentVariablesOf(mapping, parentRecord);

        return fromParent.kind === "invalid"
          ? fromParent
          : {
              request: {
                method: "POST",
                url: new URL(options.url),
                body: { query, variables: { ...variablesAt(lastValue), ...fromParent.variables } },
              },
              headers: new Headers({ accept: "application/json", ...options.headers }),
              reader,
              failureOf: graphqlFailureOf,
            };
      },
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
