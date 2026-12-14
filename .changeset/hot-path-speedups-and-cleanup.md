---
"@datatap/core": patch
"@datatap/sqlite": patch
"@datatap/rest": patch
"@datatap/graphql": patch
"@datatap/filesystem": patch
"@datatap/duckdb": patch
"@datatap/sql": patch
---

Speed up hot paths across schema inference, incremental cursor tracking, CSV and JSON Lines I/O, GraphQL connection paging, and SQL batch writes; share timestamp parsing, identifier quoting, and state decoding helpers across packages; validate calendar dates in SQLite timestamp normalization; reject GraphQL resources passed as REST parents; and avoid double-closing DuckDB appenders.
