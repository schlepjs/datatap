---
"@datatap/sql": minor
"@datatap/sqlite": minor
"@datatap/postgres": minor
"@datatap/duckdb": minor
"datatap": minor
---

SQLite, Postgres and DuckDB now look at the real table before they write. A table dropped by hand, for example to change a merge resource's `primaryKey`, is created again by the next run. A table that holds rows but has no state fails the run with a `DataError` and is left as it is, while an empty one made by hand is adopted and gains the columns it lacks. A column dropped by hand fails the run with a message that names it, and a run with `fullRefresh: true` adds it back. Each run of a table with a stored schema sends two more statements, one catalog query before the source starts and one at the claim.

`@datatap/sql`: `SqlDriver` has a required `catalog` (`SqlCatalog`), which lists a table's column names and maps a logical column name to the physical one.
