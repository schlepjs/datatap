# File sources

An app developer loads a folder of CSV, JSON Lines, Parquet or Avro files from a local directory or S3 with `filesystemSource({ storage }).files(name, { prefix, write, primaryKey, csv })`. The source lists the files, reads them in order of modified time and key, tags every row with `_datatap_file_row`, loads only the files newer than the stored cursor on later runs, and never writes to the folder it reads.

## Sub-features

- `file-source-load` a first run reads `customers.csv` (`replace`), five `orders-N.csv` files of 50 rows (`merge` by `id`) and `events.avro`, a snappy Avro file of 40 rows that fastavro wrote (`merge` by `id`), stores each row once, and commits a checkpoint at the end of every file. The `events` columns come out as `score:double`, `active:bool`, `big:bigint` (rows 4, 8, ... hold 2^60 + id, past the safe integer range), `at:timestamp`, and `day` and `price` (a decimal) as `text`.
- `file-source-grow` after `seed-source --grow 2` adds `orders-6.csv` a run loads exactly the 2 new rows, and the cursor moves to `2026-09-01T00:00:00.000Z|orders-6.csv|000000000002`.
- `file-source-repeat` a run with no new file loads 0 orders and 0 events and leaves the orders and events rows, load ids and cursors as they were. `customers` is `replace`, so it reloads its 5 rows under the new run's load id.
- `file-source-source-untouched` the source folder still holds the 5 customer rows, every order row `seed-source` wrote and the unchanged `events.avro` (`source-rows` counts the data lines of `customers.csv` and each `orders-N.csv`, and reports `events` as 40 only while `events.avro` is byte for byte the fixture, so it does not see a changed row or an extra file).

## How to get to it (user POV)

- The app drops exports into a folder or a bucket and runs `datatap({ destination }).run([source.files("orders", { prefix: "orders-", write: "merge", primaryKey: "id" })])` on a schedule.

## Driving it with verify/pipeline.ts

Preconditions:

- Any destination. No fixture API runs: the source is a folder that `seed-source --source-files DIR` creates (a directory that does not exist yet) and the harness only reads.

- **Whole journey.** `verify/scripts/journeys.sh --journey file-source --sqlite <file>`, or `--duckdb <file>`, `--postgres <url>`, `--mysql <url>`, `--clickhouse <url>`, `--redis <url>`, `--filesystem <dir>`, `--s3 <endpoint>`.
- **`load`.** `seed-source`, then `run`. Checks: `outcomes` `customers:loaded:5`, `orders:loaded:250`, `events:loaded:40`, `orders-checkpoints` 5, one load id each, no `progress`, `orders-state-cursor` `2026-01-01T05:00:00.000Z|orders-5.csv|000000000050` with boundary `["[250]"]` (one key, which is why the cursor column is unique per row), `events-state-cursor` `2026-01-01T00:00:00.000Z|events.avro|000000000040` with boundary `["[40]"]`, `events-stored-columns`, `source-rows` 250 orders, 5 customers and 40 events.
- **`grow`.** `seed-source --grow 2`, then `run`. Checks: `orders:loaded:2`, `events:loaded:0`, 252 rows, `orders-rows-per-load` 250 and 2, the cursor above with boundary `["[252]"]`.
- **`repeat`.** `run` again. Checks: `orders:loaded:0`, `events:loaded:0`, the same rows, load ids and cursors.
- **By hand.** `node verify/pipeline.ts seed-source --source-files /tmp/x/files`, `node verify/pipeline.ts run --source-files /tmp/x/files --sqlite /tmp/x/dst.db`, `seed-source --source-files /tmp/x/files --grow 2`, `run` again, then `dump --sqlite /tmp/x/dst.db`.

## Gotchas

- `events.avro` is `verify/sql-source/fixtures/events.avro`, written once by `write-events.py` in the same folder (`python write-events.py events.avro`, needs `fastavro` and `python-snappy`) and copied by `seed-source`. It is a real fastavro file with a fixed sync marker, so the source's Avro reader is checked against a writer other than datatap's own. Its modified time is the first file's, so the cursor reads `2026-01-01T00:00:00.000Z|events.avro|...`. It is a `--source-files` fixture only: the SQL source journeys have no `events` table, and the snapshot of every destination reports `events` as `missing` there.
- The orders files get modified times in January 2026 (`utimes`) and the grown file gets 1 September 2026, so the order of the files does not depend on how fast the harness writes them. A real folder gets the time of the write.
- `--touch` is refused for `--source-files`: an overwritten file is loaded again in full, so `append` would duplicate its rows and the journey would have nothing to assert beyond the documented limit. The unit tests in `packages/filesystem` cover it.
- The journey reads from a local directory only. The source's own tests run on `localDirectory()` too: on Floci only the S3 storage contract (`list` with `size`, and `readRange`) is tested, not `filesystemSource` over `s3()`.
- There is no kill test: a run stopped inside a file resumes from a stored position (`{ "version": 1, "lastModified", "key", "row" }`), and the files hold 50 rows while positions are written every 1,000 rows, so the journey never stops mid-file. `packages/filesystem/src/source.property.test.ts` cuts a run at every position.
- On ClickHouse the snapshot looks for rows ahead of the stored cursor (`rows-ahead-of-state`, part of `no-unaccounted-rows`) only when the cursor field is `updated_at`. The `_datatap_file_row` cursor is text that `parseDateTime64BestEffort` cannot read, and comparing it as a timestamp made the checker exit 1 on every `file-source` step.
