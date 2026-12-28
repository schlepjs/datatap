# Schema and write modes

datatap creates tables or data files from the records: nested objects become `parent__child` columns, arrays become JSON, ISO timestamps with a zone in years 1 to 9999 UTC (offsets up to ±15:59) become timestamps and everything else stays text, and every row records the load that wrote it. `write: "replace"` empties the table (or deletes obsolete files on filesystem and S3) on each run. `fullRefresh` empties every table it loads, `merge` and `append` tables included, and reloads resources with a cursor from their start value.

## Sub-features

- `schema-flatten` `customers.address` becomes `address__city` and `address__zip`.
- `schema-types` `id` bigint, `items` json, `updated_at` timestamp, `_datatap_load_id` text. `id` is the primary key in the stored schema (`id:bigint:pk`) of both tables, and `orders` uses `write: "merge"` on every destination (with a SQL `PRIMARY KEY` constraint in SQLite, Postgres, MySQL and DuckDB, and `ReplacingMergeTree(_datatap_version, _datatap_deleted) ORDER BY (id)` on ClickHouse).
- `write-replace` `customers` has 5 rows from 1 load after any number of runs, and on filesystem and S3 obsolete `customers` files are removed (`no-stray-files`).
- `full-refresh` `--full-refresh` requests `since=<start>`, reloads all 250 orders, and on filesystem and S3 removes obsolete files (`no-stray-files`).

## How to get to it (user POV)

- The app defines resources without a schema and reads the created tables. It passes `{ fullRefresh: true }` to rebuild from scratch.

## Driving it with verify/pipeline.ts

Preconditions:

- An empty SQLite or DuckDB path, a Postgres URL from `postgres.sh up`, a MySQL URL from `mysql.sh up`, a ClickHouse URL from `clickhouse.sh up`, a Redis URL from `redis.sh up`, an empty directory for `--filesystem` (with `--format jsonl` or `--format parquet`), or an S3 endpoint from `floci.sh up` (or `--s3 aws`).

- **Whole journey.** Run `verify/scripts/journeys.sh --journey schema --sqlite <file>`, `--duckdb <file>`, `--postgres <url>`, `--mysql <url>`, `--clickhouse <url>`, `--redis <url>`, `--filesystem <dir> [--format jsonl|parquet]` or `--s3 <endpoint> [--format jsonl|parquet]`.
- **`schema/first` checks.** Everything `incremental/seed` checks, plus the columns in the `result` line's `create-table` changes and in the stored schema: `customers` is `_datatap_load_id:text`, `id:bigint:pk`, `name:text`, `address__city:text`, `address__zip:text` with write mode `replace`; `orders` is `_datatap_load_id:text`, `id:bigint:pk`, `customer_id:bigint`, `status:text`, `total_cents:bigint`, `items:json`, `updated_at:timestamp` with write mode `merge` on every destination (plus `no-stray-files` on files destinations).
- **`schema/replace` checks.** A second run: `customers` has 5 rows whose only load id is this run's (replace emptied it, and deleted the old file on files destinations so `no-stray-files` stays `[]`), `orders:loaded:0`, and `orders-load-ids` is still the first run's.
- **`schema/full-refresh` checks.** `run --full-refresh`: ten `/orders` requests starting at `since=2026-01-01T00:00:00.000Z`, `orders:loaded:250`, both tables hold only this run's load id, and on files destinations old `customers` and `orders` files are removed (`no-stray-files` is `[]`).
- **Native types and file encodings.** On SQLite, `sqlite3 <file> "select name, type from pragma_table_info('orders')"` shows `id INTEGER`, `items TEXT`, `updated_at TEXT`. On Postgres, `information_schema.columns` shows `bigint`, `jsonb` and `timestamp with time zone`. On MySQL, `information_schema.columns` shows `bigint`, `json`, `datetime(6)` (UTC) and `longtext`, and the `text` key of `_datatap_state` is `varchar(255)` with the `utf8mb4_0900_bin` collation; read it with `docker exec datatap-verify-mysql mysql -uroot -pverify -N -e "select column_name, column_type from information_schema.columns where table_schema='<database>' and table_name='orders'"`. On DuckDB the dialect (`packages/duckdb/src/dialect.ts`) creates `VARCHAR`, `BIGINT`, `DOUBLE`, `BOOLEAN`, `TIMESTAMPTZ` and `JSON` columns. On ClickHouse (`packages/clickhouse/src/types.ts`), `system.columns` shows `String` for `text`, `json` and `timestamp`, `Int64`, `Float64` and `Bool`, each `Nullable(...)` except the key columns of a merge table and its `_datatap_version` and `_datatap_deleted`. On filesystem and S3 (`packages/filesystem/src/encoding.ts`), JSONL writes one JSON object per line with raw `bigint` integers, embedded JSON values for `json` columns and ISO strings for `timestamp`; Parquet writes `STRING`, `INT64`, `DOUBLE`, `BOOLEAN`, `JSON` and `INT64` UTC `TIMESTAMP` (microseconds). The journey checks the stored schema and decoded values rather than SQL DDL.

## Gotchas

- `serve --retire` is the only option that changes the record shape: it adds `deleted`, and `deletes/retire` checks the new column ([deletes](./deletes.md)). No journey covers variant columns (`<column>__v_<type>`). Add a `serve` option that changes a column's type before claiming they work.
- DuckDB writes rows through its Appender: each batch goes into a temporary `_datatap_stage` table (timestamps as `VARCHAR`), then one `INSERT ... SELECT`, with `ON CONFLICT` for `merge` (`packages/duckdb/src/append.ts`). Every DuckDB journey loads through it, but the REST fixture never sends a non-UTC offset, an integer above 2^53 (`file-source` does) or a column the user added to a datatap table, and `merge` over existing keys is only the few orders that the `touch` and `sql-source-changes*` steps change. `packages/duckdb/src/append.property.test.ts` covers those cases against a real DuckDB; no journey does.
- SQLite has no timestamp or JSON type. The engine's schema says `timestamp` and `json` while SQLite stores `TEXT`, which is why the checks read types from the stored schema. ClickHouse stores timestamps and JSON as `String` too, and the same timestamp-format check runs on it. Postgres, MySQL, DuckDB and Parquet have native timestamp types, and the check does not run on them, on JSONL or on Redis.
