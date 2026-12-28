---
name: verify
description: Drive datatap the way an app developer does and prove behavior with real runs. Runs real REST-to-SQLite, REST-to-Postgres, REST-to-MySQL, REST-to-DuckDB, REST-to-ClickHouse, REST-to-Redis or REST-to-files (local directory or S3 on Floci) loads against a local fixture API (REST, or `graphql()` from `datatap/graphql` over one POST endpoint), and real SQLite, Postgres, MySQL or DuckDB source tables (`sqliteSource`, `postgresSource`, `mysqlSource`, `duckdbSource`) or a folder of CSV files and one Avro file (`filesystemSource` from `datatap/filesystem`) into any of those destinations with incremental sync and `--deadline` resume. Can SIGKILL a run mid-resource, inject a 503 or overlap two runs, and checks the stored rows, cursors and state itself (one PASS or FAIL line per check, non-zero exit on any FAIL). Use to prove a change to the engine, a destination, datatap/rest or a SQL source works outside unit tests, to reproduce a data-loss, duplicate or cursor bug, or before claiming a run-lifecycle fix is done.
---

# Verify datatap

datatap is a library, so its user surface is a program that calls `datatap({ destination }).run(resources)`. This skill drives that program for real: a real HTTP server, a real `datatap/rest` source or a real SQL source database, a real SQLite file, DuckDB file, Postgres 17 database, MySQL 8.4 database or ClickHouse server, real process kills. Unit tests (MSW, `memory()`) are not proof of the run lifecycle; this is.

Paths below are relative to the repo root. Run everything from the repo root.

## Pieces

