# POST endpoints and OAuth2 client credentials

A REST resource with `method: "POST"` and a `body` reads through a POST: the paginator's parameters and the incremental `cursor.param` go into the JSON body as top-level keys, never into the query string. A `rest()` client with `auth: oauth2ClientCredentials({ tokenUrl, clientId, clientSecret })` fetches a token with a form-encoded POST (credentials in a Basic header), sends it as `Authorization: Bearer ...`, keeps one token for all its resources, and fetches a new one and resends once when the API answers 401. A wrong secret fails the run as a non-retryable `auth` error that names `clientId`, and a cancelled token request ends the run as `cancelled`.

## Sub-features

- `post-body-params` the cursor value (`since`) and the page cursor (`after`) arrive as top-level keys of the JSON body, and the request has no query string, so the fixture would answer 400 otherwise.
- `post-cursor-paging` pages follow `paging.next.after` until the response has no `paging`, and the stored cursor ends at the newest order.
- `post-incremental` a second run sends the stored cursor as `since` in the body and loads only the touched orders.
- `oauth-token-request` the token request is a POST with `content-type: application/x-www-form-urlencoded`, `grant_type=client_credentials` and a Basic header for `verify:verify-secret`.
- `oauth-token-shared` one token serves the `customers` GET and every `orders` POST of a run: one `issued` line per run.
- `oauth-401-refetch` when the API stops accepting the token mid-run, the client fetches a second token and resends the same request, and the run still loads every order once.
- `oauth-bad-secret` a token endpoint that answers 401 fails the run with `kind` `auth`, `retryable` `false` and a hint naming `clientId`, with no search request sent and the stored data untouched.
- `oauth-cancel` aborting the run's `signal` while the token request hangs rejects the run with the cancelled message before the token endpoint answers.

## How to get to it (user POV)

- The app declares `api.resource("orders", { path: "orders/search", method: "POST", body: { limit: 25 }, dataPath: "results", paginate: { type: "cursor", path: "paging.next.after", param: "after" }, cursor: { ... } })` on a client built with `auth: oauth2ClientCredentials({ ... })`, and runs it on a schedule.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, a Postgres URL from `postgres.sh up`, a MySQL URL from `mysql.sh up`, a ClickHouse URL from `clickhouse.sh up`, a Redis URL from `redis.sh up`, an empty directory for `--filesystem` (with `--format jsonl` or `--format parquet`), or an S3 endpoint from `floci.sh up` (or `--s3 aws`). The four steps share one destination. `run --search` loads `customers` and the POST `orders` resource instead of the GET one, and `run --oauth2` builds the `rest()` client with `oauth2ClientCredentials` against the fixture's `/oauth/token` (`--client-secret` overrides the secret `verify-secret`).
- `serve --oauth2` makes `/orders/search` require `authorization: Bearer <latest issued token>`. `--revoke-after K` makes the current token stop being accepted once, after K served search responses. `--hang-token` makes `/oauth/token` hang until `GET /release`. The server logs `served POST /orders/search after=<a|-> since=<s|-> limit=<n> rows=<n> token=<tok|->`, `rejected ...` (not a POST, no JSON content type, a query string or a bad body), `unauthorized ...`, `issued tok-N`, `refused token <reason>` and `hanging token`.

- **Whole journey.** Run `verify/scripts/journeys.sh --journey search --sqlite <file>`, `--duckdb <file>`, `--postgres <url>`, `--mysql <url>`, `--clickhouse <url>`, `--redis <url>`, `--filesystem <dir> [--format jsonl|parquet]` or `--s3 <endpoint> [--format jsonl|parquet]` (with `no-stray-files` checked on every files step).
- **`search/seed` checks.** `serve --oauth2 --revoke-after 3`, `run --search --oauth2`. `outcomes` is `customers:loaded:5`, `orders:loaded:250`. `search-requests-carry-cursor-and-page-in-the-body` compares all ten served lines: `after=-` then 25 to 225, every one with `since=2026-01-01T00:00:00.000Z limit=25`, the first three with `token=tok-1` and the rest with `token=tok-2` (the fourth page is refused once, then resent with the new token). `no-rejected-requests`, `tokens-issued-first-then-after-the-revoke` is exactly `issued tok-1`, `issued tok-2`, `one-unauthorized-request`, and `served-token-is-the-latest-issued`. Stored: 250 orders with the first-run cursor.
- **`search/touch` checks.** `serve --oauth2 --touch 3`. One search request `after=- since=2026-01-01T02:04:00.000Z limit=25 rows=5 token=tok-1`, `outcomes` has `orders:loaded:3`, the cursor moves to `2026-06-01T00:03:00.000Z` with boundary `[3]`, orders 1 to 3 are `refunded`, `orders-load-ids` has the seed and this run, one `issued` line and no `unauthorized` line.
- **`search/bad-secret` checks.** `run --search --oauth2 --client-secret wrong`. `customers` is a GET and carries the token too, so the token request fails first: `run-kind` is `["auth", false]`, `run-hint` names `clientId`, `run-outcomes` is `customers:failed`, `orders:skipped`, `token-refused-once` checks that the server logged one `refused token ` line, issues no token and serves no search request. The stored rows, cursor and load ids equal the `touch` step's.
- **`search/cancel-token` checks.** `serve --oauth2 --hang-token`, `run --search --oauth2`. When the server logs `hanging token` the script sends `SIGTERM` and waits for the run's `run-error` line, then calls `/release`. `run-exit` is 1 with the cancelled message, `run-kind` is `cancelled`, `run-retryable` is `true`, `run-outcomes` is `customers:failed`, `orders:skipped`, `run-stopped-before-release`, no search request is served, and the stored data equals the `touch` step's.
- **Single-process mutation coverage.** POST body parameter placement and OAuth2 401 token refetch are single-process REST behaviors covered by Vitest and Stryker (`vp run mutate`), not `mutations/`.

## Gotchas

- The token is shared across resources of one `rest()` client, so the `customers` GET triggers the token fetch, not the first search request. A bad secret therefore fails `customers`, not `orders`.
- Each step starts a new server, so token numbering restarts at `tok-1` in every step.
- `--revoke-after` counts successful search responses only. The refused request is not counted and is not a `served` line.
- `abandoned token request` in a server log means the cancelled run's token request was released after the client had already gone away.
