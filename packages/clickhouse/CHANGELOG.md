# @datatap/clickhouse

## 0.4.0

### Patch Changes

- [#102](https://github.com/schlepjs/datatap/pull/102) [`b5b73ba`](https://github.com/schlepjs/datatap/commit/b5b73bac816b7a3b9c6f775e730ed55417b23884) Thanks [@Dolevkle](https://github.com/Dolevkle)! - A ClickHouse run no longer stores converted values when someone retypes a column of its table while it runs. The transaction used to read the table's columns at its claim and copy the table into its stage only at the first write, so a column retyped in between (for example to `Nullable(Int8)`) was copied too, and the commit stored `NULL` for 300. The run now creates its stage right after the claim and checks the stage's columns, so a retype before that check fails the run with a `DataError` that names the column, and a retype after it fails the commit with `CommitNotApplied`. A run that writes nothing drops its empty stage at the commit and records no pending move. The hint of `CommitNotApplied` now says to put the columns back when the table changed during the run.
- Updated dependencies [[`57793fd`](https://github.com/schlepjs/datatap/commit/57793fdee7e288d0da9e07214f190ec9e867189e), [`57793fd`](https://github.com/schlepjs/datatap/commit/57793fdee7e288d0da9e07214f190ec9e867189e), [`5b27bd1`](https://github.com/schlepjs/datatap/commit/5b27bd1b0ba9c33dba1c52a7768f3f47efeb3974), [`57793fd`](https://github.com/schlepjs/datatap/commit/57793fdee7e288d0da9e07214f190ec9e867189e), [`73814a8`](https://github.com/schlepjs/datatap/commit/73814a8b780ddd3e1b725bad1c887975bd319c73), [`ec60089`](https://github.com/schlepjs/datatap/commit/ec60089cb9fe089bb26bef5f1359e910f34c9b40)]:
  - @datatap/core@0.4.0

## 0.3.0

### Minor Changes

- [#86](https://github.com/schlepjs/datatap/pull/86) [`7f2b54c`](https://github.com/schlepjs/datatap/commit/7f2b54c0fc4a91b785f80be144f5665b184d2ecd) Thanks [@Dolevkle](https://github.com/Dolevkle)! - The ClickHouse destination now looks at its table before a run writes. A table you drop is created again and loaded from the beginning, and the marker tables (`_datatap_state__<table>__v<n>`) can stay, so changing a `merge` primary key needs `DROP TABLE` and nothing else. Dropping only the marker tables, with the rows still in the table, no longer continues into the old rows: the run fails with a `DataError` that says datatap did not create the table, and its rows are left alone, where an earlier version appended to them. An empty table with no marker tables is adopted and loaded. A column that was dropped from the table fails the run with a message that names it, or is added back when the run empties the table (`replace` or `fullRefresh: true`).

  Hand-tuned column types are now refused. A column whose type is not the one datatap creates fails the run and names the type it found and the type it needs, because ClickHouse stores `NULL` or a changed value for a value that does not fit. A `LowCardinality(...)` wrapper around the type datatap creates is accepted, and any other change is not.

### Patch Changes

- [#86](https://github.com/schlepjs/datatap/pull/86) [`7f2b54c`](https://github.com/schlepjs/datatap/commit/7f2b54c0fc4a91b785f80be144f5665b184d2ecd) Thanks [@Dolevkle](https://github.com/Dolevkle)! - The ClickHouse destination no longer rebuilds a dropped table from the rows of one commit. When a run records its commit but dies before it moves its rows, and you drop the table, the next run used to create the table from that one commit and plan an incremental load from the stored cursor, so the table held only the last commit's rows and nothing failed. A claim now drops such a stage without applying it when the table is gone and an older commit exists, and the run loads the table again from the beginning. A stage that replaces the table, the first commit of a table, and a commit whose stage was created by `CREATE TABLE` still create the table, and a stage that another run already moved is never applied to a table that is gone, so no empty table is created from it.

- [#95](https://github.com/schlepjs/datatap/pull/95) [`b4dfd66`](https://github.com/schlepjs/datatap/commit/b4dfd669fb5641b453fe149b464555a7ab7152b8) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Library code that threw a plain `Error` now throws `DescribedError`, a tagged error with the same message and, when there was one, the same cause. `instanceof Error` still holds. This covers `memory()` (a duplicate table, an unknown table, and a second open transaction), a wait cancelled by an `AbortSignal` (`Cancelled while waiting ...`), and the destination messages for writing before a claim, claiming a table twice, a Postgres `DateStyle` that does not start with `ISO`, a MySQL connection with no database, and an S3 upload that returns no upload id.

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

- Updated dependencies [[`341f54c`](https://github.com/schlepjs/datatap/commit/341f54ca9a2c152b063468ab5c0cddd43460b070), [`76631a1`](https://github.com/schlepjs/datatap/commit/76631a1324f703227764731b5bd1d55ab9066c74)]:
  - @datatap/core@0.2.0

## 0.1.1

### Patch Changes

- [#74](https://github.com/schlepjs/datatap/pull/74) [`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Point the `repository` field at `schlepjs/datatap`, where the code now lives.
- Updated dependencies [[`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5)]:
  - @datatap/core@0.1.1

## 0.1.0

### Minor Changes

- [#56](https://github.com/schlepjs/datatap/pull/56) [`ee62552`](https://github.com/schlepjs/datatap/commit/ee6255266d27dc3443eeddb720595f2fd60ad42d) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Add `@datatap/clickhouse` and the `datatap/clickhouse` subpath, a ClickHouse destination on `@clickhouse/client`, which you install only if you load into ClickHouse. `clickhouse({ url })` connects and `clickhouse({ client })` uses a client you own and never closes. ClickHouse has no transactions, so a run writes to a staging table and its commit records the new state with an atomic `CREATE TABLE` and then moves the staged rows into the table with one partition move. A run that dies leaves no visible row, a run that dies after recording its commit is finished by the next run of that table, and two runs of one table never duplicate or lose rows: the second to commit fails with a `transient` error. `merge` tables are `ReplacingMergeTree`, so read them with `FINAL`. Timestamps are stored as UTC text (`YYYY-MM-DDTHH:MM:SS.ffffffZ`) so that years 1 to 9999 round trip, and doubles round trip exactly. Refused connections, timeouts, missing tables and Keeper or overload errors are classified as `transient`, wrong credentials and a read-only user as `auth`, and values ClickHouse cannot parse as `data`.

### Patch Changes

- Updated dependencies [[`6652399`](https://github.com/schlepjs/datatap/commit/6652399d6f4c485ad75a25f2ac18434ecf8febaa), [`e9d3e17`](https://github.com/schlepjs/datatap/commit/e9d3e172f096cd7e98c6ff54b79d74afae97c5bb), [`a0638e4`](https://github.com/schlepjs/datatap/commit/a0638e4103a94034c74e6246157b4f6b62fe9950), [`42a5086`](https://github.com/schlepjs/datatap/commit/42a5086ccb604aa393ed8caa117091ccafac1c85), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a), [`d6a4109`](https://github.com/schlepjs/datatap/commit/d6a410943d8c58487013737e4fdcbe85f16553be), [`81f583c`](https://github.com/schlepjs/datatap/commit/81f583c6356f75ebf224db8f95fa3c5cd3a43783), [`6502da9`](https://github.com/schlepjs/datatap/commit/6502da9fffb77cf31c6f0b68736ddb58d59b9153), [`85917d6`](https://github.com/schlepjs/datatap/commit/85917d69deb6837af414ec32b1f78ab0c37cd217), [`10532d7`](https://github.com/schlepjs/datatap/commit/10532d7d1b1161db916b05306199a06dbb6c73b9), [`4fcc932`](https://github.com/schlepjs/datatap/commit/4fcc932fdb687dfd8ebca8ff06a9c6fcf0a360b8), [`4b89dd2`](https://github.com/schlepjs/datatap/commit/4b89dd23bd6de255d1a89eacd92a352f42e7e0c8), [`7c3d481`](https://github.com/schlepjs/datatap/commit/7c3d4816b8330d94a4a56ca7a3eb6d57c83c4a2b), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a)]:
  - @datatap/core@0.1.0
