---
"@datatap/mysql": patch
"datatap": patch
---

`mysqlSource().table()` now reads past a `date` or `datetime` that no calendar has, such as `2024-02-31`, in a primary key. MySQL stores such dates under `ALLOW_INVALID_DATES`, and the next page failed with `Incorrect DATE value`.
