---
"@datatap/sql": minor
"@datatap/postgres": patch
---

`@datatap/sql` exports `changesResource`, the copy, cursor and delete logic that `postgresSource().changes()` now runs on. A source table with a column named `_lsn` now fails with a hint to rename it. Before, datatap overwrote the column.