| Piece                                        | What it does                                                                                                                                                                                                                                  |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verify/pipeline.ts`                | The harness, type-checked by `vp check` so it tracks the public API. Commands: `serve`, `run`, `seed-source`, `source-fingerprint`, `source-grants`, `dump`, `check`, `edit`, `create-bucket`, `create-database`, `wait-blocked`, `drop-idle`, `hold-commits`, `hold-moves`. Run it with plain `node` (Node 26 strips types), not `vpx`, so the PID you kill is the pipeline process itself. |
| `verify/checks.ts`                  | The expected end state of every journey step, as code (`resume.checks.ts`, `windows.checks.ts`, `dependent.checks.ts` and `search.checks.ts` hold the steps of those journeys). `check <journey>/<step>` runs these against the database and the step's logs.                                                                                                          |
| `verify/server.ts`, `verify/options.ts` | The fixture server (`serve`) and the shared option table. |
| `verify/sql-source/`                | The SQL and file sources: `database.ts` (`seed-source`: creates and changes the source tables with the plain `node:sqlite`, `pg`, `mysql2` and `@duckdb/node-api` clients, never datatap, and counts the rows of every source table for the untouched-source checks; for `--source-files` it calls `files.ts`), `files.ts` (writes and counts the CSV files and copies the `fixtures/events.avro` fastavro file of the `file-source` journey), `tables.ts` (the `customers` and `orders` resources each source kind reads, and the resources `tables()` discovers for `run --discover`), `mutations.ts` (the rounds of `seed-source --mutate`), `reader.ts` (the read-only MySQL user, its grants, and the fingerprint of the source before and after a run), `checks.ts` (the steps of the `sql-source-*` journeys and of `sql-source-tables`), `changes.checks.ts` (the steps of `sql-source-changes-mysql` and `sql-source-changes-ducklake`) and `file-source.checks.ts` (the steps of `file-source`).                                                                                                          |
| `verify/drift/`                     | The `drift` journey: `edit.ts` (the `edit drop-table\|drop-state\|create-table TABLE` command, which changes a SQLite, Postgres, MySQL, DuckDB or ClickHouse destination with the plain client of the database, never datatap) and `checks.ts` (its steps). `run --order-key id,customer_id` gives `orders` a composite primary key. |
| `verify/deletes/`                   | The `deletes` journey's checks (`checks.ts`). The fixture side is `serve --retire K [--revive J]` and the harness side is `run --deletes`; every snapshot lists `orderIds`.                                                                          |
| `verify/checker.ts`                 | The check primitives (`Checker`): rows and distinct ids, load ids, cursor, state resources, exit codes, the cancelled outcome.                                                                                                                |
| `verify/report.ts`                  | Parses run logs (`result`, `run-error`, `progress`) and the stored state into typed values for the checks.                                                                                                                                   |
| `verify/scripts/journeys.sh`  | Runs every journey end to end against fresh databases, checks each step, and exits 1 if any check fails.                                                                                                                                      |
| `verify/scripts/packed.sh`, `verify/packed/` | Packs every package, installs the tarballs into a new app in a temporary directory and runs a REST load into `memory()` on Node and Cloudflare Workers (`--runtime bun` by hand) (`wrangler dev`, Node built-ins off). `vp run verify:packed`. |
| `verify/scripts/mutate.sh`    | Proves the journeys catch bugs: applies each patch in `mutations/` to a throwaway copy of the repo, runs `journeys.sh`, and records CAUGHT or MISSED in `matrix.json`.                                                                          |
| `verify/scripts/postgres.sh`  | Starts, checks and removes a disposable `postgres:17-alpine` container named `datatap-verify-pg` on a random localhost port.                                                                                                                  |
| `verify/scripts/mysql.sh`     | Starts, checks and removes a disposable `mysql:8.4` container named `datatap-verify-mysql` on a random localhost port with the root password `verify`. `up` is ready once `mysqladmin ping` answers over TCP inside the container. |
| `verify/mysql/` | The MySQL destination's harness side: `--mysql URL [--database NAME]` (`target.ts`, a `mysql2` connection; `--database` defaults to `verify`), `wait-blocked` and `drop-idle` (`admin.ts`) and `hold-commits` (`hold-commits.ts`). The snapshot lives in `verify/snapshot.ts` with the other SQL ones, and every check is the Postgres one: `verify/checks.ts` has no MySQL branch. |
| `verify/scripts/floci.sh`     | Starts, prints the URL of and removes a disposable `floci/floci:2.6.0` S3 emulator named `datatap-verify-floci` on a random localhost port.                                                                                                   |
| `verify/scripts/clickhouse.sh` | Starts, checks and removes a disposable `clickhouse/clickhouse-server:25.8-alpine` container named `datatap-verify-ch` on a random localhost port with the password `verify`. `up` is ready only once a real `SELECT` over HTTP answers (`/ping` answers while the image still runs its init scripts). |
| `verify/clickhouse/` | The ClickHouse destination: `--clickhouse URL [--database NAME]` (`target.ts`, `query.ts`), the snapshot (`snapshot.ts`), the ClickHouse-only steps and the `no-unaccounted-rows` and `no-leftover-stages` invariants (`checks.ts`) and `hold-moves` (`hold-moves.ts`). The snapshot reads merge tables with `FINAL`, reads each table's state from the comment of its newest `_datatap_state__<table>__v<n>` marker, and lists `strays`: stage tables (`stage:`), a pending commit (`pending:`), unknown tables (`unknown:`) and rows that no state accounts for (`rows-ahead-of-state:`, `rows-without-state:`). |
| `verify/scripts/redis.sh` | Starts, checks and removes a disposable `redis:8-alpine` container named `datatap-verify-redis` on a random localhost port. `up` is ready once `PING` answers. |
| `verify/redis/` | The Redis destination: `--redis URL [--key-prefix NAME]` (`target.ts`, a node-redis client that connects at the first command), the snapshot (`snapshot.ts`: the rows of each table through its index, the state hash, and as strays every stage key, every row key in no index and every index member without a key), and the `overlap-concurrent/race`, `destination-failure/refused` and `crash-open-stage` steps and the `no-unindexed-or-missing-keys`, `every-stage-expires` and `no-leftover-stages` invariants (`checks.ts`). A stage key with no TTL is the stray `immortal-stage:<tx>`. |
| `verify/filesystem.ts`, `verify/filesystem.checks.ts` | The files destination: `--filesystem DIR` (`localDirectory`) or `--s3 URL --bucket NAME` (`s3()` on Floci, or on real S3 with `--s3 aws`), with `--format jsonl|parquet` (default `jsonl`). The snapshot reads each table's state object (`_datatap/<table>.json`) and decodes each file its manifest lists as JSON Lines or Parquet based on file extension, and lists every data file that no manifest lists (`strays`). |

The harness builds two resources from one `rest()` source:

- `customers`: 5 records, `write: "replace"`, `primaryKey: "id"`, a nested `address` object (flattens to `address__city`, `address__zip`).
- `orders`: 250 records by default, `write: "merge"`, `primaryKey: "id"`, `cursor: { field: "updated_at", param: "since", start: "2026-01-01T00:00:00.000Z" }`, `Link`-header pagination, 25 per page. Ids come in pairs that share an `updated_at`, so the boundary logic is exercised. `items` is an array (becomes a `json` column).

With `run --notes` the run loads `customers` and a dependent resource `notes` instead of `orders`:

- `notes`: `path: "customers/{id}/notes"`, `parent: customers`, `include: ["id"]`, `write: "merge"`, `primaryKey: "id"`, `cursor: { field: "updated_at", param: "since", start: "2026-01-01T00:00:00.000Z" }`. The fixture serves 3 notes per customer (id `customer * 100 + n`, so the stored `_customers_id` must equal `id / 100`), two per page behind a `Link` header. `serve --grow K` adds K newer notes per customer, and `serve --fail-notes-of N` answers customer N's notes with a 503. `run --drop-customer N` gives `customers` a `filter` that drops customer N.

With `run --search` the run loads `customers` and a POST `orders` resource instead of the GET one: `path: "orders/search"`, `method: "POST"`, `body: { limit: 25 }`, `dataPath: "results"`, a `cursor` paginator (`paging.next.after` into the body key `after`), and the same incremental `cursor` as the GET resource, so `since` goes into the body. `POST /orders/search` answers 400 to anything that is not a JSON POST without a query string. `run --oauth2` builds the `rest()` client with `oauth2ClientCredentials` against `POST /oauth/token` (client `verify`, secret `verify-secret`, or `--client-secret`); `serve --oauth2` then requires the latest issued token on `/orders/search`, `--revoke-after K` stops accepting the current token once after K served search responses, and `--hang-token` makes the token endpoint hang until `/release`.

With `run --graphql --notes` the run loads `customers` and its child `notes` through `graphql()`, and with `run --graphql --nested` it loads `customers` with a nested `notes` connection that has more pages. With plain `run --graphql` the run loads `customers` through REST and `orders` through `graphql()` from `datatap/graphql` against `POST /graphql`, with the same `write`, `primaryKey` and `cursor` as the REST resource (the cursor goes into the variable `updatedSince`, the page into `after`, `first` is 25) and `retry: { maxRetries: 3, baseDelayMs: 20, maxDelayMs: 100 }`. The fixture answers a Relay connection over the same orders, and the server's `hang-on-page` also hangs a `/graphql` page. `serve --throttle N [--throttle-after K]` answers GraphQL requests K+1 to K+N with HTTP 200 and a `THROTTLED` error, and `serve --partial-on-page N` answers page N with `data` next to an `errors` entry. See [GraphQL source](features/graphql.md).

With `run --source-sqlite FILE`, `--source-postgres URL [--source-schema NAME]`, `--source-mysql URL [--source-schema NAME]`, `--source-duckdb FILE` or `--source-files DIR` in place of `--api`, the run loads the same two resources (and `events` from `--source-files`) from a SQL source database (or, for `--source-files`, a folder of CSV files and one Avro file, see [File sources](features/file-sources.md)) that `seed-source` filled with the fixture's records, through `sqliteSource`, `postgresSource`, `mysqlSource` or `duckdbSource` and their `.table(name, options)`. On MySQL `--source-schema` names the database (default `verify`):

- `customers`: 5 rows, `write: "replace"`, `primaryKey: "id"`, flat columns (`address_city`, `address_zip`).
- `orders`: 250 rows by default, `write: "merge"`, `primaryKey: "id"`, `cursor: { field: "updated_at", start: "2026-01-01T00:00:00.000Z" }`, and a `json` `items` column (a text column on SQLite). `updated_at` is `timestamptz` on Postgres and DuckDB, `timestamp(6)` on MySQL and ISO text on SQLite. Both tables read in keyset pages of `--page-size` rows (default 25), so with `--batch-size 50` the engine checkpoints after every second page. `seed-source --touch K` gives orders 1..K a newer `updated_at` and `status: "refunded"`, and `--grow K` inserts K newer orders, as `serve --touch` does for the API (`serve --grow` only grows notes). The harness never opens the source database for writing during `run`, and the `check` of these journeys fails if the source gained a table such as `_datatap_state`.

ClickHouse is driven through one database per journey (`verify_<epoch>_<pid>_<journey>`, made with `create-database`). The marker tables, stage tables and target tables all live in it, so the snapshot and the leftover check see the whole destination. `hold-moves` is an HTTP proxy in front of the server: it withholds the next `ALTER TABLE <stage> MOVE PARTITION` (or `REPLACE PARTITION`) statement of one table and never forwards it, so a run is blocked after its state marker was recorded and before its rows moved. The journey then `SIGKILL`s the run, which leaves a pending commit for the next run to finish.

Redis is driven through one key prefix per journey (`verify_<epoch>_<pid>_<journey>`) on one server, with the default key of each table (`<prefix>:<table>:<id>`). Every Redis step checks `no-unindexed-or-missing-keys` and `every-stage-expires` (each stage hash has a TTL), and every step of a journey that kills no run also checks `no-leftover-stages`: a killed run leaves its stage hash until its one-hour TTL.

Files destinations support `write: "merge"` by rewriting overlapping files by primary key and deleting replaced files after committing the new manifest. Every files step also checks `no-stray-files`: no data file outside the manifest.

The run uses `batchSize: 50` (override with `run --batch-size N`). `orders` yields a position after each 25-row page, so the engine commits after every second page, and the crash at page 4 lands after the first checkpoint: 50 rows and a `progress` position that names page 3 are committed. `run --no-checkpoints` drops the positions of `orders`, so its transaction stays open while the source hangs (the lock journeys need that), and `run --deadline <ms>` stops a resource at the first position after the budget. `serve --page-delay-ms N` delays every `/orders` page. A resumed run follows the stored absolute URL, so the rerun's server must listen on the same port (`serve --port`). Client retries are off (`maxRetries: 0`), so an injected failure fails the run at once.

## Launch

SQLite and DuckDB need nothing: pass a file path that does not exist yet. Use the scratchpad or `.verify-evidence/`, never a file the user owns.

Postgres needs Docker running:

```sh
verify/scripts/postgres.sh up      # prints the connection URL once Postgres accepts TCP connections
```

The container runs with `wal_level=logical`, which the `sql-source-changes` journey needs. A Postgres you start another way must set it too, or that journey fails.

`up` waits for `pg_isready` over TCP inside the container. The image's init phase listens only on a Unix socket, so this does not report ready until init has finished. `up` refuses if the container already exists: another agent may be using it. Set `DATATAP_VERIFY_PG=<other-name>` to run a second one side by side. `journeys.sh` gives each journey its own schema (`verify_<epoch>_<pid>_<journey>`), so runs in one container do not interfere either.

MySQL needs Docker running:

```sh
verify/scripts/mysql.sh up      # prints the connection URL once mysqladmin ping answers over TCP
```

`up` refuses if the container already exists. Set `DATATAP_VERIFY_MYSQL=<other-name>` to run a second one side by side. The URL carries the password and `allowPublicKeyRetrieval=true`: `mysql://root:verify@127.0.0.1:<port>/verify?allowPublicKeyRetrieval=true`. `journeys.sh` gives each journey its own database (`verify_<epoch>_<pid>_<journey>`, passed as `--database`), which the destination creates on its first run. A MySQL database plays the part of a Postgres schema.

