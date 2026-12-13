import { attemptPromise, DriverError } from "@datatap/core/internal";
import { ClickHouseLogLevel, createClient } from "@clickhouse/client";
import type { ClickHouseClient } from "@clickhouse/client";
import { Context, Effect, Layer, Schema } from "effect";

import type { EncodedRow } from "./values.ts";

export type ClickhouseHandle = Pick<ClickHouseClient, "command" | "query">;

export type ClickhouseSource =
  | {
      readonly url: string;
      readonly username?: string;
      readonly password?: string;
      readonly database?: string;
    }
  | { readonly client: ClickhouseHandle };

const MAX_STATEMENT_BYTES = "67108864";

export class ClickhouseClient extends Context.Service<
  ClickhouseClient,
  {
    readonly command: (statement: string) => Effect.Effect<void, DriverError>;
    readonly query: (
      statement: string,
      parameters?: Readonly<Record<string, string>>,
    ) => Effect.Effect<ReadonlyArray<unknown>, DriverError>;
    readonly insert: (
      statement: string,
      rows: ReadonlyArray<EncodedRow>,
    ) => Effect.Effect<void, DriverError>;
  }
>()("@datatap/clickhouse/ClickhouseClient") {
  static readonly layer = (source: ClickhouseSource) =>
    Layer.effect(
      ClickhouseClient,
      Effect.gen(function* () {
        const client =
          "client" in source
            ? source.client
            : yield* Effect.acquireRelease(
                Effect.sync(() =>
                  createClient({ ...source, log: { level: ClickHouseLogLevel.OFF } }),
                ),
                (opened) => Effect.ignore(Effect.promise(() => opened.close())),
              );

        return ClickhouseClient.of({
          command: (statement) =>
            attemptPromise(() =>
              client.command({
                query: statement,
                clickhouse_settings: { max_query_size: MAX_STATEMENT_BYTES },
              }),
            ).pipe(Effect.asVoid),
          query: (statement, parameters = {}) =>
            attemptPromise(async () => {
              const result = await client.query({
                query: statement,
                query_params: parameters,
                format: "JSONEachRow",
              });

              return result.json();
            }),
          insert: (statement, rows) =>
            attemptPromise(() =>
              client.command({
                query: `${statement}\n${rows.map((row) => JSON.stringify(row)).join("\n")}`,
                clickhouse_settings: { precise_float_parsing: 1 },
              }),
            ).pipe(Effect.asVoid),
        });
      }),
    );
}

export type Client = ClickhouseClient["Service"];

export const decodeOrFail = <A, I>(schema: Schema.Codec<A, I>) => {
  const decode = Schema.decodeUnknownEffect(schema);

  return (input: unknown) =>
    decode(input).pipe(Effect.mapError((cause) => new DriverError({ cause })));
};
