import { Predicate } from "effect";

import type { Selection } from "./page.ts";

export type JsonValue = null | number | boolean | string | ReadonlyArray<JsonValue> | JsonObject;

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export type RestRecord = object;

export const isJsonObject = (value: JsonValue | undefined): value is JsonObject =>
  Predicate.isObject(value) && !Array.isArray(value);

export const readPath = (value: JsonValue, path: string) =>
  path
    .split(".")
    .reduce<JsonValue | undefined>(
      (current, segment) =>
        isJsonObject(current) && Object.hasOwn(current, segment) ? current[segment] : undefined,
      value,
    );

const fromArray = (items: ReadonlyArray<JsonValue>, where: string): Selection =>
  items.every(isJsonObject)
    ? { kind: "records", records: items }
    : { kind: "invalid", message: `${where} contains items that are not JSON objects.` };

const selectAt = (body: JsonValue, dataPath: string): Selection => {
  const target = readPath(body, dataPath);

  if (target === undefined || target === null) {
    return { kind: "records", records: [] };
  }

  if (Array.isArray(target)) {
    return fromArray(target, `The response at "${dataPath}"`);
  }

  return isJsonObject(target)
    ? { kind: "records", records: [target] }
    : { kind: "invalid", message: `The response at "${dataPath}" is not an object or an array.` };
};

export const selectRecords = (body: JsonValue, dataPath: string | undefined): Selection => {
  if (dataPath !== undefined) {
    return selectAt(body, dataPath);
  }

  if (Array.isArray(body)) {
    return fromArray(body, "The response");
  }

  if (!isJsonObject(body)) {
    return { kind: "invalid", message: "The response is not a JSON object or array." };
  }

  for (const [key, value] of Object.entries(body)) {
    if (Array.isArray(value)) {
      return fromArray(value, `The response at "${key}"`);
    }
  }

  return { kind: "records", records: [body] };
};
