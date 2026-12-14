import type { JsonObject, JsonValue } from "@datatap/rest";
import { isJsonObject } from "@datatap/rest/internal";
import type { NextPage, Page, PageReader, Selection } from "@datatap/rest/internal";

type Shape =
  | { readonly kind: "empty" }
  | { readonly kind: "list"; readonly items: ReadonlyArray<JsonValue> }
  | {
      readonly kind: "nodes";
      readonly items: ReadonlyArray<JsonValue>;
      readonly pageInfo: JsonValue | undefined;
      readonly totalCount: number | undefined;
    }
  | {
      readonly kind: "edges";
      readonly items: ReadonlyArray<JsonValue>;
      readonly pageInfo: JsonValue | undefined;
      readonly totalCount: number | undefined;
    }
  | { readonly kind: "unselected" }
  | { readonly kind: "single"; readonly object: JsonObject }
  | { readonly kind: "scalar" };

const DECLARES_AFTER = /\$after\b/;

const readSegments = (value: JsonValue, segments: ReadonlyArray<string>): JsonValue | undefined => {
  let current: JsonValue | undefined = value;

  for (const segment of segments) {
    if (!isJsonObject(current) || !Object.hasOwn(current, segment)) {
      return undefined;
    }

    current = current[segment];
  }

  return current;
};

const totalCountOf = (value: JsonValue | undefined): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const classify = (body: JsonValue, segments: ReadonlyArray<string>): Shape => {
  const value = readSegments(body, segments);

  if (value === undefined || value === null) {
    return { kind: "empty" };
  }

  if (Array.isArray(value)) {
    return { kind: "list", items: value };
  }

  if (!isJsonObject(value)) {
    return { kind: "scalar" };
  }

  const { nodes, edges, pageInfo, totalCount } = value;

  if (Array.isArray(nodes)) {
    return { kind: "nodes", items: nodes, pageInfo, totalCount: totalCountOf(totalCount) };
  }

  if (Array.isArray(edges)) {
    return { kind: "edges", items: edges, pageInfo, totalCount: totalCountOf(totalCount) };
  }

  return Object.hasOwn(value, "pageInfo")
    ? { kind: "unselected" }
    : { kind: "single", object: value };
};

const NO_VARIABLES: JsonObject = {};

const invalid = (message: string) => ({ kind: "invalid", message }) as const;

const isJsonArray = (value: JsonValue): value is ReadonlyArray<JsonValue> => Array.isArray(value);

const hasMoreBeneath = (value: JsonValue): boolean => {
  if (isJsonArray(value)) {
    for (const item of value) {
      if (hasMoreBeneath(item)) {
        return true;
      }
    }

    return false;
  }

  if (!isJsonObject(value)) {
    return false;
  }

  const pageInfo = value["pageInfo"];

  if (isJsonObject(pageInfo) && pageInfo["hasNextPage"] === true) {
    return true;
  }

  for (const key in value) {
    if (Object.hasOwn(value, key)) {
      const nested = value[key];

      if (nested !== undefined && hasMoreBeneath(nested)) {
        return true;
      }
    }
  }

  return false;
};

const hasMoreInsideRecord = (record: JsonObject): boolean => {
  for (const key in record) {
    if (Object.hasOwn(record, key)) {
      const nested = record[key];

      if (nested !== undefined && hasMoreBeneath(nested)) {
        return true;
      }
    }
  }

  return false;
};

const morePathBeneath = (value: JsonValue, path: string): string | undefined => {
  if (isJsonArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];

      if (item !== undefined) {
        const found = morePathBeneath(item, `${path}[${index}]`);

        if (found !== undefined) {
          return found;
        }
      }
    }

    return undefined;
  }

  if (!isJsonObject(value)) {
    return undefined;
  }

  const pageInfo = value["pageInfo"];

  if (isJsonObject(pageInfo) && pageInfo["hasNextPage"] === true) {
    return path;
  }

  for (const [key, nested] of Object.entries(value)) {
    const found = morePathBeneath(nested, `${path}.${key}`);

    if (found !== undefined) {
      return found;
    }
  }

  return undefined;
};

const firstMoreInRecord = (record: JsonObject, path: string): string | undefined => {
  for (const [key, nested] of Object.entries(record)) {
    const found = morePathBeneath(nested, `${path}.${key}`);

    if (found !== undefined) {
      return found;
    }
  }

  return undefined;
};

const unfetchedPage = (path: string) =>
  invalid(
    `${path} has more pages (its pageInfo.hasNextPage is true), but datatap does not fetch the further pages of a nested connection, so the rest of its records would be lost. Load it as its own resource with parent and parentVariables, or leave pageInfo out of the nested selection to keep only its first page on purpose.`,
  );

