---
"@datatap/postgres": minor
"@datatap/core": patch
"datatap": minor
---

`postgresSource(...).changes(name, { primaryKey, publication })` follows a Postgres table through logical decoding, so a row deleted in the source is removed from the destination and an update needs no timestamp column. The first run creates a replication slot when there is none and reads the table, no run drops or recreates a slot, a run moves a slot only to a position the destination has committed and fails when it finds the slot ahead of that position, and each later run applies the inserts, updates, deletes and primary key changes since the last committed run as a `merge`. Rows carry an `_lsn` column that is the resource's cursor. It needs `wal_level = logical` and a publication, keeps one slot per table, fails a TRUNCATE with a hint to run with `fullRefresh: true`, and reads at most `maxChanges` (10,000) changes per run. `@datatap/core/internal` exports `positionOf` and `cursorMark`.
