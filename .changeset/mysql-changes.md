---
"@datatap/mysql": minor
"@datatap/sql": minor
"datatap": minor
---

Add `mysqlSource().changes()`, which copies a table and then follows its inserts, updates, deletes and primary key changes from the MySQL 8.4 binary log. It only reads: it takes no lock and changes no setting. A copy fails with a hint when the binary log holds no transaction with a GTID, because datatap could not notice a later reset of the log. With a `pool`, it opens connections of its own with the settings of the pool, so nothing that the app left on a pooled connection reaches it. MySQL sessions of datatap now also lift a low `sql_select_limit` and raise `READ UNCOMMITTED` to `READ COMMITTED`.