const objectsOf = (
  items: ReadonlyArray<JsonValue>,
  label: string,
  skipNull: boolean,
  pathAt: (index: number) => string,
): Selection => {
  const records: Array<JsonObject> = [];

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];

    if (skipNull && item === null) {
      continue;
    }

    if (!isJsonObject(item)) {
      return invalid(`${label} contains items that are not JSON objects.`);
    }

    if (hasMoreInsideRecord(item)) {
      return unfetchedPage(firstMoreInRecord(item, pathAt(index)) ?? pathAt(index));
    }

    records.push(item);
  }

  return { kind: "records", records };
};

const nodesOfEdges = (edges: ReadonlyArray<JsonValue>, where: string): Selection => {
  const records: Array<JsonObject> = [];

  for (let index = 0; index < edges.length; index += 1) {
    const edge = edges[index];

    if (edge === null) {
      continue;
    }

    const node = isJsonObject(edge) ? edge["node"] : undefined;

    if (node === null) {
      continue;
    }

    if (!isJsonObject(node)) {
      return invalid(
        `${where}.edges contains an edge without a node object. Select edges { node { ... } }.`,
      );
    }

    if (hasMoreInsideRecord(node)) {
      const path = `${where}.edges[${index}].node`;

      return unfetchedPage(firstMoreInRecord(node, path) ?? path);
    }

    records.push(node);
  }

  return { kind: "records", records };
};

const select = (shape: Shape, where: string): Selection => {
  switch (shape.kind) {
    case "empty": {
      return { kind: "records", records: [] };
    }
    case "list": {
      return objectsOf(shape.items, where, false, (index) => `${where}[${index}]`);
    }
    case "nodes": {
      return objectsOf(shape.items, `${where}.nodes`, true, (index) => `${where}.nodes[${index}]`);
    }
    case "edges": {
      return nodesOfEdges(shape.items, where);
    }
    case "unselected": {
      return invalid(
        `${where} has pageInfo but no records. Select nodes { ... } or edges { node { ... } } in the query.`,
      );
    }
    case "single": {
      if (hasMoreInsideRecord(shape.object)) {
        return unfetchedPage(firstMoreInRecord(shape.object, where) ?? where);
      }

      return { kind: "records", records: [shape.object] };
    }
    case "scalar": {
      return invalid(`${where} is not an object or an array.`);
    }
  }
};

const DONE: NextPage = { kind: "done" };

const afterPage = (pageInfo: JsonValue | undefined, { request }: Page): NextPage => {
  if (!isJsonObject(pageInfo) || typeof pageInfo["hasNextPage"] !== "boolean") {
    return invalid(
      "The connection has no pageInfo with a boolean hasNextPage. Add pageInfo { hasNextPage endCursor } to the query.",
    );
  }

  if (!pageInfo["hasNextPage"]) {
    return DONE;
  }

  const after = pageInfo["endCursor"];

  if (typeof after !== "string" || after === "") {
    return invalid(
      "The connection has more pages but pageInfo has no endCursor. Add endCursor to pageInfo { hasNextPage endCursor }.",
    );
  }

  if (request.method !== "POST") {
    return invalid(
      `The connection has more pages but the endpoint redirected the POST to a ${request.method}, which cannot carry the query.`,
    );
  }

  const { query, variables } = request.body;

  if (typeof query !== "string" || !DECLARES_AFTER.test(query)) {
    return invalid(
      "The connection has more pages but the query does not declare $after. Declare ($after: String) and pass after: $after to the connection.",
    );
  }

  return {
    kind: "next",
    request: {
      ...request,
      body: {
        ...request.body,
        variables: { ...(isJsonObject(variables) ? variables : NO_VARIABLES), after },
      },
    },
  };
};

const next = (shape: Shape, page: Page): NextPage => {
  switch (shape.kind) {
    case "nodes":
    case "edges": {
      return afterPage(shape.pageInfo, page);
    }
    case "unselected": {
      return invalid("The connection has pageInfo but no nodes or edges to page through.");
    }
    case "empty":
    case "list":
    case "single":
    case "scalar": {
      return DONE;
    }
  }
};

export const connectionReader = (dataPath: string): PageReader => {
  const where = `data.${dataPath}`;
  const segments = where.split(".");
  let cachedBody: JsonValue | undefined;
  let cachedShape: Shape | undefined;

  const shapeOf = (body: JsonValue): Shape => {
    if (body === cachedBody && cachedShape !== undefined) {
      return cachedShape;
    }

    const shape = classify(body, segments);

    cachedBody = body;
    cachedShape = shape;

    return shape;
  };

  return {
    first: (request) => request,
    select: (body) => select(shapeOf(body), where),
    next: (page) => next(shapeOf(page.body), page),
    estimatedTotal: (page) => {
      const shape = shapeOf(page.body);

      return shape.kind === "nodes" || shape.kind === "edges" ? shape.totalCount : undefined;
    },
  };
};
