---
"@datatap/core": minor
"@datatap/sql": patch
"@datatap/mysql": patch
"@datatap/clickhouse": patch
"@datatap/redis": patch
"@datatap/filesystem": patch
"datatap": minor
---

The engine now looks at the real table before it writes, and compares it with the stored state. A table that was dropped makes the next run start from nothing, with the old cursor and resume point ignored. A table that has rows but no state fails the run with a `DataError` instead of being written to. A table that lost a column, or holds another type than the state recorded, fails with a message that says what to change. A run that started from the stored cursor and finds the table gone at the claim stops with a retryable `DestinationError`, before it writes anything. `memory()` observes its tables, and gains `dropTable(name)` and `dropState(name)` for tests. The SQL, MySQL, ClickHouse, Redis and filesystem destinations do not observe yet, so nothing changes for them.

Breaking for custom destinations: `DestinationConnection` has a required `observe(expected, signal)`, and `DestinationTransaction` has required `observe(expected)` and `hasRows(table)`. A destination that cannot look at its table returns `{ kind: "in-state" }` and `false`, which keeps today's behavior. `ObservedTable` and `ColumnDrift` are exported from `@datatap/core`.
