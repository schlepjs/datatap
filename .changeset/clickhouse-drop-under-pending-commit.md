---
"@datatap/clickhouse": patch
---

The ClickHouse destination no longer rebuilds a dropped table from the rows of one commit. When a run records its commit but dies before it moves its rows, and you drop the table, the next run used to create the table from that one commit and plan an incremental load from the stored cursor, so the table held only the last commit's rows and nothing failed. A claim now drops such a stage without applying it when the table is gone and an older commit exists, and the run loads the table again from the beginning. A stage that replaces the table, the first commit of a table, and a commit whose stage was created by `CREATE TABLE` still create the table, and a stage that another run already moved is never applied to a table that is gone, so no empty table is created from it.
