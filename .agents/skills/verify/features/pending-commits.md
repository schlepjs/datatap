# Pending commits (ClickHouse)

The ClickHouse destination has no transaction. A commit stages the batch in a `_datatap_stage__<table>__v<n>__<txn>` table, records the new state and the stage name in the comment of a fresh marker table `_datatap_state__<table>__v<n>`, then moves the rows into the target table. A run killed between the marker and the move leaves a pending commit. The next run's claim applies it, so every committed batch is stored once and the cursor never gets ahead of the stored rows for longer than one claim. The one exception is a table someone dropped in between: when the pending commit only appended rows and is not the table's first, the claim drops its stage without applying it, and the run loads the table again from the beginning. A commit also drops every other stage at or below its own version after it applies its own, and a claim drops every stage at or below the newest marker, so a run killed before its marker leaves no stage behind once a later run commits.

## Sub-features

- `pending-apply-recorded` a `SIGKILL` while the first `orders` move is held leaves 5 `customers` rows, no `orders` rows, one stage that holds the first 50 `orders` rows, the state's `pending` entry for `orders`, and a progress position at page 3.
- `pending-apply-finished` the rerun applies that stage, requests page 3 onward, loads 200 more, and ends with 250 stored rows, the final cursor, no `pending`, no stage and the first 50 rows under the killed run's load id.
- `pending-final-recorded` a `SIGKILL` while the last `orders` move is held leaves 200 visible rows, 50 in a stage, a `pending` entry and the final cursor already stored.
- `pending-final-finished` the rerun applies the last stage, loads no `orders` row, requests `since` the final cursor, and ends with 250 stored rows and no stage.

## How to get to it (user POV)

- The app's process dies, or the server drops the connection, between the commit's marker and its move, and the app runs again on restart.

## Driving it with verify/pipeline.ts

Preconditions:

- Docker is running and `verify/scripts/clickhouse.sh up` printed a URL. `journeys.sh` creates one database per journey.

- **Whole journeys.** Run `verify/scripts/journeys.sh --clickhouse "$(verify/scripts/clickhouse.sh url)" --journey pending-apply --journey pending-final`. Other destinations print `skipped` with a reason.
- **`pending-apply/kill`.** `journeys.sh` starts `hold-moves --table orders --skip 0` in front of ClickHouse, points `run` at the proxy URL and waits for `holding moves:` in the holder's log, then sends `SIGKILL`. Checks: `run-exit` 137, `killed-while-the-move-is-held` (the held statement is an `ALTER TABLE <orders stage> MOVE PARTITION`), 5 `customers` rows, `pending-apply` is `["pending:orders"]`, `rows-wait-in-one-stage` is 1, `orders` holds 0 rows, `state-names-rows-the-table-does-not-hold-yet` (progress at page 3), `orders-state-cursor` `null`, `state-tables` is `["customers","orders"]`, and `no-unaccounted-rows`.
- **`pending-apply/rerun`.** The rerun uses the same API port and plain ClickHouse. Checks: exit 0, `orders-first-request` `page=3 since=2026-01-01T00:00:00.000Z rows=25`, `outcomes` `customers:loaded:5` and `orders:loaded:200`, 250 rows once with the final cursor, `orders-load-ids` the killed run's and the rerun's, `orders-rows-per-load` 50 and 200, `pending-apply` is `[]`, `orders-physical-rows` 250, `no-leftover-stages` and `no-unaccounted-rows`.
- **`pending-final/kill`.** The same, with `--skip 4`: four moves land and the fifth is held. Checks: `orders` holds 200 rows, `orders-progress` `none`, `orders-state-cursor` is the final cursor.
- **`pending-final/rerun`.** The rerun's first request is `page=1 since=<final cursor>` and serves only the boundary rows, `outcomes` is `orders:loaded:0`, 250 rows are stored once under the killed run's load id.
- **By hand.** `node verify/pipeline.ts hold-moves --clickhouse <url> --table orders --skip 0` prints `listening <proxy url>`; pass that URL to `run --clickhouse <proxy url> --database <name>`. SIGTERM the holder to release it. The held statement is never forwarded, so kill the run and rerun against the real URL. `node verify/pipeline.ts dump --clickhouse <url> --database <name>` prints `strays` and `pendingRows`.

## Gotchas

- `hold-moves` matches by the target table: a statement ending in ``TO TABLE `<table>` `` (the stage's `MOVE PARTITION tuple()` into it) or starting with ``ALTER TABLE `<table>` REPLACE PARTITION``, so `--table orders` never holds a `customers` move. `--skip K` lets K matching statements through first.
- A held run must be killed, not cancelled: the proxy never answers the held statement, so a graceful close waits for it. (SIGTERM of the run in `cancel-commit` ends the run through the engine's signal, see [cancellation](./cancellation.md).)
- The harness sets `batchSize` 50, `orders` yields a position per 25-row page, so the engine commits every second page: five commits for 250 rows. The first move in `pending-apply` is the first batch; the last one in `pending-final` is the fifth. With another `--batch-size` or `--orders` the `--skip` count changes.
- The marker's `pending` entry stays in its comment until a newer marker replaces it. What ends with the move is the stage, and the snapshot reports a `pending:` stray only while the stage exists. So a snapshot taken after the rerun has none, and `no-leftover-stages` is not checked after `/kill` steps, because the killed run's stage is the evidence.
- The TLA+ model `verify/formal/clickhouse-commit/ClickhouseCommit.tla`, checked with TLC, proves the same recovery over every interleaving of a crash, an ambiguous marker write and a failed move, at most two of them in one configuration; these journeys prove it on a real server. See `.agents/skills/clickhouse-commit-protocol/SKILL.md`.
