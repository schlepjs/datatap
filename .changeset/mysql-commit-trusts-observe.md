---
"@datatap/mysql": patch
---

The MySQL commit no longer reads the table's columns again before it applies schema changes. The engine already looks at the table under the table lock and passes on only a missing table or column, so a commit sends one query fewer per schema change. A column with the wrong type still fails the run, with the engine's message.
