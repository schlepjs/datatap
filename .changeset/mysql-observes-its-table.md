---
"@datatap/mysql": patch
---

The MySQL destination now looks at its real table before it writes, so the engine can compare it with the stored state. A table that was dropped is created again and loaded from the beginning, so the "Drop the table" advice in schema errors works. A table that holds rows but has no state fails the run with a `DataError` and keeps its rows, where a run used to append to them. A table with columns, no rows and no state, which a run killed between its schema changes and its move leaves behind, is adopted and loaded. A column dropped by hand fails the run with a message that names it, and a run that empties the table (`replace` or `fullRefresh: true`) adds it back. A column whose type was changed by hand fails the run with a `DataError` that names the column, the type found and the type datatap needs, before anything is written, because MySQL would otherwise cut or convert a value that does not fit.
