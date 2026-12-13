# Runtimes

An app developer installs `datatap` from npm and runs it on Node, Bun or Cloudflare Workers. The published tarballs load and run a REST pipeline on each of those runtimes, the Workers run needs no Node built-in, and on Bun every destination keeps the promises it keeps on Node.

## Sub-features

- `runtime-packed-node`, `runtime-packed-bun`, `runtime-packed-workers` an app that installs the packed tarballs loads `customers` and `orders` from the fixture API into `memory()`: 5 and 250 rows on the first run, 0 new orders on the second, each order stored once, flattened columns, the same 250 orders through `graphql()` from `POST /graphql`, the key that `redis()` gives a row, and an aborted `signal` rejects with a `RunError` of kind `cancelled`.
- `runtime-workers-no-node` the Workers run has `no_nodejs_compat` set, so a Node built-in imported by `datatap`, `datatap/rest`, `datatap/graphql` or `datatap/redis` (the entry points `verify/packed/smoke.ts` imports) fails the load with `No such module "node:..."`, whether or not the app reaches the code that uses it. Without that flag a current `compatibility_date` provides Node built-ins and the import would pass.
- `runtime-bun-journeys` every journey of every destination passes with the pipeline process on Bun.

## How to get to it (user POV)

- `npm install datatap`, then `bun app.ts`, or a Worker built with `wrangler` that calls `datatap({ destination }).run(resources)` in its `fetch` handler.

## Driving it with verify/pipeline.ts

Preconditions:

- `bun` on the `PATH` for the Bun runs. The Workers run needs nothing: `packed.sh` installs `wrangler` into its temporary app. Docker only for `--runtime bun` with the `postgres`, `mysql`, `clickhouse`, `redis` and `s3` destinations.

- **Packed tarballs.** `vp run verify:packed` (or `verify/scripts/packed.sh [--runtime node|bun|deno|workers]...`, default `node workers`). It builds and packs every package, installs the tarballs into a new app in a temporary directory with `pnpm` overrides, starts the fixture API and runs `verify/packed/main.ts` on each runtime, or `verify/packed/worker.ts` under `wrangler dev`. A runtime passes when every line it prints is `PASS <its user agent> <check>`, so a run on the wrong runtime fails.
- **Journeys on Bun.** `vp run verify:all -- --runtime bun`, or `verify/scripts/journeys.sh --runtime bun --sqlite <file>` for one destination. Only `run` moves to the named runtime: every other harness step (`serve`, `seed-source`, `check`, `create-bucket`, `create-database`, `drop-idle`, `edit` and the helpers `wait-blocked`, `hold-commits` and `hold-moves`) stays on Node. `journeys.sh` first asks the runtime for its user agent (`pipeline.ts runtime`), prints it as `runtime: Bun/<version>` and exits 2 when it is not the runtime you named.

## Gotchas

- The packed app runs `memory()` only. No destination is checked on Workers. A run by hand loaded the fixture into Postgres from a Worker with `nodejs_compat`, and the S3 storage failed there inside `@aws-sdk/client-s3` (`DOMParser is not defined`): neither is gated.
- CI runs `verify:packed` on Node and Workers only, and nothing on Bun: Bun is close enough to Node that a Bun-only break is unlikely. The Bun checks are run by hand. On 2026-12-12 `vp run verify:all -- --runtime bun` passed every destination on Bun 1.4.5 with the same counts as on Node: SQLite 1036, DuckDB 918, filesystem JSONL and Parquet 861 each, Postgres 999, MySQL 999, ClickHouse 1203, Redis 1091 and S3 869 checks. After `file-source` joined, `vp run verify:all -- --destination sqlite --runtime bun` passed 968 checks on Bun 1.4.5 on 2026-12-12. That is the Node SQLite count of a full `verify:all` (1124) without `sql-source-postgres` and `sql-source-mysql`, which skip unless a Postgres and a MySQL source are given, as the full run does.
- `--runtime deno` works in both scripts and CI does not run it. On Deno 2.9 the journeys of every destination but ClickHouse, Redis and MySQL, which joined later and have not run on Deno, pass (the GraphQL, `file-source` and `sql-source-tables` journeys are newer than that run and have not run on Deno either) except 12 lock checks on SQLite (`overlap-locked`, `overlap-concurrent`, `cancel-lock`, `cancel-commit`, `destination-failure`): Deno's `node:sqlite` leaves `errcode` off the errors `exec()` throws, so `datatap/sqlite` does not see that the database is busy and fails with `database is locked` without waiting.
- The `wrangler` version is pinned in `packed.sh`, outside the workspace lockfile, so Dependabot does not raise it.
