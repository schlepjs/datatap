# Resumable runs

A sync survives a crash, a cancel or a time limit, and the next run continues where the last one stopped. `datatap/rest` yields a position after each page of a resource without a `parent`, and the engine commits the rows and the position together after every `batchSize` records. A killed run keeps its committed pages and the rerun starts at the stored next page, so every record is stored once. With `run(resources, { deadline })` a run stops at the first position after the budget and reports the resource `partial` (emitting `resource-partial`), and calling `run` again continues. Resources that the run did not reach before the deadline are `skipped`.

## Sub-features

- `resume-checkpoints` a SIGKILL while page 6 hangs leaves the 100 `orders` rows of pages 1 to 4 and `progress` that names page 5.
- `resume-continue` the rerun requests pages 5 to 10 only, stores 150 more rows, keeps the first 100 rows' load id, and ends with the final cursor and no `progress`.
- `deadline-partial` a run with `--deadline` stops `orders` as `partial` and the next run continues, until a run reports `loaded`.
- `deadline-same-end-state` the runs together request each page once and end in the state of one uninterrupted run.

## How to get to it (user POV)

- A long sync runs in a function with a time limit, or a process that restarts: the app calls `run(resources, { deadline })` and calls it again while a resource is `partial` or `skipped`.
- The app's process is killed or redeployed mid-sync and runs again on restart.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, a Postgres URL from `postgres.sh up`, a MySQL URL from `mysql.sh up`, a ClickHouse URL from `clickhouse.sh up`, a Redis URL from `redis.sh up`, or a local directory or Floci bucket. `journeys.sh` runs both journeys on all of them.

- **Whole journeys.** Run `verify/scripts/journeys.sh --journey resume --journey deadline --sqlite <file>`, `--duckdb <file>`, `--postgres <url>`, `--mysql <url>`, `--clickhouse <url>`, `--redis <url>`, `--filesystem <dir> [--format jsonl|parquet]` or `--s3 <endpoint> [--format jsonl|parquet]`.
- **`resume/kill`.** `serve --hang-on-page 6`, then `run`. When the server logs `hanging /orders page=6`, the script sends `SIGKILL`. With `batchSize` 50 and 25 records per page, the engine committed after page 2 and page 4. Checks: `run-exit` 137, `killed-while-a-page-hangs` (`hanging /orders page=6`), `checkpointed-before-kill`, `orders-rows` and `orders-distinct-ids` 100, `orders-progress` page 5 with the load id of the only `orders` load, `orders-state-cursor` `null`, 5 `customers`, and `no-stray-files` on filesystem and S3.
- **`resume/rerun`.** A server on the same port, then `run`. Checks: `orders-requests` 6 and `orders-first-request` `page=5 since=2026-01-01T00:00:00.000Z rows=25`, `outcomes` `customers:loaded:5`, `orders:loaded:150`, `orders-rows` and `orders-distinct-ids` 250, `orders-load-ids` the killed run's and the rerun's, `orders-rows-per-load` 100 and 150, `orders-progress` `none`, the final cursor, and `no-stray-files` on filesystem and S3.
- **`deadline/finish`.** `serve --page-delay-ms 120`, then `run --deadline 550` repeatedly (at most 20 times) until a result has no `partial` or `skipped` resource. A run that ends before it reaches `orders` raises the next deadline by 200 ms, and the checks below leave such runs out. Each run stops at its first position at or after 550 ms (page 5 on the first run) and commits. Checks: more than one run, every exit 0, `orders-partial-until-the-last` (`partial` for every run but the last, which is `loaded`), `customers-loaded-every-run` (`replace` reloads), `orders-rows-loaded-across-runs` 250, `every-page-requested-once-in-order` (pages 1 to 10 once each across all runs), 250 distinct orders with the final cursor and no `progress`, `orders-load-ids` one per run, and `no-stray-files` on filesystem and S3.
- **By hand.** `serve --hang-on-page 6`, `run`, `kill -9`, `dump`, then a second `serve --port <the first port>` and `run` again. `run --deadline <ms>` needs `serve --page-delay-ms <ms>` to take long enough to hit the deadline.

## Gotchas

- The stored position holds the absolute URL of the next page, which for the fixture includes its port. The rerun's server must listen on the killed run's port (`journeys.sh` passes `--port`). A real API keeps its host.
- A hang between pages holds no transaction: the engine commits at the first position after `batchSize` records, and a source that yields positions holds a write lock only while it writes a batch. The lock journeys ([overlapping runs](./overlapping-runs.md), [cancellation](./cancellation.md), [destination failures](./destination-failures.md)) therefore start their holder with `run --no-checkpoints`, which drops the positions of `orders` so that its transaction stays open across the hang.
- The deadline journey measures wall-clock time against a 120 ms page delay. A loaded machine only needs more runs (at most 20), and the checks do not depend on how many.
- `--deadline` stops at a position, so it cannot stop `customers` (`write: "replace"`) or a dependent resource: they load in one transaction.
