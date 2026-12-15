---
"@datatap/core": patch
"@datatap/mysql": patch
"datatap": patch
---

A timestamp whose offset puts its instant before year 1 in UTC, such as `0001-01-01T15:58:59+15:59`, is now text and no longer a timestamp. Before, core accepted it and wrote it as a year 0000 UTC string that it could not read back, so the JSON Lines destination stored a `timestamp` value that was not a timestamp. In a column that already holds timestamps, such a value now goes to the column's text variant, as any other text does, and it cannot be a timestamp primary key.