ClickHouse needs Docker running:

```sh
verify/scripts/clickhouse.sh up      # prints the connection URL once a query over HTTP is answered
```

`up` refuses if the container already exists. Set `DATATAP_VERIFY_CH=<other-name>` to run a second one side by side. The URL carries the password: `http://default:verify@127.0.0.1:<port>`.

Redis and S3 (on Floci) need Docker running:

```sh
verify/scripts/redis.sh up      # prints the connection URL
verify/scripts/floci.sh up      # prints the S3 endpoint URL
```

`up` refuses if the container already exists. Set `DATATAP_VERIFY_REDIS=<other-name>` or `DATATAP_VERIFY_FLOCI=<other-name>` to run a second one side by side.

## Doctor

Run this first whenever anything looks off:

```sh
node verify/pipeline.ts nope; echo "exit=$?"     # prints usage and exit=2: imports resolve and Node can run the harness
verify/scripts/postgres.sh doctor         # container status, image, server version, URL
verify/scripts/mysql.sh doctor            # container status, image, server version, URL
verify/scripts/clickhouse.sh doctor       # container status, image, server version, URL
verify/scripts/redis.sh doctor            # container status, image, server version, URL
docker info --format '{{.ServerVersion}}'                # Docker is up (Postgres, MySQL, ClickHouse, Redis and S3 on Floci)
```

If `node` fails to import `datatap`, run `vp install`. If the harness fails to type-check, the public API changed: fix `verify/pipeline.ts` first.

## Drive

All journeys, one command per destination:

```sh
verify/scripts/journeys.sh --sqlite "$SCRATCH/verify/verify.db"
verify/scripts/journeys.sh --postgres "$(verify/scripts/postgres.sh url)"
verify/scripts/journeys.sh --mysql "$(verify/scripts/mysql.sh url)"
verify/scripts/journeys.sh --duckdb "$SCRATCH/verify/verify.duckdb"
verify/scripts/journeys.sh --clickhouse "$(verify/scripts/clickhouse.sh url)"
verify/scripts/journeys.sh --redis "$(verify/scripts/redis.sh up)"
verify/scripts/journeys.sh --filesystem "$SCRATCH/verify/files"
verify/scripts/journeys.sh --filesystem "$SCRATCH/verify/files-parquet" --format parquet
verify/scripts/journeys.sh --s3 "$(verify/scripts/floci.sh up)"
AWS_PROFILE=<profile> verify/scripts/journeys.sh --s3 aws   # real S3: default credential chain and region
```

