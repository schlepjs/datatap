---
"@datatap/clickhouse": minor
---

The ClickHouse destination now looks at its table before a run writes. A table you drop is created again and loaded from the beginning, and the marker tables (`_datatap_state__<table>__v<n>`) can stay, so changing a `merge` primary key needs `DROP TABLE` and nothing else. Dropping only the marker tables, with the rows still in the table, no longer continues into the old rows: the run fails with a `DataError` that says datatap did not create the table, and its rows are left alone, where an earlier version appended to them. An empty table with no marker tables is adopted and loaded. A column that was dropped from the table fails the run with a message that names it, or is added back when the run empties the table (`replace` or `fullRefresh: true`).

Hand-tuned column types are now refused. A column whose type is not the one datatap creates fails the run and names the type it found and the type it needs, because ClickHouse stores `NULL` or a changed value for a value that does not fit. A `LowCardinality(...)` wrapper around the type datatap creates is accepted, and any other change is not.
