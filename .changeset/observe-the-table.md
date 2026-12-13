---
"@datatap/core": minor
"@datatap/sql": patch
"@datatap/mysql": patch
"@datatap/clickhouse": patch
"@datatap/redis": patch
"@datatap/filesystem": patch
"datatap": minor
---

The engine now looks at the real table before it writes, and compares it with the stored state. This applies to `memory()`, SQLite, Postgres, DuckDB, MySQL and ClickHouse, and the next three changesets give the detail for each. The filesystem, S3 and Redis destinations have no table of their own and behave as before.

- A table that was dropped is created again, and the run starts from the beginning with the old cursor and resume point ignored. "Drop the table", the advice in the errors for a changed `primaryKey` or write mode, now works.
- A table that holds rows but has no state fails the run with a `DataError` and is left as it is, where a run used to write into it. A `replace` resource no longer writes over rows it did not create.
- An empty table that has no state, such as one made by hand, is adopted and loaded.
- A column that was dropped from the table fails the run with a message that names it, unless the run empties the table (`replace` or `fullRefresh: true`), which adds the column back. A column of another type than the state recorded fails with a message that names both types, on the destinations where the database would not reject the value itself.
- A run that started from the stored cursor and finds the table gone at the claim stops with a retryable `DestinationError` before it writes anything, and the next run loads from the beginning.

`memory()` gains `dropTable(name)` and `dropState(name)`, for tests that make a table or its state disappear.

Breaking for custom destinations: `DestinationConnection` has a required `observe(expected, signal)`, and `DestinationTransaction` has required `observe(expected)` and `hasRows(table)`. A destination that cannot look at its table returns `{ kind: "in-state" }` from `observe` and `false` from `hasRows`, which keeps today's behavior. `ObservedTable` and `ColumnDrift` are exported from `@datatap/core`.