`--s3 aws` creates real buckets named `datatap-verify-<run>-<journey>` (listed in the evidence folder's `buckets.txt`) and does not delete them: empty and delete each one when the run is done. A run costs cents.

The files destinations (filesystem and S3) print `skipped` for `drift`: a table there is a manifest and a state object with no separate table to drop or make by hand. They run `crash`, `resume`, `deadline`, `incremental`, `failure`, `schema`, `overlap-concurrent`, `cancel`, `destination-failure`, `dependent`, `dependent-drop`, `dependent-concurrent`, `search`, `graphql`, `graphql-resume`, `graphql-throttled`, `graphql-dependent`, `graphql-nested`, `deletes`, the seven `sql-source-*` journeys, `sql-source-tables` and `file-source`, and print `skipped` with a reason for any other journey passed with `--journey` (those need a database lock, a held commit, or skip concurrent-window `SIGKILL` crash orphans). Each journey gets its own folder (`--filesystem`) or its own bucket (`--s3`, made with `node verify/pipeline.ts create-bucket --s3 URL --bucket NAME`). In `overlap-concurrent`, the losing run exits 1 as `transient` (a state conflict or a held local lock) after it removed its files. `destination-failure` holds the local lock file of `customers`' state object (`locked`), or points at a missing bucket (`no-bucket`) and a closed port (`unreachable`) on S3. The files destination has no connect step: on S3, `no-bucket` and `unreachable` fail on `customers`' state read, while on a local directory `locked` fails on `customers`' state write at commit (after uploading and then deleting its staged file). All three fail `customers` and skip `orders`.

DuckDB lets one process open a database file for writing, and takes a per-table in-process lock with no timeout, so `--duckdb` runs `drift`, `crash`, `resume`, `deadline`, `incremental`, `failure`, `schema`, `overlap-locked`, `cancel`, `cancel-lock`, `destination-failure`, `dependent`, `dependent-drop`, `dependent-concurrent`, `search`, `graphql`, `graphql-resume`, `graphql-throttled`, `graphql-dependent`, `graphql-nested`, `windows`, `deletes`, the seven `sql-source-*` journeys, `sql-source-tables` and `file-source`, and prints `skipped` with a reason for `overlap-subset`, `overlap-concurrent` (both start a second process on one file) and `cancel-commit` (a DuckDB `COMMIT` never waits). Its overlap between runs of one table lives in one process, so `overlap-locked` and `cancel-lock` start the holder run inside the waiting run's process with `run --hold-api <url>`. `destination-failure` runs the opposite case: a second process on a held file fails at connect.

The `sql-source-sqlite`, `sql-source-duckdb`, `sql-source-postgres` and `sql-source-mysql` journeys run on every destination, each with a fresh source database and a fresh destination (`resume` uses a second one, named `<journey>-resume`). They start no fixture server:

`sql-source-changes` also runs on every destination. It follows a Postgres table with `postgresSource().changes()`: `seed-source --changes` makes the source tables and a publication, `run --changes` loads them, `seed-source --churn` updates one row without touching its timestamp, deletes one and inserts one, and two more runs apply the changes and then load nothing. It leaves its replication slot, named like its source schema, on the server until `postgres.sh down`. [features/sql-sources.md](features/sql-sources.md) lists its checks.

`sql-source-changes-ducklake` also runs on every destination and needs no server: it follows a DuckLake table with `duckdbSource().changes()`, and DuckDB downloads its `ducklake` extension on first use. [features/sql-sources.md](features/sql-sources.md) lists its steps.

`sql-source-changes-mysql` also runs on every destination. It needs a MySQL source with `gtid_mode = ON` and `binlog_row_metadata = FULL` (`mysql.sh up` starts one so) and a source URL whose user may create a user and grant `REPLICATION SLAVE`. It leaves that user (`r_<epoch>_<pid>`) and its source database on the server until `mysql.sh down`. Without a MySQL URL it is skipped with a reason.

```sh
verify/scripts/journeys.sh --sqlite "$SCRATCH/verify/verify.db" --source-postgres "$(verify/scripts/postgres.sh url)" --source-mysql "$(verify/scripts/mysql.sh url)" --journey sql-source-sqlite --journey sql-source-duckdb --journey sql-source-postgres --journey sql-source-mysql
```

`vp run verify:all -- --runtime bun` runs every destination with the pipeline process on Bun. See [Runtimes](features/runtimes.md).

`vp run verify:all` starts Postgres first when it runs the `postgres` destination, and MySQL when it runs the `mysql` destination (`vp run verify:all -- --destination mysql` for MySQL alone), and passes their URLs to every destination run as `--source-postgres` and `--source-mysql`. A no-Docker run (`--no-docker`) therefore skips `sql-source-postgres`, `sql-source-changes`, `sql-source-mysql` and `sql-source-changes-mysql`. `--no-docker` cannot be combined with `--destination mysql`.

Options: `--source-postgres URL` (the server the `sql-source-postgres` and `sql-source-changes` journeys read, default the `--postgres` URL, then `$DATATAP_VERIFY_PG_URL`; each journey makes its own schema `verify_<epoch>_<pid>_sql_source_postgres_src` and refuses an existing table), `--source-mysql URL` (the same for `sql-source-mysql`: default the `--mysql` URL, then `$DATATAP_VERIFY_MYSQL_URL`; its source database is `verify_<epoch>_<pid>_sql_source_mysql_src`), `--format jsonl|parquet` (default `jsonl`, forwarded to `run` for `--filesystem` and `--s3`), `--runtime node|bun|deno` (default `node`; the runtime of every `run`, while `serve`, `seed-source` and `check` stay on Node), `--journey NAME` (repeatable; default all), `--evidence DIR` (default `.verify-evidence/journeys-<timestamp>/`). With `--sqlite` or `--duckdb`, each journey gets its own file next to the one you name (`verify-crash.db`, `verify-incremental.db`, ... for SQLite, `verify-crash.duckdb`, ... for DuckDB), and the script refuses a path that already exists.

ClickHouse runs every journey except `cancel-lock` (the destination takes no lock, so a second run has nothing to wait on) and adds `pending-apply` and `pending-final`, which no other destination has, and `crash-open-stage`, which only Redis also runs. `overlap-locked` ends in one winning run and one loser that fails with the transient hint that its stage was dropped by another run of the same table. In `overlap-concurrent` the loser may also fail on the state marker, or both runs may win. Every ClickHouse step also checks `no-unaccounted-rows`: no `rows-ahead-of-state:`, `rows-without-state:` or `unknown:` stray in the snapshot (`drift/no-state`, which drops the marker tables while the rows stay, expects exactly `rows-without-state:customers:5`). Every step that ends cleanly (not a `/kill` step, not `cancel-commit/race`) also checks `no-leftover-stages`: no `_datatap_stage__*` table is left behind.

MySQL runs every journey Postgres runs: all but the three ClickHouse-only ones, and `sql-source-postgres` only with a Postgres URL. Every check is the Postgres one, and the outcomes match, but the destination gets there differently, so read these before you trust a MySQL result by analogy:
- **Rows wait in a temporary table.** `insert` and `upsert` write only to the connection's temporary `_datatap_stage`. The commit applies the schema changes first (`CREATE TABLE`, `ALTER TABLE ... ADD COLUMN`, which MySQL commits on its own), then deletes for `replace`, moves the staged rows with `INSERT ... SELECT` and writes the state in one `START TRANSACTION ... COMMIT`. A killed, failed or cancelled run leaves no `orders` table on a fresh database because the table is created only at commit, not because a rollback removed it. The temporary table dies with the session, so the snapshot has no strays to list.
- **The table lock is `GET_LOCK`.** A claim waits in `GET_LOCK(SHA2(CONCAT_WS('/', 'datatap-table', <database>, <table>), 256), -1)` with no timeout. `wait-blocked --mysql URL --database NAME` returns once `performance_schema.processlist` shows a session of that database in `User lock` or `Waiting for ... lock`, so the lock journeys (`overlap-locked`, `cancel-lock`, `cancel-commit`) wait for the real lock wait as they do on Postgres, and run one at a time (`PG_SERIAL_JOURNEYS`).
- **`cancel-commit` holds a table, not a trigger.** `hold-commits --mysql URL --database NAME` takes `LOCK TABLES <database>.customers WRITE`, so the commit's `DELETE FROM customers` waits in `Waiting for table metadata lock`. After `SIGTERM` and the holder's release the commit completes: `customers:loaded:5`, `orders:skipped`.
- **`destination-failure` steps are `auth`, `refused`, `dropped`, `recover`.** `drop-idle --mysql URL --database NAME` kills the connection that holds `orders`' `GET_LOCK` (`IS_USED_LOCK`), not an idle-in-transaction backend, and still prints `dropped 1 idle-in-transaction connection(s)`. The run then fails on its next stage write (`mysql failed to upsert rows: Connection lost`).

Redis skips `drift` (each row is a key and the state is one hash, so there is no separate table to drop or make by hand) and runs `windows`, `crash`, `crash-open-stage`, `resume`, `deadline`, `incremental`, `failure`, `schema`, `overlap-subset`, `overlap-concurrent`, `cancel`, `destination-failure`, `dependent`, `dependent-drop`, `dependent-concurrent`, `search`, `graphql`, `graphql-resume`, `graphql-throttled`, `graphql-dependent`, `graphql-nested`, `deletes`, the seven `sql-source-*` journeys, `sql-source-tables` and `file-source`. It skips `overlap-locked` and `cancel-lock` (the destination takes no lock) and `cancel-commit` (a commit is one script that Redis runs to its end). `overlap-concurrent` ends with at least one committed run, and a loser fails as `transient` with the `StateConflict` hint.

| Journey              | Steps                  | What it drives                                                                                                                         |
| -------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `crash`              | `kill`, `rerun`        | `kill -9` while orders page 4 hangs, after one checkpoint; then a rerun on the same port that resumes at page 3.                       |
| `resume`             | `kill`, `rerun`        | `kill -9` while orders page 6 hangs, after two checkpoints (100 rows, `progress` at page 5); the rerun requests pages 5 to 10 only.    |
| `deadline`           | `finish`               | `run --deadline 550` against a 120 ms page delay, repeated until `loaded`: `partial` runs stop at a position and the next run continues. |
| `incremental`        | `seed`, `touch`, `repeat` | A full load; the API updates orders 1–3 (`--touch 3`); a run with no new data.                                                       |
| `failure`            | `fail`, `recover`      | Orders page 3 answers 503 after one checkpoint; then a run that resumes at page 3.                                                     |
| `schema`             | `first`, `replace`, `full-refresh` | Inferred columns and types; a second run (replace empties `customers`); `--full-refresh`.                                 |
| `overlap-subset`     | `race`, `settle`       | Run B (`--only customers`) waits on `/customers` while run A loads everything; then B finishes. A must not lose its `orders` cursor.   |
| `overlap-locked`     | `race`, `settle` (DuckDB adds `other-table`) | Run B (`--no-checkpoints`) holds the `orders` transaction (page 4 hangs) while run A reaches `orders`; B is released once A waits on a lock (Postgres and MySQL: `wait-blocked`; SQLite: once A has fetched `customers`; DuckDB: once A's server has served `/orders` page 2, with B in A's process). DuckDB `other-table`: a `customers`-only run finishes while B holds `orders`. |
| `overlap-concurrent` | `race`, `settle`       | Two full runs with `--no-checkpoints` start together on a fresh database.                                                              |
| `cancel`             | `abort`, `rerun`       | `SIGTERM` while orders page 4 hangs, after one checkpoint; then a rerun that resumes at page 3.                                         |
| `cancel-lock`        | `race`, `settle`       | Run B (`--no-checkpoints`) holds the `orders` lock (page 4 hangs); run A waits on it and gets `SIGTERM` (on DuckDB B runs in A's process and ignores it); then B is released. |
| `cancel-commit`      | `seed`, `race`, `settle` | `hold-commits` makes the `customers` commit wait (Postgres: a deferred trigger on an advisory lock; MySQL: `LOCK TABLES customers WRITE`; SQLite: an open reader); the run gets `SIGTERM` while it waits, then the holder lets go. |
| `destination-failure` | SQLite: `race`, `settle`. DuckDB: `held`, `settle`. Postgres and MySQL: `auth`, `refused`, `dropped`, `recover`. ClickHouse: `auth`, `refused`, `recover`. Redis: `refused`, `recover`. Filesystem: `locked`, `recover`. S3: `no-bucket`, `unreachable`, `recover` | SQLite: run A times out (`--busy-timeout-ms 300`) on B's write lock. DuckDB: run A, a second process, fails at connect while B holds the file. Postgres and MySQL: a run with a wrong password, one against a closed port, and one whose connection the server ends mid-run. ClickHouse: a URL with a wrong password and one against port 1. Filesystem: a held `.lock` file on `customers`' state object. S3: a missing bucket and a closed endpoint port. Redis: a run against port 1. |
| `dependent`          | `fail`, `recover`, `grow`, `repeat` | `notes` per customer: customer 3's notes answer 503 after earlier notes were written in batches of two; a clean run; a run with one new note per customer; a run with nothing new. |
| `dependent-drop`     | `run`                  | `customers`' `filter` drops customer 2 (`--drop-customer 2`); `notes` must skip customer 2 entirely. |
| `dependent-concurrent` | `run`                | `rest({ concurrency: 3 })` against a server that holds notes requests until three are open (`--gate-notes 3`); every note is stored once with its parent id. |
| `search`             | `seed`, `touch`, `bad-secret`, `cancel-token` | `orders` read through `POST /orders/search` with the cursor and page in the JSON body, behind OAuth2 client credentials: a token revoked mid-run (`--revoke-after 3`) is refetched and the request resent; a changed order; a wrong secret; `SIGTERM` while the token request hangs (`--hang-token`). |
| `graphql`, `graphql-resume`, `graphql-throttled`, `graphql-dependent`, `graphql-nested` | `seed`, `touch`, `repeat`; `kill`, `rerun`; `retry`, `partial`; `run`; `run` | `orders` read through `graphql()` from `POST /graphql`, with the cursor in `updatedSince` and the page in `after`: a full load over ten pages and an incremental run that merges the three touched orders; a `kill -9` while page 6 hangs and a rerun that sends the stored request (`after` 100) and ends in the uninterrupted state; two `THROTTLED` answers on page 5 that are retried with the same `after`; a page with `data` next to `errors` that fails the run as `data` and stores nothing from that page. `graphql-dependent` loads `notes` as a child of GraphQL `customers` (`parent`, `parentVariables`, `include`) over two pages per customer, and `graphql-nested` fails the run as `data` when a customer's nested `notes` connection has `hasNextPage: true`. |
| `deletes`            | `seed`, `retire`, `revive`, `repeat` | `orders` with `deleted: (row) => row.deleted === true`: a full load; the API serves orders 1 to 5 again marked deleted (`serve --retire 5`), and the run removes them and moves the cursor; orders 1 and 2 come back live (`--revive 2`) and are stored again; a run with nothing new. Runs on every destination. See [Deletes](features/deletes.md). |
| `sql-source-sqlite`, `sql-source-duckdb`, `sql-source-postgres`, `sql-source-mysql` | `load`, `touch`, `repeat`, `resume` | `orders` and `customers` read from a SQLite, DuckDB, Postgres or MySQL source database into the destination you passed. `load`: 250 orders in pages of 25, batch 50, five checkpoints. `touch`: after `seed-source --touch 3 --grow 2` the run loads exactly the 5 changed orders. `repeat`: nothing changed, 0 loaded. `resume`: a fresh destination and `run --page-size 5 --deadline <ms>` until `loaded`, the deadline starting at 10 ms and growing by 10 ms after every run that has a `skipped` outcome, with at least one `partial` run. The source database is made fresh per journey and kept in the evidence folder. `sql-source-postgres` prints `skipped` when no Postgres URL is given, and `sql-source-mysql` when no MySQL URL is given. |
| `sql-source-changes-mysql` | `killed-copy` to `after-refresh` (12 steps) | `orders` followed with `mysqlSource().changes()` as a user with only `SELECT`, `REPLICATION SLAVE` and `REPLICATION CLIENT`. Inserts, updates, deletes and key changes, a `SIGKILL` during the copy and during a change run, two runs at once, `TRUNCATE` and a full refresh. After each finished copy and applied change the stored rows equal the source rows, and no step changes the source. |
| `sql-source-changes-ducklake` | `killed-copy` to `after-expiry` (15 steps) | `orders` followed with `duckdbSource().changes()` from a DuckLake lake. Inserts, updates, deletes, key changes and `TRUNCATE`, a `SIGKILL` during the copy and during a change run, two runs at once, a remade table and an expired snapshot. After each finished copy and applied change the stored rows equal the source rows, and the lake's files are byte for byte unchanged by every run. No Docker. |
| `sql-source-changes` | `load`, `change`, `repeat` | `orders` and `customers` followed with `postgresSource().changes()` from a Postgres source into the destination you passed. `load`: 250 orders. `change`: after `seed-source --churn` the run loads 2 rows and deletes 1, and the updated row keeps its old timestamp. `repeat`: nothing changed, 0 loaded. The cursor field is `_lsn`. |
| `sql-source-tables` | `load`, `touch` | Every table of a SQLite source, found by `tables()` (`run --discover`): a full load, then 3 changed and 2 new orders. See [SQL sources](features/sql-sources.md). |
| `file-source` | `load`, `grow`, `repeat` | `customers`, `orders` and `events` read from a folder of CSV files and one Avro file: a full load, a new CSV file with 2 orders, and a run with no new file. Runs on every destination. See [File sources](features/file-sources.md). |
| `pending-apply`      | `kill`, `rerun`        | ClickHouse only. `hold-moves` withholds the first `orders` move, so the run is blocked with its first batch recorded in the state marker (`pending`) and nothing moved; `kill -9`; the rerun's claim applies the pending stage, then resumes at page 3 and loads the other 200. |
| `pending-final`      | `kill`, `rerun`        | ClickHouse only. `hold-moves --skip 4` lets four moves land and withholds the fifth (the last commit): the cursor is recorded, 200 rows are visible, 50 wait in a stage; `kill -9`; the rerun's claim finishes the move and the run loads nothing new. |
| `crash-open-stage`   | `kill`, `rerun`, `settle` | ClickHouse and Redis. `kill -9` of a `--no-checkpoints` run while its one `orders` stage is open (no commit recorded); a `--no-checkpoints` rerun; a plain run. On ClickHouse the rerun's commit drops the dead run's stage table. On Redis no order is visible after the kill, and the dead run's stage hash stays, with its TTL, through both later runs. The plain run loads nothing new. |
| `drift`              | `load`, `rebuilt`, `no-state`, `adopted`, `key-change`, `key-rebuilt` | SQLite, Postgres, MySQL, DuckDB and ClickHouse only. A full load; `orders` dropped by hand and loaded again from the start; `customers`' state removed while its rows stay (issue #82), which fails the run with a `data` error and keeps the old rows; `customers` replaced by an empty hand-made table, which is adopted; `orders` run with the key `id,customer_id` (issue #81), which fails with the documented error, and loaded with it once its table is dropped. See [Table drift](features/drift.md). |
| `windows`            | `kill`, `rerun`, `incremental`, `backfill-windowed`, `backfill-sequential` | `orders` backfilled in parallel 30-day windows (`--windows --concurrency 4`, 100 ms page delay): `kill -9` mid-backfill keeps committed pages and a composite window position; rerun loads the rest; incremental ignores windows; full-refresh compares windowed vs sequential wall-clock. |

After each step, `journeys.sh` runs `check <journey>/<step>`, which prints one line per check and exits 1 on any FAIL:

```
PASS crash/kill.orders-table
FAIL incremental/touch.outcomes: expected ["customers:loaded:5","orders:loaded:3"], got ["customers:loaded:5","orders:loaded:5"]
```

The checks cover, per step: the run's exit code and message; the outcome list from `result` or `run-error` (`resource:status:rowCount`); `retryable`; the `/orders` requests the server logged (page, `since=`, rows served); stored rows and distinct ids per table (duplicates); the distinct `_datatap_load_id` values (which runs wrote rows); the stored cursor and boundary, and that the cursor equals the newest stored row; which resources have state; whether a cancelled run finished before the hanging page was released; the columns and write modes in the stored schema; and, on SQLite and ClickHouse, that timestamps are stored as UTC text with six fraction digits. [`verify/checks.ts`](../../../verify/checks.ts) holds every expected value.

On SQLite, a second writer waits for the write lock for `busyTimeoutMs` (5000 by default). The overlap journeys use that: every overlapping run must exit 0 on a destination that locks (SQLite, Postgres, MySQL and DuckDB), and on the others a loser must fail as retryable `transient`, with no duplicates, a cursor that matches the stored rows, and a clean `settle` run. `destination-failure` checks the failure `kind`, `retryable` and `hint` that a destination reports.

To drive the pieces by hand, for a scenario the journeys do not cover:

```sh
node verify/pipeline.ts serve [--port 0] [--orders 250] [--page-size 25] [--spread-hours N] [--hang-on-page N] [--page-delay-ms N] [--hang-customers] [--fail-on-page N] [--touch K] [--grow K] [--fail-notes-of N] [--gate-notes K] [--oauth2 [--revoke-after K] [--hang-token]] [--throttle N [--throttle-after K]] [--partial-on-page N] [--retire K [--revive J]]
# prints: listening http://127.0.0.1:<port>; then one line per request: served|hanging|failing /orders page=N since=... [window=<gte>..<lt>]
# (POST /graphql logs served|hanging|throttled|partial|rejected POST /graphql page=N after=... updatedSince=..., and for the named operations served POST /graphql Customers page=N after=..., CustomersWithNotes rows=N and CustomerNotes customer=N page=N after=... updatedSince=... rows=N; POST /orders/search logs served|rejected|unauthorized POST /orders/search ...; /oauth/token logs issued tok-N, refused token ... or hanging token)
# GET /release answers every hanging request and stops hanging.
node verify/pipeline.ts seed-source (--source-sqlite FILE | --source-postgres URL [--source-schema NAME] | --source-mysql URL [--source-schema NAME] | --source-duckdb FILE | --source-files DIR) [--orders 250] [--touch K] [--grow K] [--changes] [--churn] [--mutate ROUND] [--source-reader NAME]
# no --touch/--grow: creates customers and orders (fails if they exist); --touch K updates orders 1..K; --grow K inserts K newer orders
# --changes (Postgres) also creates the publication; --churn updates, deletes and inserts one order; --mutate applies one round of changes (mutations.ts lists them; expire is for DuckLake); --source-reader NAME (MySQL) creates a user that can only read and follow the source
node verify/pipeline.ts source-fingerprint (--source-mysql URL --source-schema NAME | --source-duckdb FILE)
# prints a fingerprint of the source; it must be the same before and after a run
node verify/pipeline.ts source-grants --source-mysql URL --source-schema NAME --source-reader NAME
# prints the grants of that user
node verify/pipeline.ts run (--api <url> | --source-sqlite FILE | --source-postgres URL [--source-schema NAME] | --source-mysql URL [--source-schema NAME] | --source-duckdb FILE | --source-files DIR) (--sqlite FILE [--busy-timeout-ms N] | --postgres URL [--schema NAME] | --mysql URL [--database NAME] | --duckdb FILE | --clickhouse URL [--database NAME] | --redis URL [--key-prefix NAME] | --filesystem DIR [--format jsonl|parquet] | --s3 URL --bucket NAME [--format jsonl|parquet]) [--hold-api <url>] [--batch-size 50] [--page-size 25] [--concurrency N] [--full-refresh] [--deadline MS] [--no-checkpoints] [--windows] [--no-start] [--only RESOURCE] [--notes [--drop-customer N]] [--search] [--graphql [--nested]] [--oauth2 [--client-secret S]] [--deletes] [--order-key id,customer_id] [--changes] [--discover] [--kill-after EVENT] [--overlap]
# --changes follows orders with changes(); --discover loads what tables() finds; --kill-after ends the process with SIGKILL at the first progress event of that kind for orders; --overlap starts a second run of the same source at the same time, with the holder- prefix
# prints: progress {...} per event, then result {...} or run-error {...} with message, kind, retryable and hint (exit code 1), then wall-clock-ms <ms>
# SIGTERM prints cancel-requested and aborts the run's signal, as an app would; SIGKILL is a crash
# --hold-api starts a second, full run against that API and the same destination in the same process, once it has written its first orders batch; its lines carry a holder- prefix (holder-progress, holder-result, holder-run-error, holder-exit-status) and SIGTERM aborts only the main run. DuckDB overlap needs it, because one process owns the file.
node verify/pipeline.ts dump (--sqlite FILE | --postgres URL [--schema NAME] | --mysql URL [--database NAME] | --duckdb FILE | --clickhouse URL [--database NAME] | --redis URL [--key-prefix NAME] | --filesystem DIR | --s3 URL --bucket NAME)
# prints the snapshot as JSON: tables (rows, distinctIds, loadIds, maxCursor), refunded ids, sample, parsed state (and strays on files destinations)
node verify/pipeline.ts check <journey>/<step> --evidence DIR (--sqlite FILE | --postgres URL [--schema NAME] | --mysql URL [--database NAME] | --duckdb FILE | --clickhouse URL [--database NAME] | --redis URL [--key-prefix NAME] | --filesystem DIR | --s3 URL --bucket NAME) [--source-sqlite FILE | --source-postgres URL --source-schema NAME | --source-mysql URL --source-schema NAME | --source-duckdb FILE]
# reads DIR/<journey>-<step>.run.log (with an appended "exit-status N" line) and .server.log, writes .dump.json, prints PASS/FAIL (and optional INFO) lines
node verify/pipeline.ts edit drop-table|drop-state|create-table TABLE (--sqlite FILE | --postgres URL [--schema NAME] | --mysql URL [--database NAME] | --duckdb FILE | --clickhouse URL [--database NAME])
# changes the destination behind datatap's back: drops TABLE (ClickHouse: its marker tables stay), deletes TABLE's state (ClickHouse: drops its marker tables), or creates an empty TABLE with one id column
node verify/pipeline.ts create-bucket --s3 URL --bucket NAME
# creates a fresh bucket on the S3 endpoint (Floci or AWS) for a journey
node verify/pipeline.ts wait-blocked (--postgres URL | --mysql URL --database NAME)
# returns once some session in the database waits on a lock (30s limit); MySQL: a session of that database in User lock or Waiting for ... lock
node verify/pipeline.ts drop-idle (--postgres URL | --mysql URL --database NAME)
# ends every idle-in-transaction backend in the database; exits 0 only when it ended exactly one
# MySQL: kills the connection holding the database's orders GET_LOCK, and prints the same line
node verify/pipeline.ts hold-commits (--sqlite FILE | --postgres URL [--schema NAME] | --mysql URL --database NAME)
# makes the next commit wait until SIGTERM, then prints released commits and exits
# Postgres: installs a deferred trigger on the schema's customers table that takes an advisory lock this process holds
# MySQL: LOCK TABLES <database>.customers WRITE, so the commit's DELETE waits on the table's metadata lock
# SQLite: keeps a read transaction open, so a COMMIT gets SQLITE_BUSY; prints holding commits once it holds
```

Start `serve` in the background, read the URL from its `listening` line, and kill the server PID you started when done. Wait for log lines (`listening`, `hanging`) rather than sleeping for a fixed time.

The [feature map](features/README.md) lists every journey and the end state that proves it.

## Trusting the checks

`mutate.sh` reintroduces one known bug at a time and shows which check catches it:

```sh
verify/scripts/mutate.sh --out "$SCRATCH/verify-trust" [--postgres URL] [--clickhouse URL] [--mutation NAME]...
```

`mutations/` keeps only cross-process, real-database, crash, lock, and signal patches that single-process unit tests and Stryker cannot observe (transaction durability, process-level lock contention, lock-wait interruption, connection drops, and filesystem lock cleanup). Single-process logic belongs in Vitest property/unit tests guarded by Stryker (`vp run mutate`). `mutate.sh` has no MySQL destination yet: no patch in `mutations/` is run against `--mysql`.

Pass `--destination filesystem`, `--destination duckdb` or `--destination clickhouse` (repeatable, with `sqlite` and `postgres`; `clickhouse` needs `--clickhouse URL`) to run a `filesystem-*`, `duckdb-*` or `clickhouse-*` patch against those journeys; by default only SQLite (and Postgres with `--postgres`) run. It copies the repo (without `.git` and with `node_modules` linked) to a temporary directory, runs `journeys.sh` on the unmutated copy first and stops if that fails, then for each `mutations/<name>.patch` applies the patch with `git apply -p1`, runs `journeys.sh` on SQLite (and Postgres with `--postgres`), restores the copy's `packages/` from the repo and checks it matches again. Only `packages/` is restored, so a mutation patch must touch only files under `packages/`. It writes `matrix.json` (mutation, description, `file:line`, CAUGHT or MISSED, the first FAIL line per destination: sqlite, postgres, duckdb, clickhouse, filesystem), `runs/<mutation>.log`, and `baseline.log`, a final unmutated run. Your working tree is never patched. A patch that no longer applies is reported `STALE`: regenerate it against the current source. `vp test` also fails on a stale patch, in `workspace.contract.test.ts`, so a change to a patched file must refresh its patches in the same pull request.

When you change a check, rerun `mutate.sh`. When you fix a cross-process, crash, lock, or real-database bug that unit tests cannot observe and the journeys did not catch, add a journey step that fails without the fix, and add the bug as a patch in `mutations/`.

## Evidence

A proof is the command, the run output, the database after it, and the check lines. A green test alone is not a proof.

- `journeys.sh` writes, per step, `<journey>-<step>.server.log`, `.run.log` (or `.run-a.log`, `.run-b.log`), `.dump.json` and `.checks.txt`, plus `checks.log` with every check line. It prints the pass and fail counts and the evidence path last. `.verify-evidence/` is git-ignored. Quote FAIL lines and the matching files in your report.
- Leave the fixture server in place. It is a real HTTP server, and `datatap/rest` really fetches from it. Do not swap in MSW or `memory()` for a proof.
- A FAIL is a finding. Rerun that journey once with `--journey NAME`, then report it with the evidence folder.

## Cleanup

```sh
verify/scripts/postgres.sh down     # removes only the datatap-verify-pg container (or $DATATAP_VERIFY_PG)
verify/scripts/mysql.sh down        # removes only the datatap-verify-mysql container (or $DATATAP_VERIFY_MYSQL)
verify/scripts/clickhouse.sh down   # removes only the datatap-verify-ch container (or $DATATAP_VERIFY_CH)
verify/scripts/redis.sh down        # removes only the datatap-verify-redis container (or $DATATAP_VERIFY_REDIS)
verify/scripts/floci.sh down        # removes only the datatap-verify-floci container (or $DATATAP_VERIFY_FLOCI)
rm -rf "$SCRATCH"/verify
```

`journeys.sh` kills the server and run PIDs it started, on exit and on failure. `mutate.sh` deletes its temporary copy on exit. When driving by hand, kill the PIDs you started. Never `pkill node`. Cleanup never deletes `.verify-evidence/`: the evidence outlives the instances.
