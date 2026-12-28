---
"@datatap/core": patch
"@datatap/mysql": patch
"datatap": patch
---

An incremental load no longer skips a row whose cursor is a day that no calendar has, such as `2024-02-31` or `2024-00-10`. MySQL stores such days under `ALLOW_INVALID_DATES`. The cursor ranked them below every real date, so a later run left the row out and still succeeded. They now sort where MySQL puts them, between the last day of the month and the first day of the next. `load` never gets such a day as `lastValue`: it gets the last real day before it, because an API may reject the day or read it as a later one.

A run does not go back for rows that an earlier run skipped. If a cursor column can hold such days, run the resource once with `fullRefresh: true`. With `write: "append"`, the first run after the upgrade can store such a row a second time when an earlier run had already loaded it. The old state does not say whether it was loaded, so datatap loads it instead of leaving it out. `write: "merge"` is not affected.
