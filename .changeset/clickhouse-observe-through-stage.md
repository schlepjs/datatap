---
"@datatap/clickhouse": patch
---

A ClickHouse run no longer stores converted values when someone retypes a column of its table while it runs. The transaction used to read the table's columns at its claim and copy the table into its stage only at the first write, so a column retyped in between (for example to `Nullable(Int8)`) was copied too, and the commit stored `NULL` for 300. The run now creates its stage right after the claim and checks the stage's columns, so a retype before that check fails the run with a `DataError` that names the column, and a retype after it fails the commit with `CommitNotApplied`. A run that writes nothing drops its empty stage at the commit and records no pending move. The hint of `CommitNotApplied` now says to put the columns back when the table changed during the run.
