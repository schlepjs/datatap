---
"@datatap/core": patch
"datatap": patch
---

A batch of a `merge` resource now sends its deletes before its upserts. When the destination takes two keys for one, such as `abc` and `ABC` in a column whose collation ignores case, a batch that loaded the new key and deleted the old one deleted both.
