---
"@datatap/clickhouse": minor
---

The ClickHouse destination now looks at its table before a run writes. A table you drop is created again and loaded from the beginning, and the marker tables (`_datatap_state__<table>__v<n>`) can stay, so changing a `merge` primary key needs `DROP TABLE` and nothing else. A table that holds rows but has no marker tables fails the run with a `DataError` that says datatap did not create it, and its rows are left alone, where an earlier version appended to them. An empty table with no marker tables is adopted and loaded. A column that was dropped from the table fails the run with a message that names it, or is added back when the run empties the table. A column whose type is not the one datatap creates (ClickHouse stores `NULL` or a changed value for text that does not fit it) fails the run and names the type it found and the type it needs, and a `LowCardinality(...)` wrapper is accepted.
