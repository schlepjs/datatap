import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Effect, Exit, Layer, Option, Predicate, Ref, Schema, Semaphore } from "effect";

import { RestClient } from "../client.ts";
import { ResponseError } from "../errors.ts";
import { isJsonObject } from "../json.ts";
import type { JsonObject, RestRecord } from "../json.ts";
import { makeTokenCache } from "../token-cache.ts";
import type { RestOptions } from "../types.ts";

const JsonText = Schema.fromJsonString(Schema.Json);

export const jsonSnapshot = (value: unknown): JsonObject | undefined => {
  const encoded = Schema.encodeUnknownExit(JsonText)(value);
  const snapshot = Exit.isSuccess(encoded)
    ? Schema.decodeOption(JsonText)(encoded.value)
    : Option.none();

  return Option.isSome(snapshot) && isJsonObject(snapshot.value) ? snapshot.value : undefined;
};

const describeIssue = ({ message, path = [] }: StandardSchemaV1.Issue) => {
  const where = path
    .map((segment) => String(Predicate.isObject(segment) ? segment.key : segment))
    .join(".");

  return where === "" ? message : `${where}: ${message}`;
};

const validateRecord = (
  schema: StandardSchemaV1<unknown, object>,
  record: JsonObject,
  onThrow: (cause: unknown) => ResponseError,
) =>
  Effect.tryPromise({
    try: () => Promise.resolve(schema["~standard"].validate(record)),
    catch: onThrow,
  });

export const validatorFor = (name: string, schema: StandardSchemaV1<unknown, object>) =>
  Effect.fnUntraced(function* (records: ReadonlyArray<JsonObject>, url: URL) {
    const mismatch = (detail: string, cause: unknown) =>
      new ResponseError({
        url: url.href,
        message: `Resource "${name}" got a record from ${url.href} that does not match its schema: ${detail}`,
        cause,
      });

    return yield* Effect.forEach(
      records,
      (record) =>
        validateRecord(schema, record, (cause) =>
          mismatch(Predicate.isError(cause) ? cause.message : String(cause), cause),
        ).pipe(
          Effect.flatMap((result) =>
            result.issues !== undefined
              ? mismatch(result.issues.map(describeIssue).join("; "), {
                  record,
                  issues: result.issues,
                })
              : Effect.succeed<RestRecord>(result.value),
          ),
        ),
      { concurrency: 1 },
    );
  });

const limitedClient = (client: Layer.Layer<RestClient>, concurrency: number) => {
  const permits = Semaphore.makeUnsafe(concurrency);

  return Layer.effect(
    RestClient,
    Effect.gen(function* () {
      const inner = yield* RestClient;

      return { get: (request) => permits.withPermits(1)(inner.get(request)) };
    }),
  ).pipe(Layer.provide(client));
};

export const pagedClient = (options: RestOptions) =>
  limitedClient(
    RestClient.layer(options, Ref.makeUnsafe(0), makeTokenCache()),
    options.concurrency ?? 1,
  );
