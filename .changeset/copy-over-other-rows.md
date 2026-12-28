---
"@datatap/core": patch
"datatap": patch
---

The first copy of a `changes()` resource now fails when the destination's table already holds rows of another load, with a hint to run with `fullRefresh: true`. This happens with `restart: true` over an unfinished copy, and when a table that `table()` loaded before switches to `changes()`. Before, the copy only upserted, so a row that the source no longer had stayed in the destination for ever and no run reported it. Other resources keep their `restart` behavior.
