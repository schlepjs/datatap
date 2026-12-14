import { position } from "@datatap/core";
import type { Position } from "@datatap/core";
import { Effect, Schema, SchemaGetter } from "effect";

import type { KeyValue } from "./plan.ts";

const POSITION_VERSION = 1;

const BigIntKey = Schema.Struct({ bigint: Schema.BigIntFromString }).pipe(
  Schema.decodeTo(Schema.BigInt, {
    decode: SchemaGetter.transform(({ bigint }) => bigint),
    encode: SchemaGetter.transform((bigint) => ({ bigint })),
  }),
);

const StoredKeyValue = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, BigIntKey]);

const StoredPosition = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(POSITION_VERSION),
    after: Schema.Array(StoredKeyValue),
  }),
);

const encodeStored = Schema.encodeSync(StoredPosition);
const decodeStored = Schema.decodeEffect(StoredPosition);

export const encodePosition = (key: ReadonlyArray<KeyValue>): Position =>
  position(encodeStored({ version: POSITION_VERSION, after: key }));

export const decodePosition = (stored: string, arity: number) =>
  decodeStored(stored).pipe(
    Effect.mapError(() => "it is not a position that datatap wrote"),
    Effect.flatMap(({ after }) =>
      after.length === arity
        ? Effect.succeed(after)
        : Effect.fail(`it holds ${after.length} key values but the order key has ${arity} columns`),
    ),
  );
