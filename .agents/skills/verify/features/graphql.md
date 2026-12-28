# GraphQL source

A `graphql()` resource sends one POST to the endpoint with `{ query, variables }`, reads the records of a Relay connection (`nodes`, or `edges { node }`), and follows `pageInfo.endCursor` by setting the variable `after` on the next request. The incremental `cursor.variable` carries the stored cursor value on every request of a run. The client is the REST client, so retries, throttling and the resume position behave as they do for `datatap/rest`. A response whose `errors` list is not empty fails the page, even when `data` came with it, and a failed page stores nothing. A resource with `parent` and `parentVariables` loads the pages of each parent record in turn, sending the mapped parent fields as variables. A record whose nested connection has `pageInfo.hasNextPage: true` fails the page, because datatap would not fetch the rest of it.

## Sub-features

- `graphql-variables` every request is a POST to `/graphql` with no query string. The first carries `first` and the cursor variable `updatedSince`, and each later one adds `after` with the previous `endCursor`.
- `graphql-incremental` a second run sends the stored cursor as `updatedSince` and merges exactly the changed orders by `id`.
- `graphql-resume` a run killed while page 6 hangs keeps the 100 rows of pages 1 to 4 and a position whose request carries `after` 100. The rerun requests pages 5 to 10 with the same variables and ends in the state of one uninterrupted run.
- `graphql-throttled-retry` two answers of HTTP 200 with a `THROTTLED` error on page 5 are retried with the same `after`, and the run ends `loaded` with every order once.
- `graphql-dependent` a `notes` resource with `parent: customers`, `parentVariables: { customerId: "id" }` and `include: ["id"]` sends one `CustomerNotes` request per page of each customer's notes, in customer order and page order, with `customerId` set to the customer's `id`, stores each note with `_customers_id`, and yields no `progress`.
- `graphql-nested-guard` a customer whose nested `notes` connection answers `hasNextPage: true` fails the run as `data`, names `data.customers.nodes[0].notes`, sends no second request and stores nothing.
- `graphql-partial-data` a page that answers `data` next to an `errors` entry fails the run as `data`, non-retryable, and the rows of that page are not stored.

## How to get to it (user POV)

- The app declares `graphql({ url }).resource("orders", { query, variables: { first: 25 }, cursor: { field: "updated_at", variable: "updatedSince" }, write: "merge", primaryKey: "id" })` with `$after` declared in the query, and runs it on a schedule.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, a Postgres URL from `postgres.sh up`, a MySQL URL from `mysql.sh up`, a ClickHouse URL from `clickhouse.sh up`, a Redis URL from `redis.sh up`, an empty directory for `--filesystem` (with `--format jsonl` or `--format parquet`), or an S3 endpoint from `floci.sh up`. `journeys.sh` runs the five journeys on all of them, as it does `search`: the fixture and the checks are the same for each, and nothing here is destination-specific. `graphql-throttled` uses a second fresh destination for its `partial` step.
- `run --graphql` (without `--notes` or `--nested`, which load `customers` through `graphql()`) loads `customers` through REST and `orders` through `graphql()` from `datatap/graphql`, with the same `write`, `primaryKey` and `cursor` as the REST resource and `retry: { maxRetries: 3, baseDelayMs: 20, maxDelayMs: 100 }`, so `dump` and `check` read the same tables.
- `serve` answers `POST /graphql` from the orders it serves over REST, as a connection `orders { nodes pageInfo { hasNextPage endCursor } }`. `endCursor` is the offset of the next record. It logs `served POST /graphql page=<n> after=<a|-> updatedSince=<s|-> first=<n> rows=<n>`, `hanging ...` (`--hang-on-page N`, answered by `GET /release`), `throttled ...` and `partial ...`, and `rejected ...` for a request that is not a JSON POST with a `query`, a `first` of 1 or more and string `after` and `updatedSince`.
- `serve --throttle N [--throttle-after K]` answers GraphQL requests K+1 to K+N with HTTP 200 and `{ "errors": [{ "message": "Throttled", "extensions": { "code": "THROTTLED" } }] }`. `serve --partial-on-page N` answers page N with HTTP 200, its first three records, and an `errors` entry coded `FIELD_UNAVAILABLE`.

- `serve` skips that request check for a query that starts with a named operation, and logs each in its own format: `served POST /graphql Customers page=<n> after=<a|->`, `served POST /graphql CustomersWithNotes rows=<n>` and `served POST /graphql CustomerNotes customer=<id> page=<n> after=<a|-> updatedSince=<s|-> rows=<n>`.

