import type { Destination, Row } from "@datatap/core";
import { DriverError, attemptPromise, fromEffect, run } from "@datatap/core/internal";
import { Effect } from "effect";

import type { RedisClient } from "./client.ts";
import type { Entry } from "./entry.ts";
import { classifyRedisError } from "./failures.ts";
import { keyspace } from "./names.ts";
import { connection } from "./protocol.ts";
import { decodeRowEffect } from "./values.ts";
import type { CachedRow } from "./values.ts";

export interface RedisOptions {
  readonly client: RedisClient;
  readonly keyPrefix?: string | undefined;
  readonly entries?: Readonly<Record<string, Entry>> | undefined;
}

export interface RedisCache extends Destination {
  readonly keyOf: (entry: Entry, fields: Row) => string;
  readonly get: (entry: Entry, fields: Row) => Promise<CachedRow | undefined>;
}

export const redis = (options: RedisOptions): RedisCache => {
  const entries = options.entries ?? {};
  const keys = keyspace(options.keyPrefix);

  for (const [table, { ttlMs }] of Object.entries(entries)) {
    if (ttlMs !== undefined && !(Number.isSafeInteger(ttlMs) && ttlMs > 0)) {
      throw new RangeError(
        `The ttlMs of the entry for ${table} is ${ttlMs}. It must be a whole number of milliseconds above 0.`,
      );
    }
  }

  return {
    ...fromEffect(
      "redis",
      Effect.succeed(connection(options.client, keys, entries)),
      classifyRedisError,
    ),
    keyOf: (cached, fields) => keys.row(cached.key(fields)),
    get: (cached, fields) =>
      run(
        attemptPromise(() =>
          options.client.sendCommand(["GET", keys.row(cached.key(fields))]),
        ).pipe(
          Effect.flatMap((reply) =>
            typeof reply === "string"
              ? decodeRowEffect(reply).pipe(Effect.mapError((cause) => new DriverError({ cause })))
              : Effect.undefined,
          ),
        ),
      ),
  };
};
