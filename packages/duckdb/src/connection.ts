import { attemptPromise } from "@datatap/core/internal";
import { DuckDBInstance } from "@duckdb/node-api";
import type { DuckDBConnection } from "@duckdb/node-api";
import { Context, Effect, Layer } from "effect";

export type DuckdbLocation = { readonly path: string } | { readonly instance: DuckDBInstance };

export class DuckdbConnection extends Context.Service<
  DuckdbConnection,
  { readonly instance: DuckDBInstance; readonly connection: DuckDBConnection }
>()("@datatap/duckdb/connection/DuckdbConnection") {
  static readonly layer = (location: DuckdbLocation) =>
    Layer.effect(
      DuckdbConnection,
      Effect.gen(function* () {
        const instance =
          "instance" in location
            ? location.instance
            : yield* Effect.acquireRelease(
                attemptPromise(() => DuckDBInstance.fromCache(location.path)),
                (cached) => Effect.sync(() => cached.closeSync()),
              );
        const connection = yield* Effect.acquireRelease(
          attemptPromise(() => instance.connect()),
          (opened) => Effect.sync(() => opened.closeSync()),
        );

        return DuckdbConnection.of({ instance, connection });
      }),
    );
}
