# @datatap/graphql

## 0.4.0

### Patch Changes

- [#100](https://github.com/schlepjs/datatap/pull/100) [`5b27bd1`](https://github.com/schlepjs/datatap/commit/5b27bd1b0ba9c33dba1c52a7768f3f47efeb3974) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Speed up hot paths across schema inference, incremental cursor tracking, CSV and JSON Lines I/O, GraphQL connection paging, and SQL batch writes; share timestamp parsing, identifier quoting, and state decoding helpers across packages; validate calendar dates in SQLite timestamp normalization; reject GraphQL resources passed as REST parents; and avoid double-closing DuckDB appenders.
- Updated dependencies [[`57793fd`](https://github.com/schlepjs/datatap/commit/57793fdee7e288d0da9e07214f190ec9e867189e), [`57793fd`](https://github.com/schlepjs/datatap/commit/57793fdee7e288d0da9e07214f190ec9e867189e), [`5b27bd1`](https://github.com/schlepjs/datatap/commit/5b27bd1b0ba9c33dba1c52a7768f3f47efeb3974), [`57793fd`](https://github.com/schlepjs/datatap/commit/57793fdee7e288d0da9e07214f190ec9e867189e), [`73814a8`](https://github.com/schlepjs/datatap/commit/73814a8b780ddd3e1b725bad1c887975bd319c73), [`ec60089`](https://github.com/schlepjs/datatap/commit/ec60089cb9fe089bb26bef5f1359e910f34c9b40)]:
  - @datatap/core@0.4.0
  - @datatap/rest@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [[`b4dfd66`](https://github.com/schlepjs/datatap/commit/b4dfd669fb5641b453fe149b464555a7ab7152b8), [`7f2b54c`](https://github.com/schlepjs/datatap/commit/7f2b54c0fc4a91b785f80be144f5665b184d2ecd)]:
  - @datatap/core@0.3.0
  - @datatap/rest@0.3.0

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
  - @datatap/rest@0.2.0

## 0.1.1

### Patch Changes

- [#74](https://github.com/schlepjs/datatap/pull/74) [`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Point the `repository` field at `schlepjs/datatap`, where the code now lives.
- Updated dependencies [[`eb91290`](https://github.com/schlepjs/datatap/commit/eb91290a1eff4843055e4eedeeb6b47e05a03de5)]:
  - @datatap/core@0.1.1
  - @datatap/rest@0.1.1

## 0.1.0

### Minor Changes

- [#70](https://github.com/schlepjs/datatap/pull/70) [`3f83097`](https://github.com/schlepjs/datatap/commit/3f830979eb871672a768982b712dd3d83e42d8aa) Thanks [@Dolevkle](https://github.com/Dolevkle)! - A `graphql()` resource can now depend on another. `resource(name, { parent, parentVariables, include, query })` runs the child query once per record of a parent `graphql()` resource and sends the fields that `parentVariables` maps (`{ number: "number" }`, a variable name and a dotted field path of the parent record) as variables, with their JSON type kept. `include` copies parent fields onto each child record as `_<parent>_<field>`, as it does in `rest()`, and `graphql({ concurrency })` runs the children of several parents at once. A parent field that is missing, `null`, an object, an array or an integer beyond `Number.MAX_SAFE_INTEGER` fails the run as a `data` error that names the variable, the field and the parent's URL, and sends no request. As for `rest()`, a child run fetches its parent in full and has no resume position, so a failed child run starts again from the first parent.

  A GraphQL record whose nested connection has more pages (`pageInfo.hasNextPage` is `true`) used to be stored with only its first page. It now fails the run as a `data` error that names the path of that connection, for example `data.issues.nodes[3].comments`, and says to load it as its own resource with `parent` or to leave `pageInfo` out of the nested selection to keep only its first page. A `nodes` or `edges` connection that selects `totalCount` reports it as the estimated total.

  `@datatap/rest/internal` now exports `loadPages`, `registerPlan`, `planOf` and the `PagedPlan` type in place of `loadPaged`. A source builds one `PagedPlan` with an `endpointAt` function, and the parent and child loop, includes and resume positions are shared by every source.

- [#69](https://github.com/schlepjs/datatap/pull/69) [`7a44b8c`](https://github.com/schlepjs/datatap/commit/7a44b8c396574cc86b6b6b36fb158c7475ad1553) Thanks [@Dolevkle](https://github.com/Dolevkle)! - Add `@datatap/graphql` and the `datatap/graphql` subpath, a GraphQL source for connections such as GitHub, Shopify and Linear. `graphql({ url, auth })` takes the same auth, `headers`, `retry`, `requestsPerSecond` and `fetch` as `rest()`, and `resource(name, { query, variables, dataPath })` sends each page as one POST of `{ query, variables }`. It reads `nodes` or `edges { node }` under `data.<dataPath>` (the resource name by default), skips `null` entries, and pages with `pageInfo { hasNextPage endCursor }` by setting the `$after` variable, so the query must declare it. A selection without `pageInfo`, a connection with more pages but no `$after`, and an object with `pageInfo` but no `nodes` or `edges` fail as `data` errors that say what to add. `cursor: { field, variable, toVariable }` sets one variable from the last loaded value for incremental loads. Runs resume from the page they stopped at, and `schema`, `filter`, `table`, `write` and `primaryKey` work as in `rest()`. A 200 response with an `errors` list always fails the run and never stores partial data: `THROTTLED`, `RATELIMITED`, `RATE_LIMITED` and `x-ratelimit-remaining: 0` are retried as `rate-limit`, `INTERNAL_SERVER_ERROR` as `transient`, `ACCESS_DENIED` as `auth`, and everything else is `data`. `@datatap/graphql` re-exports the auth helpers and error classes, so you never import `datatap/rest` for it.

  `@datatap/rest` gains the `@datatap/rest/internal` subpath for first-party sources. It has no semver promise.

### Patch Changes

- Updated dependencies [[`6652399`](https://github.com/schlepjs/datatap/commit/6652399d6f4c485ad75a25f2ac18434ecf8febaa), [`e9d3e17`](https://github.com/schlepjs/datatap/commit/e9d3e172f096cd7e98c6ff54b79d74afae97c5bb), [`a0638e4`](https://github.com/schlepjs/datatap/commit/a0638e4103a94034c74e6246157b4f6b62fe9950), [`42a5086`](https://github.com/schlepjs/datatap/commit/42a5086ccb604aa393ed8caa117091ccafac1c85), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a), [`d6a4109`](https://github.com/schlepjs/datatap/commit/d6a410943d8c58487013737e4fdcbe85f16553be), [`81f583c`](https://github.com/schlepjs/datatap/commit/81f583c6356f75ebf224db8f95fa3c5cd3a43783), [`3f83097`](https://github.com/schlepjs/datatap/commit/3f830979eb871672a768982b712dd3d83e42d8aa), [`7a44b8c`](https://github.com/schlepjs/datatap/commit/7a44b8c396574cc86b6b6b36fb158c7475ad1553), [`6502da9`](https://github.com/schlepjs/datatap/commit/6502da9fffb77cf31c6f0b68736ddb58d59b9153), [`85917d6`](https://github.com/schlepjs/datatap/commit/85917d69deb6837af414ec32b1f78ab0c37cd217), [`10532d7`](https://github.com/schlepjs/datatap/commit/10532d7d1b1161db916b05306199a06dbb6c73b9), [`a90e469`](https://github.com/schlepjs/datatap/commit/a90e469573b918876d1c7136305803bbdbf0e8e0), [`cf4f098`](https://github.com/schlepjs/datatap/commit/cf4f09892b3bfc242bf1bd51b2d3422a7b1e147f), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a), [`e95e8af`](https://github.com/schlepjs/datatap/commit/e95e8af8bea9c906af54275b529c60f7340e5d50), [`7c0388b`](https://github.com/schlepjs/datatap/commit/7c0388b1d1248879a7465bf0396b1f0b100f0ed7), [`00551c0`](https://github.com/schlepjs/datatap/commit/00551c06f4162c8ebbfb185e43ffc4b70025c2f5), [`2f1009a`](https://github.com/schlepjs/datatap/commit/2f1009a4201d61b60bfd00087165659244b92217), [`4fcc932`](https://github.com/schlepjs/datatap/commit/4fcc932fdb687dfd8ebca8ff06a9c6fcf0a360b8), [`7a44b8c`](https://github.com/schlepjs/datatap/commit/7a44b8c396574cc86b6b6b36fb158c7475ad1553), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a), [`4b89dd2`](https://github.com/schlepjs/datatap/commit/4b89dd23bd6de255d1a89eacd92a352f42e7e0c8), [`7c3d481`](https://github.com/schlepjs/datatap/commit/7c3d4816b8330d94a4a56ca7a3eb6d57c83c4a2b), [`382bcb6`](https://github.com/schlepjs/datatap/commit/382bcb6e99e14c8b31b49830523f0c88b1fbdf7a)]:
  - @datatap/core@0.1.0
  - @datatap/rest@0.1.0
