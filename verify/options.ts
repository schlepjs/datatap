import type { FileFormat } from "datatap/filesystem";
import { parseArgs } from "node:util";

import { CLIENT_SECRET } from "./oauth.server.ts";

export const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: "string", default: "0" },
    orders: { type: "string", default: "250" },
    "page-size": { type: "string", default: "25" },
    "hang-on-page": { type: "string" },
    "fail-on-page": { type: "string" },
    "hang-customers": { type: "boolean", default: false },
    touch: { type: "string", default: "0" },
    grow: { type: "string", default: "0" },
    retire: { type: "string", default: "0" },
    revive: { type: "string", default: "0" },
    deletes: { type: "boolean", default: false },
    "order-key": { type: "string" },
    "fail-notes-of": { type: "string" },
    "gate-notes": { type: "string" },
    notes: { type: "boolean", default: false },
    search: { type: "boolean", default: false },
    graphql: { type: "boolean", default: false },
    nested: { type: "boolean", default: false },
    throttle: { type: "string", default: "0" },
    "throttle-after": { type: "string", default: "0" },
    "partial-on-page": { type: "string" },
    oauth2: { type: "boolean", default: false },
    "revoke-after": { type: "string" },
    "hang-token": { type: "boolean", default: false },
    windows: { type: "boolean", default: false },
    "no-start": { type: "boolean", default: false },
    "spread-hours": { type: "string", default: "0" },
    "page-delay-ms": { type: "string", default: "0" },
    deadline: { type: "string" },
    "no-checkpoints": { type: "boolean", default: false },
    discover: { type: "boolean", default: false },
    changes: { type: "boolean", default: false },
    churn: { type: "boolean", default: false },
    mutate: { type: "string" },
    "source-reader": { type: "string" },
    "kill-after": { type: "string" },
    overlap: { type: "boolean", default: false },
    "client-secret": { type: "string", default: CLIENT_SECRET },
    concurrency: { type: "string", default: "1" },
    "drop-customer": { type: "string" },
    api: { type: "string" },
    "hold-api": { type: "string" },
    sqlite: { type: "string" },
    "busy-timeout-ms": { type: "string" },
    postgres: { type: "string" },
    mysql: { type: "string" },
    duckdb: { type: "string" },
    "source-sqlite": { type: "string" },
    "source-postgres": { type: "string" },
    "source-mysql": { type: "string" },
    "source-schema": { type: "string" },
    "source-duckdb": { type: "string" },
    "source-files": { type: "string" },
    clickhouse: { type: "string" },
    database: { type: "string", default: "verify" },
    redis: { type: "string" },
    "key-prefix": { type: "string", default: "verify" },
    table: { type: "string", default: "orders" },
    skip: { type: "string", default: "0" },
    filesystem: { type: "string" },
    format: { type: "string", default: "jsonl" },
    s3: { type: "string" },
    bucket: { type: "string" },
    schema: { type: "string", default: "verify" },
    "batch-size": { type: "string", default: "50" },
    "full-refresh": { type: "boolean", default: false },
    only: { type: "string" },
    evidence: { type: "string" },
  },
});

export const integer = (name: string, value: string | undefined) => {
  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    console.error(`--${name} must be a non-negative integer, got ${String(value)}`);
    process.exit(2);
  }

  return parsed;
};

export const fileFormat = (value: string | undefined): FileFormat => {
  if (value === "jsonl" || value === "parquet") {
    return value;
  }

  console.error(`--format must be "jsonl" or "parquet", got ${String(value)}`);
  return process.exit(2);
};
