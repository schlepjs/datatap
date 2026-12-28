# Table drift

datatap looks at the real table before it writes and compares it with the stored state. A table that was dropped is created again and loaded from the beginning, a table with rows and no state is refused and left as it is, and an empty table made by hand is adopted. This is the behavior behind GitHub issues #81 (changing a `merge` resource's `primaryKey` and dropping the table did not work) and #82 (a `replace` resource wrote over rows that had lost their state).

## Sub-features

- `drift-rebuild` a table dropped by hand is created again, holds every row, and the stored cursor ends where a first run's cursor ends. The run asks for `since=<start>`, not for the old cursor.
- `drift-key-change` a `merge` resource whose `primaryKey` changed fails with a `data` error that names the new key and says to drop the table, and it changes nothing. After the table is dropped the next run loads with the new key.
- `drift-no-state` a table with rows whose state is gone fails a `replace` resource with a non-retryable `data` error (`datatap did not create it`) and a hint to drop the table. The rows are exactly the old rows, with the old load id.
- `drift-adopt` an empty table made by hand, with no state, is adopted: the run adds the columns it lacks and loads into it.

## How to get to it (user POV)

- The app drops a table to start over or to change a merge key (`DROP TABLE orders`), deletes a state row or the ClickHouse marker tables, or creates a table of the same name by hand, and runs `datatap({ destination }).run(resources)` again.

## Driving it with verify/pipeline.ts

Preconditions:

- A destination with a table of its own: SQLite, Postgres, MySQL, DuckDB or ClickHouse, with the baseline precondition from the [index](./README.md). Filesystem, S3 and Redis have no separate table: a filesystem or S3 table is its manifest and state object, and a Redis table is keys plus one state hash, so there is nothing to drop or make by hand. `journeys.sh` prints `skipped` with that reason for them, and the engine treats them as `in-state` (nothing to observe), so nothing changes for them.

- **Whole journey.** `verify/scripts/journeys.sh --journey drift` with `--sqlite <file>`, `--duckdb <file>`, `--postgres <url>`, `--mysql <url>` or `--clickhouse <url>`.
- **The edit command.** `node verify/pipeline.ts edit drop-table|drop-state|create-table <table> <destination flags>` changes the destination with the plain client of the database, never datatap. `drop-table` drops the table (on ClickHouse its `_datatap_state__<table>__v<n>` marker tables stay), `drop-state` deletes the table's state row (on ClickHouse it drops the marker tables) and `create-table` creates an empty table with one `id` column. `run --order-key id,customer_id` gives `orders` a composite primary key.
- **`drift/load` checks.** A first load, as `incremental/seed`: 250 orders in 10 requests, 5 customers, cursor at the 250th order.
- **`drift/rebuilt` checks.** After `edit drop-table orders`: `orders:loaded:250`, ten requests that start at `since=<start>`, one load id (this run's), and the first load's cursor.
- **`drift/no-state` checks.** After `edit drop-state customers`: exit 1, kind `data`, `retryable` false, a message that says `did not create it`, a hint that says `Drop the table`, outcomes `customers:failed`, `orders:skipped`, and customers still 5 rows with the load id of `drift/rebuilt`. Only `orders` has state. On ClickHouse the snapshot reports the rows as the stray `rows-without-state:customers:5`, and this step expects exactly that.
- **`drift/adopted` checks.** After `edit drop-table customers` and `edit create-table customers`: `customers:loaded:5` into the empty table, one load id (this run's), the stored schema's five columns, state for both tables, `orders:loaded:0`.
- **`drift/key-change` checks.** `run --order-key id,customer_id` against the table whose key is `id`: exit 1, kind `data`, a message with `cannot change to (id, customer_id)` and `Drop the table to change the primary key`, outcomes `customers:loaded:5`, `orders:failed`, and orders untouched: 250 rows, the same load id, the key still `id`.
- **`drift/key-rebuilt` checks.** After `edit drop-table orders` the same run loads: `orders:loaded:250`, one load id, the stored key `id` and `customer_id`, and the first load's cursor value.

## Gotchas

- `drift/no-state` and `drift/adopted` change `customers` only. Run `drift/key-change` and `drift/key-rebuilt` last: the steps before them use the default key, and a run with the other key against the old table fails.
- DuckDB lets one process open the file, so every `edit` runs while no run is alive. The journey never starts a run and an edit together.
- ClickHouse keeps its marker tables when a table is dropped. The rebuilt table is loaded from the beginning because the engine sees the table gone, not because the markers are removed. Dropping only the marker tables, with rows left, is `drift/no-state`.
- A hand-made ClickHouse or MySQL table must use the column types datatap creates (on ClickHouse `Nullable(Int64)` for `id` of a `replace` table). Another type (but `LowCardinality(...)` on ClickHouse) fails the run with a `data` error, `Column "<c>" of table "<t>" has type X, but datatap needs Y.` `edit create-table` uses the right one. On MySQL a hand-made table of a `merge` resource also needs a `PRIMARY KEY` or `UNIQUE` index on exactly the merge key, or the run fails and names the `ALTER TABLE` to run. No step covers that: the journey adopts `customers`, which is `replace`.
- Run this journey against the packages from before the table was observed and it fails: `drift/rebuilt.outcomes` gets `orders:loaded:0`, and on ClickHouse `drift/no-state` loads 5 more `customers` rows beside the old 5 (`no-unaccounted-rows`).
