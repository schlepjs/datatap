# @datatap/core

## 0.3.0

### Minor Changes

- [#86](https://github.com/schlepjs/datatap/pull/86) [`7f2b54c`](https://github.com/schlepjs/datatap/commit/7f2b54c0fc4a91b785f80be144f5665b184d2ecd) Thanks [@Dolevkle](https://github.com/Dolevkle)! - The engine now looks at the real table before it writes, and compares it with the stored state. This applies to `memory()`, SQLite, Postgres, DuckDB, MySQL and ClickHouse, and the next three changesets give the detail for each. The filesystem, S3 and Redis destinations have no table of their own and behave as before.

  - A table that was dropped is created again, and the run starts from the beginning with the old cursor and resume point ignored. "Drop the table", the advice in the errors for a changed `primaryKey` or write mode, now works.
  - A table that holds rows but has no state fails the run with a `DataError` and is left as it is, where a run used to write into it. A `replace` resource no longer writes over rows it did not create.
  - An empty table that has no state, such as one made by hand, is adopted and loaded.
  - A column that was dropped from the table fails the run with a message that names it, unless the run empties the table (`replace` or `fullRefresh: true`), which adds the column back. A column of another type than the state recorded fails with a message that names both types, on the destinations where the database would not reject the value itself.
  - A run that started from the stored cursor and finds the table gone at the claim stops with a retryable `DestinationError` before it writes anything, and the next run loads from the beginning.

  `memory()` gains `dropTable(name)` and `dropState(name)`, for tests that make a table or its state disappear.

  Breaking for custom destinations: `DestinationConnection` has a required `observe(expected, signal)`, and `DestinationTransaction` has required `observe(expected)` and `hasRows(table)`. A destination that cannot look at its table returns `{ kind: "in-state" }` from `observe` and `false` from `hasRows`, which keeps today's behavior. `ObservedTable` and `ColumnDrift` are exported from `@datatap/core`.

### Patch Changes

- [#95](https://github.com/schlepjs/datatap/pull/95) [`b4dfd66`](https://github.com/schlepjs/datatap/commit/b4dfd669fb5641b453fe149b464555a7ab7152b8) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Library code that threw a plain `Error` now throws `DescribedError`, a tagged error with the same message and, when there was one, the same cause. `instanceof Error` still holds. This covers `memory()` (a duplicate table, an unknown table, and a second open transaction), a wait cancelled by an `AbortSignal` (`Cancelled while waiting ...`), and the destination messages for writing before a claim, claiming a table twice, a Postgres `DateStyle` that does not start with `ISO`, a MySQL connection with no database, and an S3 upload that returns no upload id.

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

- [#83](https://github.com/schlepjs/datatap/pull/83) [`76631a1`](https://github.com/schlepjs/datatap/commit/76631a1324f703227764731b5bd1d55ab9066c74) Thanks [@Dolevkle](https://github.com/Dolevkle)! - `@datatap/filesystem` gains `filesystemSource`, a source for files. `filesystemSource({ storage }).files(name, { prefix })` reads CSV, JSON Lines and Parquet files from a local directory or S3, tags each row with `_datatap_file_row`, loads only newer files on later runs and resumes inside a file. A new `FileReadError` names the file and the record that failed.

  Breaking for custom `Storage` implementations: `ListedObject` has a required `size` (bytes), which `list` must now return. `localDirectory()` and `s3()` already do.

## 0.1.1

### Patch Changes

- [#74](https://github.com/schlepjs/datatap/pull/74) [`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Point the `repository` field at `schlepjs/datatap`, where the code now lives.

## 0.1.0

### Minor Changes

- [#5](https://github.com/schlepjs/datatap/pull/5) [`6652399`](https://github.com/schlepjs/datatap/commit/6652399d6f4c485ad75a25f2ac18434ecf8febaa) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Make the API clearer before the first release, and add the `datatap` package.

  - **Breaking:** resource option `writeDisposition` is now `write` (`"append" | "replace" | "merge"`).
  - **Breaking:** `incremental: { cursor, initialValue }` is now `incremental: { field, start }`, in core and in `datatap/rest`, so "cursor" only means the pagination style.
  - `pipeline.run(target, { fullRefresh: true })` reloads everything: it ignores stored incremental values and empties tables first.
  - `pipeline.run(target, { onProgress })` reports `resource-started`, `batch-loaded` and `resource-finished` events. An exception thrown by the callback is logged and the run continues.
  - New `datatap` package: install one package and import from `datatap`, `datatap/rest`, `datatap/sqlite` and `datatap/postgres`. All packages are released with the same version.
  - `datatap/rest`: an explicit `retry: { maxRetries: undefined }` no longer turns into unlimited retries; each retry option now falls back to its default on its own.
  - `IncrementalValue` replaces the `CursorValue` type.
  - **Breaking:** `run` rejects with a `RunError` instead of the underlying error. `error.cause` holds the `ExtractError`, `DataError`, `DestinationError`, `StateError` or `CancelledError`, and `error.resources` lists every resource as `loaded`, `failed` or `skipped`, with the run's `loadId`. Aborting the `signal` rejects the same way, with a `CancelledError` cause.
  - Every error has a `kind` (`auth`, `rate-limit`, `transient`, `data`, `cancelled` or `unknown`), a `retryable` flag and an optional `hint`. A `load` function classifies its own errors by throwing one with a `kind` and `hint`. `datatap/rest` classifies HTTP statuses, network errors and bad responses.
  - **Breaking:** the `ResourceLoad` type is now `LoadedResource`, with `status: "loaded"`. `ResourceOutcome`, `FailureKind` and `isRetryableKind` are exported.
  - `onProgress` receives `resource-failed`, and `batch-loaded` carries `estimatedTotal`. A `load` function reports one with `setEstimatedTotal(count)`; `datatap/rest` does when an `offset` paginator has a `totalPath`.

- [#19](https://github.com/schlepjs/datatap/pull/19) [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Move to a Drizzle-style API with typed resources and state per table.

  - **Breaking:** `createPipeline({ name, destination, batchSize })` is now `datatap({ destination, batchSize })`. The client has no name, and `run` takes one resource or an array of them.
  - **Breaking:** `defineResource({ name, ... })` is now `resource(name, { ... })`, `incremental` is now `cursor`, and `tableName` is now `table`. `defineSource` and the `Source` type are removed. Pass an array of resources to `run` instead.
  - `resource()` checks `primaryKey` and `cursor.field` against the records that `load` yields, so a misspelled field does not compile. `write: "merge"` without a `primaryKey` does not compile either, and throws a `TypeError` when it runs.
  - **Breaking:** `restApi({ name, client, resources })` is now `rest(options).resource(name, options)`. The client options move into `rest()`. The endpoint options (`path`, `params`, `headers`, `dataPath`) move into the resource. `paginator: { type: "link-header" }` is now `paginate: "link-header"`.
  - **Breaking:** a dependent resource passes the parent resource itself, as in `parent: issues, include: ["id"], path: "issues/{number}/comments"`. TypeScript checks the placeholders and `include` against the parent's record type, so an unknown parent or a cycle cannot be written.
  - **Breaking:** `map` is replaced by `schema`, which takes any Standard Schema (Zod, Valibot, ArkType, Effect Schema), and `filter`. The schema's output is the stored row, and placeholders read the parent record as its schema returned it.
  - `rest({ concurrency })` fetches the children of that many parents at once and stores them in parent order. With 20 ms of latency per request, 64 cut a run of 500 parents from 11.9 s to 0.45 s.
  - `bearer(token)`, `basic(username, password)` and `apiKey(name, value, location)` build `auth`. `bearer` sends no header for an empty or missing token.
  - **Breaking:** state is one `_datatap_state` row per table, keyed by `table_name`, instead of one row per pipeline. Runs that load different tables never touch each other's cursor, and on Postgres they never wait for each other. State from earlier builds is not read. Drop `_datatap_state` before the first run.
  - **Breaking:** `StateError` has `table` instead of `pipeline`, and `RunError` and `CancelledError` no longer have `pipeline`. For destination authors, `DestinationTransaction.lockResource` and `lockState` are replaced by `claim(table, signal)`, which locks the table until the transaction ends and returns its stored state. `DestinationConnection.readState(table, signal)` takes the table.

- [`81f583c`](https://github.com/schlepjs/datatap/commit/81f583c6356f75ebf224db8f95fa3c5cd3a43783) Thanks [@Dolevkle](https://github.com/Dolevkle)! - First engine release. Define resources and sources, and run pipelines with incremental cursors, schema inference and evolution (variant columns for type conflicts), and append, replace or merge writes. Each resource commits its rows, schema and cursor in one transaction. Includes the `memory()` destination for tests and the `@datatap/sqlite` destination built on `node:sqlite`.

- [#3](https://github.com/schlepjs/datatap/pull/3) [`10532d7`](https://github.com/schlepjs/datatap/commit/10532d7d1b1161db916b05306199a06dbb6c73b9) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Add `@datatap/postgres`, a Postgres destination for Supabase, Neon, RDS or self-hosted Postgres. Columns get native types (`bigint`, `double precision`, `boolean`, `timestamptz`, `jsonb`), tables go in a configurable schema, schema changes run inside the load transaction, inserts are chunked under Postgres's parameter limit, and names longer than 63 characters are shortened with a stable hash. Schema inference in core now detects ISO 8601 date-time strings with a time zone as `timestamp` columns. They still fit existing `text` columns, so existing tables are unaffected.

- [#2](https://github.com/schlepjs/datatap/pull/2) [`4fcc932`](https://github.com/schlepjs/datatap/commit/4fcc932fdb687dfd8ebca8ff06a9c6fcf0a360b8) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Add `@datatap/rest`, a declarative REST API source. Describe the endpoints, and it handles pagination (`auto`, `link-header`, `next-url`, `cursor`, `offset`, `page-number`), auth (bearer, basic, API key) with credentials sent only to the API's own origin, retries with backoff that honor `Retry-After`, request rate limits, and incremental query parameters. `map` reshapes records, and the exported `readPath` reads nested fields such as `user.login`. Core now exports the `WriteOptions` and `PrimaryKey` types, and its optional resource fields accept explicit `undefined`.

- [#34](https://github.com/schlepjs/datatap/pull/34) [`4b89dd2`](https://github.com/schlepjs/datatap/commit/4b89dd23bd6de255d1a89eacd92a352f42e7e0c8) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Resume long runs from checkpoints.

  - A `load` function can yield `position(value)` between records or pages. At the first position after `batchSize` records, datatap commits the rows, the schema and the position in one transaction. A run that fails, is cancelled or is killed loses only the records after its last checkpoint, and the next run gets the position as `resumeFrom` on its context and continues, storing every record once. A source that yields no positions keeps the one-transaction, all-or-nothing behavior.
  - `run(resources, { deadline })` takes a time budget in milliseconds. At the first position after it passes, the resource commits and stops as `partial`, and the resources after it are `skipped`. Run again to continue.
  - `run(resources, { restart: true })` drops an unfinished run's position and starts from the last completed cursor. Earlier checkpointed rows are not deleted: `merge` upserts them in place, while `append` inserts them again (use `fullRefresh: true` to truncate and reload).
  - **Breaking:** `LoadResult.resources` is a union on `status`: `loaded`, `partial` or `skipped`. Each entry still has `rowCount` and `schemaChanges`. `RunError.resources` can also list `partial` resources.
  - `onProgress` receives `resource-checkpointed` after each checkpoint and `resource-partial` when a resource stops early.
  - A run checks before each write that the table's stored progress is the one it expects. If another run took over, it stops `partial` instead of loading the same records twice.
  - The table state gains an optional `progress` field; existing states still read as version 2.

### Patch Changes

- [#14](https://github.com/schlepjs/datatap/pull/14) [`e9d3e17`](https://github.com/schlepjs/datatap/commit/e9d3e172f096cd7e98c6ff54b79d74afae97c5bb) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Cancelling a run no longer rolls back while a destination call is still running. The engine fires the call's signal and waits for it to settle first. Before, a SQLite commit that was waiting for a reader kept retrying after the rollback and could commit another run's transaction on a shared `DatabaseSync`. `DestinationTransaction.commit(signal)` and `DestinationConnection.readState(pipeline, signal)` now receive the signal; a destination that waits there should stop when it fires. Existing destinations that ignore the argument still type-check. The SQLite commit wait now stops at once when the run is cancelled.

  A cancelled run's outcome list now matches what the destination committed. A cancel no longer interrupts a commit: `commit` receives the run's signal, and when the commit completes, the resource is `loaded` instead of `failed`. Before, a cancel during a Postgres `COMMIT` reported the resource `failed` although its rows and cursor were committed. Resources that have not started when the run is cancelled are `skipped`, and a run whose resources all committed resolves.

- [#10](https://github.com/schlepjs/datatap/pull/10) [`a0638e4`](https://github.com/schlepjs/datatap/commit/a0638e4103a94034c74e6246157b4f6b62fe9950) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Stop silently losing fields when column names collide, and stop merging by a stale primary key.

  - **Breaking:** table, column and primary key names keep their Unicode letters and digits (`имя` stays `имя`, `café` stays distinct from `cafè`) instead of losing them. Any name with non-ASCII characters now maps to a new name: a field that used to land in `caf` now lands in `café`, and a table that used to be `caf` is now `café`. Data already loaded stays in the old table or column, and new rows go to the new one. An existing `merge` table whose primary key had such a name fails with the primary-key-change error below; drop the table (or rename its key column) to continue.
  - Two fields of one record that normalize to the same column, such as `fooBar` and `foo_bar`, now fail the run with a `DataError` naming both fields, instead of one overwriting the other.
  - Changing `primaryKey` on an existing `merge` table now fails the run with a `DataError` that says to drop the table, instead of upserting by the old key.
  - Postgres shortens identifiers to 63 UTF-8 bytes rather than 63 characters, matching Postgres's own limit for non-ASCII names.

- [#14](https://github.com/schlepjs/datatap/pull/14) [`42a5086`](https://github.com/schlepjs/datatap/commit/42a5086ccb604aa393ed8caa117091ccafac1c85) Thanks [@Dolevkle](https://github.com/Dolevkle)! - SQLite and Postgres failures now carry a real `kind` and a `hint` instead of `unknown`. `Destination` gains an optional `classify(error)` that returns a kind and a hint, or `undefined` to fall back to the `kind` and `hint` on the thrown value; `RunError.cause.cause` is still the driver's own error. If `classify` throws, the engine logs a warning and falls back to that default. Postgres maps SQLSTATE codes and classes plus Node network error codes: a bad password, an unknown role or a missing privilege is `auth`, a refused or dropped connection, a server shutdown, too many connections, a deadlock or a serialization failure is `transient`, and a rejected value (classes `22` and `23`) is `data`. When the Postgres server ends a run's connection, for example with `pg_terminate_backend` or a restart, the run now fails as `transient` with the `pg` error as its cause, instead of crashing the app with an uncaught `error` event. SQLite maps the primary result code of the `node:sqlite` error: busy and locked are `transient`, read-only is `auth`, and constraint, datatype mismatch, too big and range are `data`.

- [#11](https://github.com/schlepjs/datatap/pull/11) [`d6a4109`](https://github.com/schlepjs/datatap/commit/d6a410943d8c58487013737e4fdcbe85f16553be) Thanks [@Dolevkle](https://github.com/Dolevkle)! - The SQLite and Postgres destinations now use Effect inside. Their public API does not change: `sqlite()` and `postgres()` still return the Promise-based `Destination`, and failures still carry the driver's own error as their cause. Both packages now depend on `effect`, which `@datatap/core` already installs. `@datatap/core` adds an `@datatap/core/internal` subpath for datatap's own packages. It is not public API.

- [#10](https://github.com/schlepjs/datatap/pull/10) [`6502da9`](https://github.com/schlepjs/datatap/commit/6502da9fffb77cf31c6f0b68736ddb58d59b9153) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Order incremental cursor values by meaning instead of by text. Timestamps with different UTC offsets or trimmed fractions, and number-like strings such as `"9"` and `"10"`, no longer cause later records to be dropped. Dates (`2026-01-01`) and date-times without a zone compare as UTC instants with zoned timestamps, so a `start` written as a date no longer skips every later record. Cursor strings of different kinds now sort by kind first, so the stored cursor no longer depends on the order records arrive in. A record whose cursor value is not a number or a valid date (`""`, `0000-00-00`, `2026-02-30`) sorts below all of them, so it is loaded when first seen and never hides later records.

- [#10](https://github.com/schlepjs/datatap/pull/10) [`85917d6`](https://github.com/schlepjs/datatap/commit/85917d69deb6837af414ec32b1f78ab0c37cd217) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Overlapping runs of one pipeline no longer overwrite each other's state: each resource re-reads the state under a lock and merges only its own entries. Per-resource cursors are now keyed by table name, so resources with the same name in different sources no longer share a cursor. **Breaking:** cursors stored before this change, under the resource name, are no longer read, so the first run after upgrading starts each incremental resource from its `start` value (a `merge` resource upserts what it reloads; an `append` resource may load duplicates). `DestinationTransaction` gains `lockResource(scope, signal)`, `lockState(pipeline, signal)` and `readState`. The `AbortSignal` fires when the engine stops waiting for the lock; Postgres then destroys the waiting connection instead of returning it to the pool, and on Postgres 14 or later the server ends the waiting backend within about a second, while the other run still holds the lock (on older servers it lingers until that run commits). Cancelling a run that waits for another run's lock rejects at once, also when the signal was already aborted or no new connection can be opened.

- [#57](https://github.com/schlepjs/datatap/pull/57) [`7c3d481`](https://github.com/schlepjs/datatap/commit/7c3d4816b8330d94a4a56ca7a3eb6d57c83c4a2b) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Export the `run` helper from `@datatap/core/internal` and use it in `committedFiles`, so first-party packages have one way to run an Effect as a Promise. No behavior change.

- [#19](https://github.com/schlepjs/datatap/pull/19) [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Read every timestamp as the instant it names, and only type as `timestamp` what every destination can store.

  - A timestamp with a space instead of `T` and a year before 100, such as `0050-01-01 00:00:00Z`, was read as 1950 by `Date.parse` in Node and Bun. datatap now reads timestamps from their fields, so it keeps the year in schema inference and cursor order.
  - A string is a `timestamp` only from year 1, with a UTC offset up to ±15:59, and before the year 10000 in UTC. Postgres refused `0000-01-01T00:00:00Z` and offsets of ±16:00 and more, so the resource failed, and SQLite wrote `9999-12-31T23:59:59-01:00` as `+010000-01-01T00:59.000000Z`. Such values are now stored unchanged as `text`. A `Date` follows the same rule and outside it is stored as its ISO text.
  - Postgres rounded a seventh digit of a fraction of a second, where datatap's cursor and SQLite drop it. `datatap/postgres` now drops digits past microseconds too, so both destinations store the instant the cursor compares.
