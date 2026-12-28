---
"@datatap/mysql": patch
"datatap": patch
---

`mysql({ pool })` and `mysqlSource({ pool })` no longer commit what the app left open on a pooled connection. datatap set `autocommit = 1` on it, and MySQL commits an open transaction then. Each session now starts with a `ROLLBACK`. Connections that datatap opens from a `uri` always speak utf8mb4, so a `charset` in the uri or an `init_connect` on the server no longer turns text such as `😀` into `?`. A pool or uri with `bigNumberStrings`, `rowsAsArray` or `nestTables` now works.
