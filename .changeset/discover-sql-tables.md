---
"@datatap/sql": minor
"@datatap/sqlite": minor
"@datatap/postgres": minor
"@datatap/mysql": minor
"@datatap/duckdb": minor
"datatap": minor
---

`sqliteSource`, `postgresSource`, `mysqlSource` and `duckdbSource` have a `tables({ configure })` method that reads the database catalog and returns one resource per base table, so `await tap.run(await shop.tables())` copies a database. A table with a primary key is a `merge` resource on that key, in key order, and a table without one is `replace`, or `append` when `configure` gives it a cursor. `configure(table)` receives a `DiscoveredTable` (`name`, `primaryKey`, `columns` with their `nullable` flag) and returns that table's options, which are spread over the defaults, or `false` to skip it. No cursor is ever guessed: set one with `configure`. `tables()` rejects with a `data` `SqlReadError` before building anything when a cursor names a column the table lacks (with the nearest real column in the hint) or a column that can be NULL. Views, multiple schemas and datatap's own `_datatap_` tables are left out.

`@datatap/sql`: `SqlReader` has a required `tables` (a catalog query that returns `DiscoveredTable`s). A custom reader built on the kit must provide it. `DiscoveredTable` is exported from `@datatap/sql` and from each database package.
