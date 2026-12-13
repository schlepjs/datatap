---
"@datatap/redis": patch
---

An `entry()` whose `ttlMs` is not a positive whole number of milliseconds throws a `TypeError`: `the ttlMs of the entry for <table> must be a whole number of milliseconds above 0, got <value>.` The values that are accepted are unchanged.
