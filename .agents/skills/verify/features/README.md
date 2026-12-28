# datatap verification map

This directory is the maintained source for proving datatap's user-facing behavior with real runs. The user is an app developer whose program calls `datatap({ destination }).run(resources)`. Read this index, then use the matching feature file as the recipe. The harness and scripts are described in [`../SKILL.md`](../SKILL.md).

## Baseline preconditions

- Run from the repo root after `vp install`. `node verify/pipeline.ts nope` prints usage with exit code 2.
- SQLite: a database path that does not exist yet, in the scratchpad or `.verify-evidence/`.
- DuckDB: the same, a path that does not exist yet. `journeys.sh --duckdb <base>.duckdb` gives each journey its own `<base>-<journey>.duckdb`. It skips `overlap-subset`, `overlap-concurrent` and `cancel-commit` and prints why: DuckDB lets one process write a file, and its `COMMIT` never waits. Its same-process overlap runs through `run --hold-api` in `overlap-locked` and `cancel-lock`.
- Postgres: `verify/scripts/postgres.sh up` printed a URL, and each run uses a fresh `--schema`. The `sql-source-postgres` and `sql-source-changes` journeys also read their source tables from a Postgres server (`--source-postgres URL`, else the `--postgres` URL), each in a schema of its own. `sql-source-changes` needs that server to run with `wal_level=logical`, which `postgres.sh up` sets, and leaves one replication slot on it.
- MySQL: `verify/scripts/mysql.sh up` printed a URL (Docker running). `journeys.sh --mysql <url>` gives each journey its own database and runs every journey Postgres runs. The `sql-source-mysql` and `sql-source-changes-mysql` journeys read their source tables from a MySQL server (`--source-mysql URL`, else the `--mysql` URL), each in a database of its own.
- ClickHouse: `verify/scripts/clickhouse.sh up` printed a URL (Docker running). `journeys.sh --clickhouse <url>` makes one database per journey, runs every journey except `cancel-lock` (no lock to wait on), and adds `pending-apply`, `pending-final` and `crash-open-stage`.
- Redis: `verify/scripts/redis.sh up` printed a URL (Docker running). `journeys.sh --redis <url>` gives each journey its own key prefix on that server, runs `crash-open-stage` as ClickHouse does, and skips `drift`, `overlap-locked`, `cancel-lock` and `cancel-commit` with a reason: the destination observes no real table, takes no lock, and its commit is one script.
- Filesystem: a directory path that does not exist yet, passed to `--filesystem <dir>` with `--format jsonl` (default) or `--format parquet`. `journeys.sh` gives each journey `<dir>/<journey>`, runs `crash`, `resume`, `deadline`, `incremental`, `failure`, `schema`, `overlap-concurrent`, `cancel`, `destination-failure`, `dependent`, `dependent-drop`, `dependent-concurrent`, `search`, `graphql`, `graphql-resume`, `graphql-throttled`, `graphql-dependent`, `graphql-nested`, `deletes`, the seven `sql-source-*` journeys, `sql-source-tables` and `file-source`, and skips any other requested journey with a reason.
- S3: `verify/scripts/floci.sh up` printed a local Floci endpoint URL for `--s3 <url>` (or `--s3 aws` with AWS credentials for real S3), with `--format jsonl` or `--format parquet`. `journeys.sh` creates a fresh bucket per journey and runs the same journey set as `--filesystem`.
- The fixture API is started by this run (`serve`) and killed by this run, and the SQL source journeys make their source databases themselves (`seed-source`). Never point the harness at an API or database the user owns.

## Driving conventions

- Start each recipe from an empty database unless its preconditions say otherwise.
- Wait for server log lines (`listening`, `hanging`, `failing`) instead of sleeping. `GET /release` on the fixture server answers every hanging request.
- Run the harness with `node`, not `vpx`, so the PID you `kill -9` is the process that runs datatap.
- Run each recipe on SQLite, Postgres, MySQL, DuckDB, ClickHouse, Redis and files (`--filesystem` in `jsonl` and `parquet`, plus `--s3`) for the journeys each destination runs, when the change touches a destination or the engine. A result on one destination does not prove the other.

## Proof and skip reporting

