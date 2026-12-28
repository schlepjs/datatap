---
"@datatap/sql": minor
---

`TableReading` has `keyCondition(column, operator, placeholder, value)` in place of `keyPlaceholder(column, placeholder)`. It returns the whole comparison, so a reader can choose how a column is compared with one value.
