import type { Schema } from "effect";
import type { AsyncBuffer } from "hyparquet";

export type ExactJson = Schema.Json | bigint;

export const asyncBuffer = (
  size: number,
  readRange: (start: number, end: number) => PromiseLike<Uint8Array>,
): AsyncBuffer => ({
  byteLength: size,
  slice: async (start, end = size) => (await readRange(start, end)).slice().buffer,
});

const INTEGER_TOKEN = /^-?\d+$/;

export const exactIntegers = (
  _name: string,
  value: ExactJson,
  context?: { readonly source?: string },
): ExactJson => {
  const source = context?.source;

  return source !== undefined && INTEGER_TOKEN.test(source) ? BigInt(source) : value;
};

export const safeIntegers = (
  name: string,
  value: ExactJson,
  context?: { readonly source?: string },
): ExactJson =>
  typeof value === "number" && !Number.isSafeInteger(value)
    ? exactIntegers(name, value, context)
    : value;
