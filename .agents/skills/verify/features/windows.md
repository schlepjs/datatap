# Windows

A backfill of a resource with a `window` fetches its time windows in parallel, up to the client's `concurrency`, and keeps one composite position. A run killed mid-backfill keeps the pages it committed, and the rerun continues every started window at its stored request, skips the finished ones and starts the rest. A run that has a stored cursor ignores `window` and fetches one sequential stream.

## Sub-features

- `windows-kill` a SIGKILL while a page of some window hangs leaves part of the 250 `orders`, one load id, and a `progress` position that lists the started windows (finished ones at the front are folded into one date).
- `windows-rerun` the rerun stores the rest, so there are 250 distinct orders, the first run's rows keep its load id, `progress` is gone and the cursor is the last order's.
- `windows-incremental` a run with the stored cursor sends one stream with `since` and no window parameters.
- `windows-backfill` a `--full-refresh` backfill with windows fetches every record once, and the same backfill without windows is the baseline. The journey prints both wall-clocks as `INFO` lines.

## How to get to it (user POV)

- A first sync of a large endpoint with a time filter (Stripe charges, GitHub events): the app sets `concurrency` on `rest()` and `window` on the resource, and reruns after a crash. A rerun with another `window` fails with a hint to pass `restart: true`.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, a Postgres URL from `postgres.sh up`, a MySQL URL from `mysql.sh up`, a ClickHouse URL from `clickhouse.sh up`, or a Redis URL from `redis.sh up`. `journeys.sh --journey windows` runs the whole journey. It skips filesystem and S3 because `kill -9` during concurrent windows can race file completion and manifest writes, leaving crash orphans that trip `no-stray-files`.

- **Fixture.** `serve --spread-hours 32 --page-size 10 --page-delay-ms 100` spreads the 250 orders 32 hours apart, filters `/orders` by `updated_gte` and `updated_lt` as well as `since`, and delays each response. `run --windows --concurrency 4` uses 30-day windows from 2026-01-01 to the run's start. `run --no-start --full-refresh` is the sequential baseline: the same resource without a window and without `cursor.start`. `run` prints `wall-clock-ms`.
- **`windows/kill`.** `serve ... --hang-on-page 3`, then `run --windows --concurrency 4 --batch-size 10`. When the server logs `hanging /orders`, the script sends `SIGKILL`. Checks: `run-exit` 137, `killed-while-a-page-hangs`, some rows committed, `orders-distinct-ids`, `progress-holds-windows`, `progress-owned-by-the-only-load`, one load id, no cursor, `state-tables`.
- **`windows/rerun`.** A server on the same port without the hang, then the same `run`. Checks: the outcome stores `250` minus the kept rows, 250 distinct rows, `orders-load-ids` the killed run's and the rerun's, `orders-rows-per-load` the kept rows and the rest, the final cursor, no `progress`, no committed row fetched again beyond the pages in flight, and `every-request-is-a-window-request`.
- **`windows/incremental`.** `run --windows --concurrency 4` again: one request, `since` the stored cursor, no `updated_gte`.
- **`windows/backfill-windowed` and `windows/backfill-sequential`.** `run --full-refresh` with and without windows. Checks: 250 rows fetched once, windowed requests only in the windowed step. Both steps print `INFO` lines with their wall-clock and request counts, and the sequential step prints both wall-clocks and their speedup ratio.
- **By hand.** `serve --spread-hours 32 --page-size 10 --page-delay-ms 100`, then `run --api <url> --windows --concurrency 4 --sqlite <file>`.

## Gotchas

- Which pages are committed at the kill depends on timing, so the kill checks bound the row count instead of fixing it. The rerun checks derive what they expect from the kill step's dump.
- Windows run up to the time of the run (a resumed run keeps the end of the killed one), so a run months after the fixture's last order requests more empty windows. The checks do not depend on their number, and the request count is printed, not asserted.
- The position holds absolute URLs, so the rerun's server listens on the killed run's port, as in [resumable runs](./resumable-runs.md).
- The speedup is bound by the number of windows that hold data and by the rate limit, not by `concurrency` alone.
- On ClickHouse a `SIGKILL` can land inside a commit window, after the state marker recorded a batch and before its rows moved, so the rows visible at the kill can trail the stored state by one batch (`pendingRows` in the snapshot). `windows/rerun` counts the pending rows as already stored, and the rerun's claim applies them.
- On Redis `windows` is a killed journey (`verify/redis/checks.ts`), so after the kill its steps skip `no-leftover-stages`: the killed run's stage hash stays until its TTL.
