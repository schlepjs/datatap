---
"@datatap/sql": minor
"@datatap/sqlite": minor
"@datatap/postgres": minor
"@datatap/duckdb": minor
"datatap": minor
---

SQLite, Postgres and DuckDB now look at the real table before they write. A table dropped by hand, for example to change a merge resource's `primaryKey`, is created again by the next run and loaded from the beginning. A table that holds rows but has no state fails the run with a `DataError` and is left as it is, where SQLite failed with "already exists" and Postgres and DuckDB wrote into it. An empty one made by hand is adopted and gains the columns it lacks. A column dropped by hand fails the run with a message that names it, and a run that empties the table (`replace` or `fullRefresh: true`) adds it back. These destinations answer only `missing` for a column, because the database rejects a value that does not fit. Each run of a table with a stored schema sends two more statements, one catalog query before the source starts and one at the claim.

`@datatap/sql`: `SqlDriver` has a required `catalog` (`SqlCatalog`), which lists a table's column names and maps a logical column name to the physical one. A custom SQL driver built on the kit must provide it.
