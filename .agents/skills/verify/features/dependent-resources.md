# Dependent resources

A REST resource with `parent` and `include` loads the children of each parent record, in parent order, by putting the parent's field in its path. Every child row carries the included parent field, and the child keeps its own table, transaction and cursor. A rerun asks each parent's endpoint only for children newer than the child's cursor, so it adds no duplicates.

## Sub-features

- `dep-order` at the default `concurrency: 1` the child requests follow the parent's record order, and all pages of one parent come before the next parent. Above 1 only the stored row order follows the parents.
- `dep-parent-refetch` the parent's endpoint is fetched twice per run: once for the parent resource, once for the child.
- `dep-include` every `notes` row stores its parent's `id` in `_customers_id`.
- `dep-child-cursor` the child sends its own cursor as `since=` on every per-parent request, and stores one cursor for all parents.
- `dep-rollback` a failure on one parent's request rolls back the rows of the parents before it.
- `dep-dropped-parent` a parent record that the parent's `filter` drops gets no child request and no child rows.
- `dep-concurrent` with `rest({ concurrency: N })` the children of N parents are fetched at once, and every child row is still stored once with its parent's id.

## How to get to it (user POV)

- The app declares `api.resource("notes", { path: "customers/{id}/notes", parent: customers, include: ["id"], cursor: { ... } })` and runs `datatap({ destination }).run([customers, notes])` on a schedule.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, a Postgres URL from `postgres.sh up`, a MySQL URL from `mysql.sh up`, a ClickHouse URL from `clickhouse.sh up`, a Redis URL from `redis.sh up`, an empty directory for `--filesystem` (with `--format jsonl` or `--format parquet`), or an S3 endpoint from `floci.sh up` (or `--s3 aws`). The journey runs with the `--notes` flag, which swaps `orders` for `notes`: `customers` and `notes`, no `orders`.

- **Whole journey.** Run `verify/scripts/journeys.sh --journey dependent --journey dependent-drop --journey dependent-concurrent --sqlite <file>`, `--duckdb <file>`, `--postgres <url>`, `--mysql <url>`, `--clickhouse <url>`, `--redis <url>`, `--filesystem <dir> [--format jsonl|parquet]` or `--s3 <endpoint> [--format jsonl|parquet]`. All three journeys run on every destination (with `no-stray-files` checked on every files step).
- **`dependent/fail` checks.** The server answers customer 3's notes with a 503 (`server-failed-customer-3`), after customers 1 and 2 were requested page by page (`notes-requests-in-parent-order`: customer 1 pages 1 and 2, customer 2 pages 1 and 2) and the six notes of customers 1 and 2 were already being written in batches of two (`batch-written-before-failure` finds a `batch-loaded:notes:2` event, run with `--batch-size 2`). `customers-requests` is 2: the parent's endpoint was fetched for `customers` and again for `notes`. `outcomes` is `customers:loaded:5`, `notes:failed`, `retryable` is `true`, and `message-names-customer-3` finds `GET .../customers/3/notes ... returned 503`. In the database, `customers` has 5 rows, `notes-table` is `missing` and `state-tables` is `["customers"]`.
- **`dependent/recover` checks.** A clean run requests customers 1 to 5 in order, two pages each, all with `since=2026-01-01T00:00:00.000Z`. `outcomes` is `customers:loaded:5`, `notes:loaded:15`. `notes-rows` and `notes-distinct-ids` are 15, `notes-load-ids` is this run's id, and `notes-carry-parent-id` is 0 (no row whose `_customers_id` differs from the integer quotient of `id` by 100, including a missing column; the snapshot divides with `//` on DuckDB, because its `/` is float division). `notes-state-cursor` is `value` `2026-01-01T00:02:00.000Z` with the five boundary ids `[103]` to `[503]`.
- **`dependent/grow` checks.** With `--grow 1` each customer has a newer fourth note. Every customer is asked once with `since=2026-01-01T00:02:00.000Z` (`notes-requests-send-the-child-cursor`, 2 rows each: the boundary note and the new one). `outcomes` has `notes:loaded:5`, `notes-rows` is 20, `notes-load-ids` holds the recover run's id and this run's id, and the cursor is `2026-06-01T00:05:00.000Z` with boundary `[504]`.
- **`dependent/repeat` checks.** Against a new server with the same `--grow 1` data, every customer is asked with `since=2026-06-01T00:05:00.000Z`: customer 5 answers its boundary note, the others answer nothing. `outcomes` has `notes:loaded:0`, `notes-rows` stays 20, `notes-loads` stays 2 and the cursor does not move.
- **`dependent-drop/run` checks.** On a fresh database, `run --notes --drop-customer 2`. `notes-requests-skip-dropped-customer` sees customers 1, 3, 4 and 5 requested, two pages each, and no request for `/customers/2/notes`. `outcomes` is `customers:loaded:4`, `notes:loaded:12`, `customers-rows` is 4, `notes-rows` is 12 and `notes-carry-parent-id` is 0.
- **`dependent-concurrent/run` checks.** On a fresh database, `serve --gate-notes 3` holds every notes request until three are open, or for 3 seconds after the first one, and logs `notes-gate-opened count 3` or `notes-gate-opened timeout N`. Then `run --notes --concurrency 3`. `notes-gate-opened-by-three-requests` proves three customers' notes were requested at once. `notes-requests-each-served-once` compares the sorted request lines, because their order now depends on timing. `outcomes` is `customers:loaded:5`, `notes:loaded:15`, and the rows, load id, cursor and parent ids match `dependent/recover`. Row order inside the table is not checked here: the property test `rest.concurrency.property.test.ts` checks that rows keep parent order.
- **By hand.** `serve --grow 1 --fail-notes-of 3`, then `run --notes`. The server prints one `served /customers/N/notes page=P since=... rows=R` line per request, and `failing /customers/3/notes ... status=503` for customer 3.

## Gotchas

- The stored rows alone cannot show a missing `since=` on the child: the engine drops old records at the boundary either way. `notes-requests-send-the-child-cursor` catches it from the server log.
- A parent whose children are fetched concurrently also stores the right rows. Only the order of the server log (`notes-requests-in-parent-order`) shows it.
- Single-process REST logic (parent filtering, child `since=` forwarding, concurrency and parent-order preservation) is mutation-tested by Vitest and Stryker (`vp run mutate`) rather than patches in `mutations/`.
- `customers` is `write: "replace"`, so each run reloads its 5 rows. The `customers-requests` check counts the parent's endpoint requests (`served /customers rows=5`) from the server log, not rows.
- Step `dependent/fail` runs with `--batch-size 2` so that rows of customers 1 and 2 are written inside the open `notes` transaction before customer 3 fails. With the default 50 nothing would be written yet and the rollback would not be tested.
