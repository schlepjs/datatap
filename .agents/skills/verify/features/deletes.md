# Deletes

A `write: "merge"` resource with `deleted: (record) => boolean` removes the stored row of every record the source marks as deleted. The marked record still moves the cursor, a key that comes back later is stored again, and a run with nothing new changes nothing. `run` reports the marked records as `deletedCount`, next to `rowCount` for the live ones.

## Sub-features

- `del-remove` a record marked deleted removes the row with its primary key, and no other row.
- `del-count` the outcome's `deletedCount` counts the records marked as deleted, whether or not a row was stored for them, and `rowCount` counts only the live records.
- `del-cursor` a deletion record moves the stored cursor and its boundary, though no row carries that `updated_at`.
- `del-schema` a field that only deletion records carry (`deleted`) still adds its column.
- `del-recreate` a key that was deleted and later comes back live is stored again under the new run's load id.
- `del-idempotent` a run that sees only boundary records deletes and writes nothing.

## How to get to it (user POV)

- The app declares `api.resource("orders", { write: "merge", primaryKey: "id", cursor: { ... }, deleted: (row) => row.deleted === true })` and runs `datatap({ destination }).run(orders)` on a schedule. The API keeps serving a deleted record, with a marker and a newer `updated_at`.

## Driving it with verify/pipeline.ts

Preconditions:

- Any destination: every first-party destination implements `delete`, and the journey is in every destination's journey list in `verify/scripts/journeys.sh`.
- The destination's baseline precondition from the [index](./README.md). The journey runs with `run --deletes`, which gives `orders` `deleted: (row) => row["deleted"] === true`.

- **Whole journey.** `verify/scripts/journeys.sh --journey deletes` with `--sqlite <file>`, `--duckdb <file>`, `--postgres <url>`, `--mysql <url>`, `--clickhouse <url>`, `--redis <url>`, `--filesystem <dir>` (with or without `--format parquet`) or `--s3 <url>`.
- **`deletes/seed` checks.** The 250 orders load as in `incremental/seed`. `deleted-counts` are 0, `orders-ids` is 1 to 250 and the stored schema has no `deleted` column.
- **`deletes/retire` checks.** `serve --retire 5` serves orders 1 to 5 again as `{ status: "deleted", deleted: true }` with `updated_at` in July. The run asks once (`since` the seed's cursor, 7 rows: the two boundary orders and the five marked ones). `outcomes` has `orders:loaded:0`, `deleted-counts` has `orders: 5`, `orders-ids` is 6 to 250 and `orders-rows-per-load` is 245 rows of the seed's load id. The stored cursor is `2026-07-01T00:05:00.000Z` with boundary `[5]`, though no stored row has that time, and `orders-deleted-column` is true.
- **`deletes/revive` checks.** `serve --retire 5 --revive 2` serves orders 1 and 2 live again (`status: "reopened"`, `deleted: false`, `updated_at` in August). The run asks `since` the retire cursor and gets 3 rows: the boundary order 5, which the filter drops, and the two live ones. `outcomes` has `orders:loaded:2`, `deleted-counts` is 0, `orders-ids` is 1, 2 and 6 to 250, and `orders-rows-per-load` is 245 seed rows and 2 rows of this run.
- **`deletes/repeat` checks.** Against the same server the run asks `since` the August cursor and gets the boundary order 2. `outcomes` has `orders:loaded:0`, `deleted-counts` is 0, and ids, load ids and cursor equal the revive step's.
- **By hand.** `serve --retire 5 --revive 2`, then `run --deletes`. `--retire K` marks orders 1 to K deleted, and `--revive J` brings orders 1 to J back.

## Gotchas

- The `orders` rows with ids 1 to 5 carry a different `updated_at` and `status` after `--retire`, so a run without `--deletes` stores them as live rows. `--deletes` is what turns the marker into a delete.
- `check.cursor` compares the stored cursor with the newest stored row, which is wrong here: the cursor sits on a deleted record. The steps use `orders-state-cursor` only.
- `snapshot.orderIds` lists every stored order id, in every destination's snapshot, so a wrong row removed shows up where a row count would not.
- ClickHouse keeps a deleted key as a tombstone row (`_datatap_deleted = 1`) next to the row it replaces until a background merge, and a reader sees the table without them only through `FINAL`. The ClickHouse snapshot reads every `merge` table with `FINAL`, so `orders-ids`, `orders-rows` and `orders-rows-per-load` assert what a user reading with `FINAL` sees. The dump's `physicalRows` counts the table without `FINAL`, so it depends on when ClickHouse merges parts: after `retire` it is 255 (250 rows and 5 tombstones) before a merge and 250 after one, against 245 visible rows either way. Do not assert it.
- A destination without a `delete` makes a resource with `deleted` fail before it loads. No first-party destination lacks one, so no journey drives it; `packages/core/src/datatap.deleted.test.ts` covers it. On ClickHouse a delete also fails on a table that datatap created before it could hold deleted rows, with a hint to run once with `fullRefresh: true`.
- The mutation `deletes-never-applied` makes the engine skip the destination's `delete`. `deletes/retire.orders-ids` fails on every destination, and so do `retire.orders-rows`, `retire.orders-rows-per-load`, and the later steps' ids.