- A proof is `journeys.sh` output: every `PASS`/`FAIL` line, the pass and fail counts, and the evidence folder with the server log, run log (`progress`, `result` or `run-error`, `exit-status`) and `.dump.json` of each step.
- The checks read stored state, not only `result`: `rows` vs `distinctIds` (duplicates), the stored cursor vs `maxCursor` (cursor ahead of data), `loadIds` (which runs wrote rows), and the stored schema. A journey that only finishes proves nothing; a step is verified when all its checks pass.
- `mutate.sh` shows which known bugs each check catches. Quote `matrix.json` when someone asks whether a journey would notice a regression.
- Name the feature ID and destination with every artifact.
- If a journey cannot run (Docker down, port blocked), report the command and the unmet precondition. Do not report it as verified through the other destination.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior, then exactly four H2 sections: `Sub-features`, `How to get to it (user POV)`, `Driving it with verify/pipeline.ts`, `Gotchas`.

## Features

- [Crash recovery](./crash-recovery.md): a run killed mid-resource keeps the rows up to its last checkpoint and a `progress` position, and the rerun continues there and loads everything once.
- [Resumable runs](./resumable-runs.md): a kill after two checkpoints and a run with `--deadline` resume from the stored next page and end in the state of one uninterrupted run.
- [Windows](./windows.md): a backfill split into parallel time windows stores each record once, resumes every window after a kill, and an incremental run ignores the windows.
- [Incremental merge](./incremental-merge.md): the cursor and boundary skip loaded records, upserting updated records by key on every destination.
- [Failure outcomes](./failure-outcomes.md): an API failure rejects with a `RunError` that lists per-resource outcomes and keeps the failed resource's checkpoints.
- [Schema and write modes](./schema-and-write-modes.md): inferred column types, flattening, `replace`, `merge`, JSONL/Parquet file encoding and `fullRefresh`.
- [Overlapping runs](./overlapping-runs.md): two runs at once keep each other's cursors and never duplicate rows. On DuckDB the runs share one process and queue on a per-table semaphore; on filesystem and S3 they use optimistic concurrency and a losing run cleans up its files and exits as retryable `transient`.
- [Cancellation](./cancellation.md): aborting the run's `signal` rejects with a retryable `RunError`, keeps the resource in progress's checkpoints, stops a lock wait at once, and reports a resource whose commit completed as `loaded`.
- [Destination failures](./destination-failures.md): a bad Postgres or MySQL password, a refused or dropped Postgres or MySQL connection, a SQLite lock timeout, a DuckDB file held by another process, a locked local filesystem state file, and a missing or unreachable S3 bucket, a bad ClickHouse password or refused ClickHouse connection, and a refused Redis connection reject with a `kind`, `retryable` and `hint`, not `unknown`.
- [Pending commits (ClickHouse)](./pending-commits.md): a run killed between a ClickHouse commit's state marker and the move of its rows leaves a pending commit, and the next run applies it and ends in the state of one uninterrupted run.
- [Dependent resources](./dependent-resources.md): a REST resource with a `parent` loads each parent record's children in parent order, tags them with the parent's field, and keeps its own cursor.
- [POST endpoints and OAuth2](./post-and-oauth2.md): a POST resource sends its cursor and paging params in the JSON body, and an OAuth2 client-credentials token is fetched once, refetched after a 401, and fails with an `auth` error on a bad secret.
- [GraphQL source](./graphql.md): a `graphql()` resource pages through a Relay connection with `after`, sends its cursor as a variable, resumes from a stored request after a kill, retries a `THROTTLED` answer, fails a page whose `errors` come next to `data`, loads the children of a GraphQL parent, and fails a record whose nested connection has more pages.
- [Table drift](./drift.md): a table dropped by hand is created again and loaded from the beginning, a changed merge key works after the table is dropped, a table with rows and no state is refused and keeps its rows, and an empty table made by hand is adopted, on SQLite, Postgres, MySQL, DuckDB and ClickHouse (filesystem, S3 and Redis have no separate table).
- [Deletes](./deletes.md): a merge resource with `deleted` removes the rows of records the source marks as deleted, keeps a key that comes back, moves the cursor on a deletion, reports `deletedCount`, and a second run changes nothing.
- [SQL sources](./sql-sources.md): a table read from SQLite, Postgres, MySQL or DuckDB loads once in keyset pages, an incremental run loads exactly the changed rows, a run stopped by `--deadline` continues after its stored position, and the source database is never written.
- [File sources](./file-sources.md): a folder of CSV, JSON Lines, Parquet or Avro files loads once, a later run loads only the new file, a run with nothing new loads 0 rows, and the folder is never written.
- [Runtimes](./runtimes.md): the packed tarballs run a REST load on Node, Bun and Cloudflare Workers with Node built-ins turned off, and every destination's journeys pass with the pipeline on Bun.
