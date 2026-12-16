import { attempt } from "@datatap/core/internal";
import { Context, Effect, Layer } from "effect";
import { DatabaseSync } from "node:sqlite";

export type SqliteLocation = { readonly path: string } | { readonly database: DatabaseSync };

export class SqliteDatabase extends Context.Service<SqliteDatabase, DatabaseSync>()(
  "@datatap/sqlite/connection/SqliteDatabase",
) {
  static readonly layer = (location: SqliteLocation) =>
    Layer.effect(
      SqliteDatabase,
      "path" in location
        ? Effect.acquireRelease(
            attempt(() => new DatabaseSync(location.path)),
            (owned) => Effect.sync(() => owned.close()),
          )
        : Effect.succeed(location.database),
    );
}
