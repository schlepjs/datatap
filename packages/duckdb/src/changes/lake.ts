import { attempt, attemptPromise, decodeOrFail } from "@datatap/core/internal";
import { SqlReader } from "@datatap/sql";
import { Context, Effect, Layer, Schema } from "effect";

import { DuckdbConnection } from "../connection.ts";
import type { DuckdbLocation } from "../connection.ts";
import { lakeReader } from "../reader.ts";

export const openLake = Effect.fnUntraced(function* (location: DuckdbLocation) {
  const context = yield* Layer.build(
    lakeReader().pipe(Layer.provideMerge(DuckdbConnection.layer(location))),
  );
  const { connection } = Context.get(context, DuckdbConnection);
  const { query } = Context.get(context, SqlReader);

  yield* attemptPromise(() => connection.run("BEGIN TRANSACTION READ ONLY"));

  const select = <A, I>(row: Schema.Codec<A, I>, sql: string, values: Array<string> = []) =>
    attemptPromise(() => connection.runAndReadAll(sql, values)).pipe(
      Effect.flatMap((result) => attempt(() => result.getRowObjects())),
      Effect.flatMap(decodeOrFail(Schema.Array(row))),
    );

  return { query, select };
});

export type Lake = Effect.Success<ReturnType<typeof openLake>>;
