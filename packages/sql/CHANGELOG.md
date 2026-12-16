# @datatap/sql

## 0.4.0

### Minor Changes

- [#99](https://github.com/schlepjs/datatap/pull/99) [`b062e4a`](https://github.com/schlepjs/datatap/commit/b062e4a7ab56d391abb75120d846c9c75fefebed) Thanks [@Dolevkle](https://github.com/Dolevkle)! - `sqliteSource`, `postgresSource`, `mysqlSource` and `duckdbSource` have a `tables({ configure })` method that reads the database catalog and returns one resource per base table, so `await tap.run(await shop.tables())` copies a database. A table with a primary key is a `merge` resource on that key, in key order, and a table without one is `replace`, or `append` when `configure` gives it a cursor. `configure(table)` receives a `DiscoveredTable` (`name`, `primaryKey`, `columns` with their `nullable` flag) and returns that table's options, which are spread over the defaults, or `false` to skip it. No cursor is ever guessed: set one with `configure`. `tables()` rejects with a `data` `SqlReadError` before building anything when a cursor names a column the table lacks (with the nearest real column in the hint) or a column that can be NULL. Views, multiple schemas and datatap's own `_datatap_` tables are left out.

  `@datatap/sql`: `SqlReader` has a required `tables` (a catalog query that returns `DiscoveredTable`s). A custom reader built on the kit must provide it. `DiscoveredTable` is exported from `@datatap/sql` and from each database package.

### Patch Changes

- [#100](https://github.com/schlepjs/datatap/pull/100) [`5b27bd1`](https://github.com/schlepjs/datatap/commit/5b27bd1b0ba9c33dba1c52a7768f3f47efeb3974) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Speed up hot paths across schema inference, incremental cursor tracking, CSV and JSON Lines I/O, GraphQL connection paging, and SQL batch writes; share timestamp parsing, identifier quoting, and state decoding helpers across packages; validate calendar dates in SQLite timestamp normalization; reject GraphQL resources passed as REST parents; and avoid double-closing DuckDB appenders.
- Updated dependencies [[`5b27bd1`](https://github.com/schlepjs/datatap/commit/5b27bd1b0ba9c33dba1c52a7768f3f47efeb3974), [`73814a8`](https://github.com/schlepjs/datatap/commit/73814a8b780ddd3e1b725bad1c887975bd319c73), [`ec60089`](https://github.com/schlepjs/datatap/commit/ec60089cb9fe089bb26bef5f1359e910f34c9b40)]:
  - @datatap/core@0.4.0

## 0.3.0

### Minor Changes

- [#86](https://github.com/schlepjs/datatap/pull/86) [`7f2b54c`](https://github.com/schlepjs/datatap/commit/7f2b54c0fc4a91b785f80be144f5665b184d2ecd) Thanks [@Dolevkle](https://github.com/Dolevkle)! - SQLite, Postgres and DuckDB now look at the real table before they write. A table dropped by hand, for example to change a merge resource's `primaryKey`, is created again by the next run and loaded from the beginning. A table that holds rows but has no state fails the run with a `DataError` and is left as it is. An empty one made by hand is adopted and gains the columns it lacks. A column dropped by hand fails the run with a message that names it, and a run that empties the table (`replace` or `fullRefresh: true`) adds it back. These destinations answer only `missing` for a column, because the database rejects a value that does not fit. Each run of a table with a stored schema sends two more statements, one catalog query before the source starts and one at the claim.

  `@datatap/sql`: `SqlDriver` has a required `catalog` (`SqlCatalog`), which lists a table's column names and maps a logical column name to the physical one. A custom SQL driver built on the kit must provide it.

### Patch Changes

- [#86](https://github.com/schlepjs/datatap/pull/86) [`7f2b54c`](https://github.com/schlepjs/datatap/commit/7f2b54c0fc4a91b785f80be144f5665b184d2ecd) Thanks [@Dolevkle](https://github.com/Dolevkle)! - The engine now looks at the real table before it writes, and compares it with the stored state. This applies to `memory()`, SQLite, Postgres, DuckDB, MySQL and ClickHouse, and the next three changesets give the detail for each. The filesystem, S3 and Redis destinations have no table of their own and behave as before.

  - A table that was dropped is created again, and the run starts from the beginning with the old cursor and resume point ignored. "Drop the table", the advice in the errors for a changed `primaryKey` or write mode, now works.
  - A table that holds rows but has no state fails the run with a `DataError` and is left as it is, where a run used to write into it. A `replace` resource no longer writes over rows it did not create.
  - An empty table that has no state, such as one made by hand, is adopted and loaded.
  - A column that was dropped from the table fails the run with a message that names it, unless the run empties the table (`replace` or `fullRefresh: true`), which adds the column back. A column of another type than the state recorded fails with a message that names both types, on the destinations where the database would not reject the value itself.
  - A run that started from the stored cursor and finds the table gone at the claim stops with a retryable `DestinationError` before it writes anything, and the next run loads from the beginning.

  `memory()` gains `dropTable(name)` and `dropState(name)`, for tests that make a table or its state disappear.

  Breaking for custom destinations: `DestinationConnection` has a required `observe(expected, signal)`, and `DestinationTransaction` has required `observe(expected)` and `hasRows(table)`. A destination that cannot look at its table returns `{ kind: "in-state" }` from `observe` and `false` from `hasRows`, which keeps today's behavior. `ObservedTable` and `ColumnDrift` are exported from `@datatap/core`.

- Updated dependencies [[`b4dfd66`](https://github.com/schlepjs/datatap/commit/b4dfd669fb5641b453fe149b464555a7ab7152b8), [`7f2b54c`](https://github.com/schlepjs/datatap/commit/7f2b54c0fc4a91b785f80be144f5665b184d2ecd)]:
  - @datatap/core@0.3.0

## 0.2.0

### Minor Changes

- [#80](https://github.com/schlepjs/datatap/pull/80) [`341f54c`](https://github.com/schlepjs/datatap/commit/341f54ca9a2c152b063468ab5c0cddd43460b070) Thanks [@Dolevkle](https://github.com/Dolevkle)! - A `write: "merge"` resource takes `deleted: (record) => boolean`. The exported `Resource` type gains a required `deleted` field, so code that builds a `Resource` object literal instead of calling `resource()` must add it (`deleted: undefined` when the resource deletes nothing). The engine keeps the last record per primary key in each batch, upserts the live ones and calls the new optional `Destination` transaction method `delete(table, keys)` with the deleted keys. A deletion record still moves the cursor and takes part in schema inference. Results gain `deletedCount`, and `memory()` implements `delete`. A resource with `deleted` fails before it loads when its destination has no `delete`. `datatap/rest`, `datatap/graphql` and the SQL sources pass the option on.

  The engine and `memory()` now compare a `timestamp` primary key by its instant, as the destinations do, so two spellings of one instant in a batch (`2026-01-01T14:00:00+02:00` and `2026-01-01T12:00:00Z`) are one key: before, both reached the destination, and a row deleted and created again in one batch could end up missing.

  The SQLite, Postgres and DuckDB destinations implement `delete`, so a merge resource with `deleted` removes the rows it marks. `@datatap/sql` gains `deleteRows`, which `sqlConnection` runs through the driver's `execute`. `SqliteTableOptions`, `PostgresTableOptions` and `DuckdbTableOptions` give `deleted` a typed row, `SourceRow`, which `@datatap/core` now exports (`@datatap/sql` re-exports it).

  The MySQL destination implements `delete`, so a `merge` resource with a `deleted` function removes rows from MySQL. A deletion is staged with the rows, and the commit deletes the staged keys and copies the live rows in the same transaction as the state write. Within one transaction the last `upsert` or `delete` of a key wins. `MysqlTableOptions` accepts `deleted` on a merge table.

  The Redis destination implements `delete`, so a `merge` resource with `deleted` removes its rows. A deletion is staged beside the rows as a tombstone, and the commit script removes the key and its index entry in the same run that writes the state, so a rollback or a lost reply never leaves a half-applied deletion. A key function in an `entry()` must read only primary-key columns for a table that deletes, otherwise the delete fails with a `data` error that names the column.

  A table without an `entry` now builds a timestamp key part from the UTC text of the value (`YYYY-MM-DDTHH:MM:SS.ffffffZ`), the form the row's JSON already stores, so two spellings of one instant are one key and a deletion reaches a row written with another spelling. A table keyed on a timestamp column without an `entry` writes its rows under the new key on its next run; run it once with `fullRefresh: true` to drop the rows cached under the old spelling.

  The filesystem destination implements `delete`, so a `write: "merge"` resource with `deleted` loads into JSON Lines and Parquet files on a local directory or S3. A deleted key joins the merge key map as a tombstone: the commit's copy-on-write rewrite drops its row from the committed file that holds it and from the run's own files, and a file with no row left leaves the manifest. A run that only deletes still rewrites, writes the state object and cleans up.

  The ClickHouse destination supports `deleted`. A delete is written into the run's stage as a row flagged deleted, so the partition move that applies the commit applies the deletions too, and a run that dies after recording its commit is still finished exactly once by the next run. New `merge` tables are `ReplacingMergeTree(_datatap_version, _datatap_deleted)` and have those two columns after their own; read them with `FINAL`, which leaves out deleted keys. A `merge` table created by an earlier version cannot hold deleted rows: upserts into it keep working, and a delete into it fails with a `data` error that says to run once with `fullRefresh: true`, which reloads the table into one rebuilt with the new engine.

  A field that maps to `_datatap_deleted`, `_datatap_version` or `_datatap_stage_row` now fails the run with a `DataError` before it loads, as `_datatap_load_id` already did, because the MySQL stage and ClickHouse `merge` tables add columns of those names.

  Upgrade every process that writes a ClickHouse table before the `fullRefresh` run that rebuilds it: a datatap release without deletes ignores the rebuild a marker records and leaves the table on its old engine. The rebuild creates the table again from the schema datatap stored, so a TTL, index, projection, codec or setting added to the table by hand is gone afterwards, also for a `merge` resource that never deletes; add it again after that run.

### Patch Changes

- [#77](https://github.com/schlepjs/datatap/pull/77) [`8477745`](https://github.com/schlepjs/datatap/commit/8477745287d04f18b6b8c887991ee12609a5f6e8) Thanks [@Dolevkle](https://github.com/Dolevkle)! - DuckDB writes rows through its Appender instead of one bound parameter per cell, which makes loads into DuckDB much faster (about 10 times for a 100,000-row load). `SqlDriver` gains a required `write` member for first-party drivers.
- Updated dependencies [[`341f54c`](https://github.com/schlepjs/datatap/commit/341f54ca9a2c152b063468ab5c0cddd43460b070), [`76631a1`](https://github.com/schlepjs/datatap/commit/76631a1324f703227764731b5bd1d55ab9066c74)]:
  - @datatap/core@0.2.0

## 0.1.1

### Patch Changes

- [#74](https://github.com/schlepjs/datatap/pull/74) [`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Point the `repository` field at `schlepjs/datatap`, where the code now lives.
- Updated dependencies [[`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5)]:
  - @datatap/core@0.1.1

## 0.1.0

### Minor Changes

- [#21](https://github.com/schlepjs/datatap/pull/21) [`c3ba106`](https://github.com/schlepjs/datatap/commit/c3ba106b42c303b0fa3aa2bf03bda76fb007c66c) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Add `@datatap/sql`, the kit the SQLite and Postgres destinations now share: the statement builders, a `SqlDialect` and a `SqlDriver` per database, and one transaction state machine. `sqlite()` and `postgres()` keep their options and still return the Promise-based `Destination`, and failures still carry the driver's own error as their cause. A few details change, none that a stored row or a cursor shows. Postgres stamps `updated_at` with the client clock instead of the server's `now()`, adds the columns of a schema change one `ALTER TABLE` at a time inside the same transaction, and opens its transaction when the first table is claimed instead of when the run begins. SQLite writes rows as multi-row `VALUES` batches instead of one prepared statement per row. Both declare the key columns of a `merge` table `NOT NULL` with a `PRIMARY KEY`.

- [#55](https://github.com/schlepjs/datatap/pull/55) [`c710fc1`](https://github.com/schlepjs/datatap/commit/c710fc142ecc1a839c41ffe800a1b95deb13f548) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Add SQL sources: `sqliteSource` in `datatap/sqlite`, `postgresSource` in `datatap/postgres` and `duckdbSource` in `datatap/duckdb`. Each takes the options of its package's destination and returns a source whose `table(name, { primaryKey, cursor, write, table, pageSize })` is a resource, so a table of one database loads into any destination. With a `cursor`, a run asks the database only for rows at or after the last loaded value. With a `primaryKey`, the table is read in keyset pages of `pageSize` rows (1,000 by default) ordered by the cursor and the key, each page one query, and the run can checkpoint after every full page, so a run that fails or reaches its `deadline` continues after the last stored row. Without a `primaryKey` the table is read in one query and held in memory. A source only runs `SELECT`: it creates no table and takes no lock in the database it reads, and each load opens its own connection and closes it when the load ends, fails or is cancelled.

  Values keep their precision. 64-bit integers past 2^53 stay exact, `timestamptz` keeps its microseconds and is typed `timestamp`, `numeric` becomes a number up to 15 significant digits and stays text beyond, JSON objects and arrays are handled like records from an API, and dates and timestamps without a time zone stay the text the database prints. `postgresSource` fails when the session's `DateStyle` is not `ISO`. A row whose cursor column is `NULL` fails a first load without `cursor.start` as a `data` error. A stored position that cannot be read fails as a `data` error that says to run with `restart: true`. Read failures carry the same `kind` and `hint` as the destination of the package: a wrong password or a missing `SELECT` privilege is `auth`, and an unreachable server, a locked SQLite file or a DuckDB file that another process holds is `transient`.

  The SQLite hint for a held lock and the Postgres hint for a missing privilege are reworded so that they are true for a source too.

### Patch Changes

- [#68](https://github.com/schlepjs/datatap/pull/68) [`c94dd5d`](https://github.com/schlepjs/datatap/commit/c94dd5d6ae0d4aeefce85634033ded339cf34008) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Add `@datatap/mysql` and the `datatap/mysql` subpath: a MySQL destination (`mysql({ uri })` or `mysql({ pool })`, with an optional `database`) and a source (`mysqlSource`) on `mysql2`, an optional peer dependency you install only when you use MySQL. It needs MySQL 8.0.19 or later and is tested on 8.4. MySQL commits implicitly on `CREATE TABLE` and `ALTER TABLE`, so a run writes its rows to a temporary table on its own connection, and the commit adds the missing columns, then moves the rows and the state in one transaction. A run that fails, is cancelled or is killed before its commit leaves the table, its columns and its state as they were. Runs of one table wait for each other on a `GET_LOCK` that a cancelled wait releases at once, and runs of different tables do not wait. Types are `BIGINT`, `DOUBLE`, `BOOLEAN`, `DATETIME(6)` in UTC, `JSON` and `LONGTEXT`, and a `text` primary key is a binary-collated `VARCHAR(255)`. Refused or dropped connections are classified as `transient`, rejected credentials and missing privileges as `auth`, and values the database rejects as `data`. A merge into an existing table needs a `PRIMARY KEY` or `UNIQUE` index on exactly the merge key, and fails with a hint otherwise. A server with `sql_require_primary_key` loads into tables that have a primary key, and a table datatap would create without one fails with a hint. `mysql({ pool })` gives each connection back with the session settings it found, without resetting it. `mysqlSource` returns binary columns as `\x<hex>` text and pages through binary keys and cursors by their bytes, reads a `FLOAT` as the exact value it stores, and returns a `TIMESTAMP` with a `+00:00` offset.

  `@datatap/sql` gains the dialect hooks the new package needs (`onConflict`, `stateText`, `keyTypes`, `nullsFirst`), `temporary` and `extra` options on `createTable`, an exported `conflictClause`, and an optional `reading` on `SqlReader` that lets a reader choose the select list and wrap the placeholder of each key column. The SQLite, Postgres and DuckDB dialects supply the hooks with the SQL they already sent, so their statements do not change.

- [#67](https://github.com/schlepjs/datatap/pull/67) [`19c4236`](https://github.com/schlepjs/datatap/commit/19c423641c2cf508a7c2972f7489866c90970e77) Thanks [@ItayBen-Ami](https://github.com/ItayBen-Ami)! - `sqliteSource`, `postgresSource` and `duckdbSource` no longer return the `_datatap_load_id` column of a table that datatap loaded. Reading such a table failed with a `data` error, because the engine reserves that column for the load id of the run that writes the row. A table saved by one run can now be the source of the next.
- Updated dependencies [[`6652399`](https://github.com/schlepjs/datatap/commit/6652399d6f4c485ad75a25f2ac18434ecf8febaa), [`e9d3e17`](https://github.com/schlepjs/datatap/commit/e9d3e172f096cd7e98c6ff54b79d74afae97c5bb), [`a0638e4`](https://github.com/schlepjs/datatap/commit/a0638e4103a94034c74e6246157b4f6b62fe9950), [`42a5086`](https://github.com/schlepjs/datatap/commit/42a5086ccb604aa393ed8caa117091ccafac1c85), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a), [`d6a4109`](https://github.com/schlepjs/datatap/commit/d6a410943d8c58487013737e4fdcbe85f16553be), [`81f583c`](https://github.com/schlepjs/datatap/commit/81f583c6356f75ebf224db8f95fa3c5cd3a43783), [`6502da9`](https://github.com/schlepjs/datatap/commit/6502da9fffb77cf31c6f0b68736ddb58d59b9153), [`85917d6`](https://github.com/schlepjs/datatap/commit/85917d69deb6837af414ec32b1f78ab0c37cd217), [`10532d7`](https://github.com/schlepjs/datatap/commit/10532d7d1b1161db916b05306199a06dbb6c73b9), [`4fcc932`](https://github.com/schlepjs/datatap/commit/4fcc932fdb687dfd8ebca8ff06a9c6fcf0a360b8), [`4b89dd2`](https://github.com/schlepjs/datatap/commit/4b89dd23bd6de255d1a89eacd92a352f42e7e0c8), [`7c3d481`](https://github.com/schlepjs/datatap/commit/7c3d4816b8330d94a4a56ca7a3eb6d57c83c4a2b), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a)]:
  - @datatap/core@0.1.0
