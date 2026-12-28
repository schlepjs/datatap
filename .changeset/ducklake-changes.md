---
"@datatap/duckdb": minor
"@datatap/sql": minor
"datatap": minor
---

Add `duckdbSource().changes()`, which copies a DuckLake table and then follows its inserts, updates, deletes and primary key changes from DuckLake's own change feed. It reads inside a read-only transaction, so put a SQLite catalog in WAL mode when others write to it during a run. It stops with a hint when a snapshot since the last run has expired. A regular DuckDB table keeps no history, so `changes()` fails there and points to `write: "replace"`.
