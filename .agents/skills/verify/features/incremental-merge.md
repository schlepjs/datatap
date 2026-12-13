# Incremental merge

A resource with `cursor: { field, param, start }` sends its stored cursor as `cursor.param`, in the query string for a GET resource and as a top-level JSON body key for a POST resource. It drops records it already loaded at the boundary timestamp. With `write: "merge"`, updated records are upserted by primary key so one row remains per key on every destination: SQL, ClickHouse (read with `FINAL`), Redis, filesystem and S3 (on filesystem and S3, overlapping data files are rewritten and the replaced files are removed after the manifest commits). The `incremental` journey drives the GET form, and the `search` journey ([POST endpoints and OAuth2](./post-and-oauth2.md)) drives the POST form.

## Sub-features

- `incr-since` the second run requests `since=<stored cursor value>`, not the start value.
- `incr-boundary` records sharing the boundary timestamp (ids 249 and 250) are not loaded twice.
- `incr-upsert` updated records replace their old rows by primary key on every destination, so both total rows and distinct ids stay 250 (and `no-stray-files` confirms replaced files are removed on files destinations).
- `incr-cursor` the stored cursor `value` and `boundary` move to the newest record.

## How to get to it (user POV)

- The app runs the same resources on a schedule, and the API returns records updated since the last run.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, a Postgres URL from `postgres.sh up`, a MySQL URL from `mysql.sh up`, a ClickHouse URL from `clickhouse.sh up`, a Redis URL from `redis.sh up`, an empty directory for `--filesystem` (with `--format jsonl` or `--format parquet`), or an S3 endpoint from `floci.sh up` (or `--s3 aws`). The journey seeds its own first run.

- **Whole journey.** Run `verify/scripts/journeys.sh --journey incremental --sqlite <file>`, `--duckdb <file>`, `--postgres <url>`, `--mysql <url>`, `--clickhouse <url>`, `--redis <url>`, `--filesystem <dir> [--format jsonl|parquet]` or `--s3 <endpoint> [--format jsonl|parquet]`.
- **`incremental/seed` checks.** Ten `/orders` requests, the first `page=1 since=2026-01-01T00:00:00.000Z rows=25`, and 250 orders stored once (plus `no-stray-files` on files destinations).
- **`incremental/touch` checks.** The server runs with `--touch 3`: orders 1–3 get `status: "refunded"` and `updated_at` `2026-06-01T00:0N:00.000Z`. `orders-requests` is exactly `page=1 since=2026-01-01T02:04:00.000Z rows=5` (ids 249 and 250 at the boundary plus ids 1–3). `outcomes` has `orders:loaded:3`. On every destination `orders-rows` and `orders-distinct-ids` stay 250 (plus `no-stray-files` is `[]` on files destinations), `orders-load-ids` holds the seed's and this run's load ids, `refunded-ids` is `[1,2,3]`, and `orders-state-cursor` is `value` `2026-06-01T00:03:00.000Z` with boundary `["[3]"]`.
- **`incremental/repeat` checks.** Against the same `--touch 3` server: one request `page=1 since=2026-06-01T00:03:00.000Z rows=1`, `orders:loaded:0`, still 250 rows, two loads (`orders-loads`) and the same cursor (plus `no-stray-files` on files destinations).

## Gotchas

- `rowCount` 3 rather than 5 is correct: the engine dropped the two boundary records. `outcomes` fails with `orders:loaded:5` on a boundary bug.
- The stored rows alone cannot show a missing `since=`: the engine filters old records either way. `orders-requests` catches it from the server log.
- Postgres and DuckDB print their native timestamps as `2026-06-01 00:03:00+00`, MySQL as `2026-06-01 00:03:00.000000` (`DATETIME(6)` in UTC, with no zone), SQLite and ClickHouse as `2026-06-01T00:03:00.000000Z`, JSONL as ISO strings and Parquet as `INT64` UTC microseconds (`TIMESTAMP` logical type). The checks compare instants, and only on SQLite and ClickHouse also check the six-digit UTC format the destination documents (`sqliteTimestamps` in `verify/checker.ts`).
