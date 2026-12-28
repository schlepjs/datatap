# Failure outcomes

When the API fails partway through a resource, `run` rejects with a `RunError` that says whether a later run can succeed and lists every resource as `loaded`, `partial` (another run took its table over), `failed` or `skipped`. Earlier resources stay committed. The failed resource keeps the rows up to its last checkpoint, with `progress` naming the next page, and the cursor stays what it was before the run (none on a first load), so the next run resumes there.

## Sub-features

- `fail-runerror` the run exits 1 and prints `run-error` with the failing URL and status in `message`.
- `fail-retryable` a 503 gives `kind: "transient"` and `retryable: true`.
- `fail-outcomes` `customers` is `loaded` with its row count, and `orders` is `failed`.
- `fail-checkpoint` the database keeps the 50 `orders` rows of pages 1 and 2, `progress` that names page 3, and no `orders` cursor. A dependent resource, a `replace` resource and a `fullRefresh` run have no checkpoints and roll back completely.

## How to get to it (user POV)

- The app catches `RunError` from `datatap({ destination }).run(resources)` and decides from `kind`, `retryable` and `resources` whether to schedule a retry.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, a Postgres URL from `postgres.sh up`, a MySQL URL from `mysql.sh up`, a ClickHouse URL from `clickhouse.sh up`, a Redis URL from `redis.sh up`, an empty directory for `--filesystem` (with `--format jsonl` or `--format parquet`), or an S3 endpoint from `floci.sh up` (or `--s3 aws`).

- **Whole journey.** Run `verify/scripts/journeys.sh --journey failure --sqlite <file>`, `--duckdb <file>`, `--postgres <url>`, `--mysql <url>`, `--clickhouse <url>`, `--redis <url>`, `--filesystem <dir> [--format jsonl|parquet]` or `--s3 <endpoint> [--format jsonl|parquet]`.
- **`failure/fail` checks.** The server answers `/orders` page 3 with a 503 (`server-failed-page-3`), after pages 1 and 2 filled one batch (`checkpointed-before-failure`). `run-exit` is 1, `kind` is `"transient"`, `retryable` is `true`, `outcomes` is `customers:loaded:5`, `orders:failed`, `message-names-503` finds `returned 503 Service Unavailable`, and `message-names-url` finds `GET http://127.0.0.1:<port>/orders?...page=3 ` in the message. In storage, `customers` has 5 rows, `orders-rows` and `orders-distinct-ids` are 50, `orders-progress` is page 3 with this run's load id, `orders-state-cursor` is `null`, `state-tables` is `["customers","orders"]`, and on filesystem and S3 `no-stray-files` is `[]`.
- **`failure/recover` checks.** A clean run on the same port resumes at page 3 (`orders-first-request`) and loads the other 200 orders (`orders-rows-per-load` 50 and 200, so no row was stored twice), with the first-run cursor and no `progress` (plus `no-stray-files` on files destinations).
- **By hand.** `serve --fail-on-page 3`, then `run`. The run prints `run-error {...}`, then `wall-clock-ms N`, and the exit code is 1.

## Gotchas

- The harness sets `retry: { maxRetries: 0 }`. With retries on, the 503 would be retried, and the run would fail only after backoff.
- A crash (SIGKILL) and an API failure end in the same stored state, keeping the rows up to the last checkpoint. Because page 3 returns 503 with zero records, transaction 2 flushes no rows; `dependent/fail` (which writes batches without checkpoints before failing) is the journey that catches a rollback that commits.
