---
"@datatap/core": patch
"@datatap/clickhouse": patch
"@datatap/filesystem": patch
"@datatap/mysql": patch
"@datatap/postgres": patch
"@datatap/redis": patch
---

Library code that threw a plain `Error` now throws `DescribedError`, a tagged error with the same message and, when there was one, the same cause. `instanceof Error` still holds. This covers `memory()` (a duplicate table, an unknown table, and a second open transaction), a wait cancelled by an `AbortSignal` (`Cancelled while waiting ...`), and the destination messages for writing before a claim, claiming a table twice, a Postgres `DateStyle` that does not start with `ISO`, a MySQL connection with no database, and an S3 upload that returns no upload id.
