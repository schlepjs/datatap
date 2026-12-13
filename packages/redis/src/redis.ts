import type { Destination, Row } from "@datatap/core";
import { fromEffect, requireNumber, safeIntegerAtLeast } from "@datatap/core/internal";
import { Effect } from "effect";

import type { RedisClient } from "./client.ts";
import type { Entry } from "./entry.ts";
import { classifyRedisError } from "./failures.ts";
import { keyspace } from "./names.ts";
import { connection } from "./protocol.ts";
import { decodeRow } from "./values.ts";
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
    requireNumber(
      `the ttlMs of the entry for ${table}`,
      ttlMs,
      safeIntegerAtLeast(1, "a whole number of milliseconds above 0"),
    );
  }

  return {
    ...fromEffect(
      "redis",
      Effect.succeed(connection(options.client, keys, entries)),
      classifyRedisError,
    ),
    keyOf: (cached, fields) => keys.row(cached.key(fields)),
    get: async (cached, fields) => {
      const reply = await options.client.sendCommand(["GET", keys.row(cached.key(fields))]);

      return typeof reply === "string" ? decodeRow(reply) : undefined;
    },
  };
};