- **Whole journeys.** Run `verify/scripts/journeys.sh --journey graphql --journey graphql-resume --journey graphql-throttled --journey graphql-dependent --journey graphql-nested --sqlite <file>` (or `--duckdb`, `--postgres`, `--mysql`, `--clickhouse`, `--redis`, `--filesystem`, `--s3`).
- **`graphql/seed` checks.** `run --graphql`. `graphql-requests-carry-cursor-and-page-in-the-variables` compares all ten served lines: `after=-` then 25 to 225, each with `updatedSince=2026-01-01T00:00:00.000Z first=25`. `outcomes` is `customers:loaded:5`, `orders:loaded:250`. Stored: 250 orders, one load id, the first-run cursor and no `progress`.
- **`graphql/touch` checks.** `serve --touch 3`. One request `after=- updatedSince=2026-01-01T02:04:00.000Z rows=5`, `orders:loaded:3`, cursor `2026-06-01T00:03:00.000Z` with boundary `[3]`, orders 1 to 3 are `refunded`, still 250 distinct rows, and `orders-load-ids` has the seed and this run.
- **`graphql/repeat` checks.** One request with `rows=1`, `orders:loaded:0`, two load ids.
- **`graphql-resume/kill` checks.** `serve --hang-on-page 6`. When the server logs `hanging POST /graphql`, the script sends `SIGKILL`. `run-exit` is 137, the server hung on page 6, `checkpointed-before-kill`, 100 stored orders, `orders-progress-after` is `100` with the run's load id, and the cursor is `null`.
- **`graphql-resume/rerun` checks.** A server on the same port. `graphql-requests` is pages 5 to 10 with `updatedSince=2026-01-01T00:00:00.000Z`, `orders:loaded:150`, 250 distinct orders, two load ids with 100 and 150 rows, the final cursor and no `progress`.
- **`graphql-throttled/retry` checks.** `serve --throttle 2 --throttle-after 4`. `graphql-requests-retry-the-same-page` compares the sequence: pages 1 to 4, two `throttled` lines for page 5 with `after=100`, then pages 5 to 10. Stored: 250 orders from one load.
- **`graphql-throttled/partial` checks.** `serve --partial-on-page 3` on a fresh destination. `run-kind` is `["data", false]`, the hint contains `Check the query`, the message names `FIELD_UNAVAILABLE`, `run-outcomes` is `customers:loaded:5`, `orders:failed`, and the server saw pages 1 and 2 and the partial page 3 only (no retry, no page 4). Stored: 50 orders, `orders-progress-after` `50`, cursor `null`.
- **`graphql-dependent/run` checks.** `run --graphql --notes` loads `customers` and `notes` through `graphql()`. The server answers `query Customers` (pages of two, so three pages) and `query CustomerNotes` (two pages per customer). `outcomes` is `customers:loaded:5`, `notes:loaded:15`. `customers-fetched-for-the-resource-and-again-for-the-child` finds pages 1 to 3 twice. `notes-requests-in-parent-order-with-the-parent-id-as-a-variable` compares the `CustomerNotes` lines: for customers 1 to 5, `page=1 after=- updatedSince=2026-01-01T00:00:00.000Z rows=2` then `page=2 after=2 ... rows=1`. Stored: 15 notes from this run's load id, the cursor `2026-01-01T00:02:00.000Z` with boundary `[103]` to `[503]`, `notes-carry-parent-id` 0 and no `progress` for `notes`.
- **`graphql-nested/run` checks.** `run --graphql --nested` loads `customers` with a query that selects `notes { nodes pageInfo }` inside each customer, and the server answers every customer's `notes` with `hasNextPage: true`. `run-kind` is `["data", false]`, `message-names-the-nested-connection` finds `data.customers.nodes[0].notes has more pages`, `message-gives-both-ways-out` finds `parent and parentVariables` and `leave pageInfo out`, the server saw one `CustomersWithNotes` request, and `customers` is not stored.
- **Mutation coverage.** `mutate.sh` shows `graphql-accepts-partial-data` caught by `graphql-throttled/partial`, `graphql-next-page-drops-variables` caught by `graphql/seed`, `graphql-nested-guard-off` caught by `graphql-nested/run` and `graphql-child-drops-parent-variables` caught by `graphql-dependent/run`.

## Gotchas

- The stored position holds the whole next request, URL and variables included, so the rerun's server must listen on the killed run's port (`journeys.sh` passes `--port`). A real API keeps its host.
- `--throttle` counts requests of the `orders` connection only, not the named operations, so a throttled answer that is retried uses up one of the N.
- Without `--notes` or `--nested`, `customers` loads over REST, so `--throttle` and `--partial-on-page` never touch it.
- `serve` answers the two child operations by the operation name at the start of the query (`Customers`, `CustomerNotes`, `CustomersWithNotes`). A query without one is the `orders` connection.
- `serve` keeps `--hang-on-page` for both routes. A hang on page N applies to `/orders` and `/graphql` alike, and `run --graphql` reads only `/graphql` for `orders`.
