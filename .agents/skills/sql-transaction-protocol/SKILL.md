---
name: sql-transaction-protocol
description: Formally verify the SQL destination transaction lifecycle (idle, open, closed; driver setup, lock wait, interruption, failed open, failed commit, rollback) across packages/sql/src/connection.ts, fromEffect in packages/core/src/internal.ts, the engine's transaction in packages/core/src/engine/client.ts and the open, commit and rollback of the SQLite, Postgres and DuckDB drivers, with a TLA+ model checked by TLC. Use whenever changing packages/sql/src/connection.ts, packages/sqlite/src/driver.ts or busy.ts, packages/postgres/src/driver.ts or connection.ts, packages/duckdb/src/driver.ts or locks.ts, untilAborted or fromEffect in packages/core/src/internal.ts, or untilSettled and transaction in packages/core/src/engine/client.ts, or when investigating a transaction or lock left open after a failed or cancelled run, a cancel that hangs behind another run's lock, a commit reported as failed that landed, or a run that read a stale cursor after waiting for a lock.
---

# SQL transaction protocol verification

A datatap transaction on a SQL destination spans separate Promise calls (`claim`, `insert`, `writeState`, `commit`, `rollback`), each its own Effect fiber. `sqlConnection` tracks it as one phase, `idle`, `open` or `closed`. Each driver decides how `open` waits for the table: SQLite retries `BEGIN IMMEDIATE` while busy, Postgres waits for an advisory lock and destroys its connection when that wait is interrupted, and DuckDB takes an in-process lock before `BEGIN TRANSACTION`. The run's signal can fire between or during any of those calls. This check explores every interleaving of two runs of one table, for each driver.

## Tool choice

A TLA+ specification, `verify/formal/sql-transaction/SqlTransaction.tla`, checked with TLC. The question is whether calls, interrupts and lock grants can happen in a bad order, which is what a model checker over a small model of the design answers, and TLA+ with TLC is the usual tool for that. `verify/formal/tlc.mjs` runs it: it uses `java` from the `PATH` when there is one, and otherwise downloads a Temurin JRE, and it downloads a pinned, checksummed `tla2tools.jar`, both into `node_modules/.cache/tlc`. Nothing has to be installed by hand. `model.json` next to the spec lists the invariants, the configurations (one per driver) and the broken variants.

## Properties and harms

1. **NoLeakedTransaction**
   - _Property:_ When the engine has finished a transaction, by commit or by rollback, the database has no transaction open for it.
   - _Harm if broken:_ The connection keeps a write transaction. On SQLite it holds the write lock of the whole file, so every later run fails as busy, and a later `COMMIT` on a shared connection can commit the abandoned writes.
2. **NoLeakedLock**
   - _Property:_ When the engine has finished a transaction, or the driver's setup has failed, the run holds neither the table lock nor the setup lock.
   - _Harm if broken:_ Every later run of that table waits forever (DuckDB's in-process lock has no timeout).
3. **CommitReportedHonestly**
   - _Property:_ `commit` resolves if and only if the database committed. The one exception is a Postgres `COMMIT` that the server applied while the connection reported a failure: no client can tell that case from a failed commit, so the rule only requires that nothing stays open after it.
   - _Harm if broken:_ The run reports `failed` or cancelled for rows that are in the destination, so the caller's outcome list is wrong and a retry on `append` duplicates them.
4. **ClaimReadsLatestCommit**
   - _Property:_ The state row that `claim` returns is the latest committed one for as long as the run holds the table lock.
   - _Harm if broken:_ A run that waited for another run filters with the cursor from before that run and loads its records again.
5. **CancelledRunNotBlocked**
   - _Property:_ A run whose signal fired can always take its next step, whatever the other run holds.
   - _Harm if broken:_ Cancelling a run that waits for a lock hangs until the other run commits.

## Run the check

From the repository root:

```sh
node verify/formal/tlc.mjs sql-transaction
node verify/formal/tlc.mjs sql-transaction --verify-variants
```

The first prints `PASS [baseline] configs=3 states=13636` and exits `0`, in about 1 s. The second also runs nine broken variants, and each must fail on the invariant it names (about 5 s). `vp run verify:formal` runs the second form for every protocol check. `--variant <name>` runs one variant, and `--list-variants` lists them. A failure prints the invariant, the shortest path as a list of the spec's actions, and the last state. TLC also checks that no state is stuck (deadlock).

Read every result with the pstack `/statechart` skill. It shows each violated invariant as its shortest path in plain words, and when the check passes it draws how the system moves between states. `node verify/formal/tlc.mjs --env` prints the environment settings that point `/statechart` at the TLC and Java this repo already has. `chart-sqlite.cfg`, `chart-postgres.cfg` and `chart-duckdb.cfg` are configurations small enough to draw (two runs, only the first run's signal fires), and `transaction.view.mjs` labels the first run's transaction for a reader.

| Variant                              | Injected break                                                                      | Caught as                |
| ------------------------------------ | ----------------------------------------------------------------------------------- | ------------------------ |
| `sqlite-no-rollback-on-failed-open`  | `sqliteDriver` `open` does not `ROLLBACK` when `createStateTable` fails             | `NoLeakedTransaction`    |
| `commit-closes-before-driver-commit` | `finish` sets the phase to `closed` before the driver's commit succeeds             | `NoLeakedTransaction`    |
| `rollback-without-settling`          | `untilSettled` does not wait for the call in flight before the engine rolls back    | `NoLeakedTransaction`    |
| `duckdb-keep-lock-on-failed-begin`   | `duckdbDriver` `open` does not close the lock scope when `BEGIN TRANSACTION` fails  | `NoLeakedLock`           |
| `duckdb-begin-before-lock`           | `duckdbDriver` `open` runs `BEGIN TRANSACTION` before it takes the table lock       | `ClaimReadsLatestCommit` |
| `postgres-no-destroy-on-interrupt`   | `postgresDriver` `open` does not destroy the connection on an interrupted lock wait | `CancelledRunNotBlocked` |
| `interruptible-commit`               | `fromEffect` runs `commit` in an interruptible fiber                                | `CommitReportedHonestly` |
| `postgres-keep-connection-after-failed-setup` | `PostgresClient` returns the connection to the pool when the setup transaction fails | `NoLeakedTransaction`    |
| `duckdb-keep-setup-permit-on-failure` | `duckdbDriver` does not release the setup permit when creating the state table fails | `NoLeakedLock`           |

## Code-to-model mapping

Each run builds its driver once, then runs up to two engine transactions on that connection, one after the other. `pc` names the call in flight or the next call.

| Action in `SqlTransaction.tla`                                  | Code                                                                         | What it models                                                                                                                                               |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PostgresSetupBegins`, `PostgresSetupLockGranted`, `PostgresSetupCommits` | `postgres/src/driver.ts:31-35` | The setup transaction that runs when the driver is built: `BEGIN`, the `datatap-setup` advisory lock, the schema and the state table, `COMMIT`. |
| `PostgresSetupFails` | `postgres/src/connection.ts:39-54` | A setup statement fails or the run is cancelled. The layer's scope closes with a failure, and `release` destroys the connection, which ends its transaction and frees the setup lock. |
| `DuckdbSetupTakesPermit`, `DuckdbSetupEnds`, `DuckdbSetupFails`, `DuckdbSetupWaitInterrupted` | `duckdb/src/driver.ts:37-39` | `locks.setup.withPermit(createStateTable)`: the permit is released however the statement ends, and a cancelled wait takes nothing. |
| `NextTransaction` | `sql/src/connection.ts:40-41`, `:97` | `begin` gives a new transaction object, with the phase `idle`, on the same driver and connection. |
| `CommitLandsButReportsFailure` | `postgres/src/driver.ts:38`, `sql/src/connection.ts:54-65` | The server commits, and the connection reports a failure. The phase stays `open`, so the engine's rollback still runs and closes it. |
| `SignalFires`                                                   | `client.ts:157`, `:170`                                                      | `whenCancelled(signal)` wins `raceFirst`. The work fiber is interrupted, and the call in flight gets its `AbortSignal`.                                      |
| `WorkEndsBeforeClaim`, `StateReadEnds`, `WorkEnds`              | `client.ts:20-36`, `:166-183`                                                | A call fails or the signal fires. `untilSettled` waits for the call in flight, then `acquireUseRelease` releases with a rollback.                            |
| `SqliteBeginImmediate`                                          | `sqlite/src/driver.ts:33-49`, `sql/src/connection.ts:43-52`                  | One synchronous, uninterruptible stretch: `BEGIN IMMEDIATE`, `createStateTable`, then the phase is set under `uninterruptibleMask`.                          |
| `SqliteStateTableFails`                                         | `sqlite/src/driver.ts:37-46`                                                 | `onError` runs `ROLLBACK`. Nothing stays open and the phase stays `idle`.                                                                                    |
| `SqliteBusy`, `SqliteBusyTimeout`, `SqliteWaitInterrupted`      | `sqlite/src/busy.ts:10-33`                                                   | The only interruptible part of the SQLite `open`: a sleep between attempts, with nothing open.                                                               |
| `PostgresBegin`, `PostgresWaits`, `PostgresLockGranted`         | `postgres/src/driver.ts:44-57`                                               | `BEGIN`, then `pg_advisory_xact_lock`. The whole Postgres `open` is interruptible.                                                                           |
| `PostgresInterrupted`                                           | `postgres/src/driver.ts:58-70`, `postgres/src/connection.ts:39-45`, `:72-73` | `onInterrupt` destroys the pool client. The server ends that backend, which rolls back and frees what it held.                                               |
| `PostgresLockFails`                                             | `postgres/src/driver.ts:59-70`                                               | `onError` runs `ROLLBACK` on a connection that was not destroyed.                                                                                            |
| `DuckdbTakesLock`, `DuckdbWaits`, `DuckdbWaitInterrupted`       | `duckdb/src/driver.ts:41-46`, `:64`, `duckdb/src/locks.ts`                   | `takeScoped(1)` on the table's semaphore under `restore`, the only interruptible part of the DuckDB `open`.                                                  |
| `DuckdbBegin`, `DuckdbBeginFails`                               | `duckdb/src/driver.ts:65-66`                                                 | Uninterruptible. The snapshot the transaction reads is taken here. A failure closes the lock scope.                                                          |
| `ReadsStateRow`                                                 | `sql/src/connection.ts:32-38`, `:67-70`                                      | `storedState`, interruptible, with the phase already `open`.                                                                                                 |
| `WritesRowsAndState`                                            | `sql/src/connection.ts:74-83`, each driver's `write`, `duckdb/src/append.ts` | Statements on the open transaction, on the run's own connection. `delete` runs the `deleteRows` statements through the driver's `execute`, as `truncate` does, so it is one more `await` the step already has. `insert` and `upsert` call the driver's `write`: SQLite and Postgres run `writeRows` statements, DuckDB fills a temporary stage table through its Appender (one synchronous call) and runs one `INSERT ... SELECT`. Each `await` is a point where an interrupt can land, as before. |
| `Commit`                                                        | `sql/src/connection.ts:54-65`, `:84`, `internal.ts:147-148`                    | `finish` closes the phase only after the driver's commit succeeded. The fiber is uninterruptible, and the engine does not race it.                           |
| `SqliteCommitBusy`, `SqliteCommitGivesUp`                       | `sqlite/src/driver.ts:29`                                                    | SQLite marks its commit retry `interruptible`. Each `COMMIT` attempt is atomic, so a retry that times out or is interrupted committed nothing and stays open. |
| `CommitFails`                                                   | `postgres/src/driver.ts:38`, `duckdb/src/driver.ts:48-55`                    | Postgres and DuckDB end a transaction whose `COMMIT` failed. DuckDB also releases the table lock (`ensuring(end)`).                                          |
| `Rollback`                                                      | `sql/src/connection.ts:54-65`, `:85`, each driver's `rollback`               | `finish` runs the driver's rollback only when the phase is `open`.                                                                                           |

The actions `DuckdbBeginsBeforeLock`, `EngineRollsBackEarly` and `CommitAbandonedWhileItLands` exist only for the broken variants.

## Bounds and assumptions

- Two runs, each with its own connection, up to two engine transactions each, on one table, for each of SQLite, Postgres and DuckDB. Each run's signal can fire once, at any point. Postgres and DuckDB runs first run the driver's setup.
- **A synchronous step and the end of its `restore` region are one step.** An interrupt from outside reaches a fiber only while the fiber is suspended (`interruptUnsafe` in `effect/src/internal/effect.ts`). A fiber does not suspend between a synchronous `node:sqlite` call and the continuation that leaves `restore` or `Effect.interruptible`, unless the scheduler makes it yield, which needs 2048 operations without a suspension. Each call is a new fiber of a few operations. If a change puts a long loop before a synchronous `BEGIN IMMEDIATE` or `COMMIT` in the same fiber, this assumption needs a new look.
- A lock is exclusive: the SQLite write lock, a Postgres advisory lock and an Effect `Semaphore` of one permit are trusted.
- A destroyed Postgres connection's backend ends at once. On Postgres 14 and later it takes up to `client_connection_check_interval` (1 s), and on older servers it lingers until the holder commits.
- `ROLLBACK` succeeds. A SQLite or DuckDB `COMMIT` either lands or fails cleanly, because the call is in process. A Postgres `COMMIT` can also land while the connection reports a failure.
- Not covered: the SQL text (`deleteRows` included), batching, the DuckDB Appender write (`append.ts`) and the state table's content (`tables.ts`, `state.ts`). That rows written in a transaction disappear when it rolls back is a test's job: making `append.ts` commit after each batch fails the destination contract in `packages/duckdb/src/duckdb.property.test.ts` and `packages/duckdb/src/failures.test.ts`. Also not covered: `readState` outside a transaction, and three or more runs. The DuckDB lock registry's reference count (`locks.ts` `fileLocks`) is not modelled either: it is a counter that one synchronous `acquireRelease` changes, with no step another fiber can interleave, so a unit test fits it better than a model.
- Not covered: `observe` and `hasRows` (`sql/src/observe.ts`, added to `sql/src/connection.ts` by the reconcile change). On an open transaction they are catalog reads on the run's own connection, the same kind of step as `WritesRowsAndState`, and they do not change the phase. The connection's own `observe` reads the catalog before any transaction opens and holds nothing afterwards. The model has no action for either.

## Workflow when changing covered code

1. See whether your change touches covered code, committed or not:
   ```sh
   git diff "$(git log -1 --format=%H -- verify/formal/sql-transaction .agents/skills/sql-transaction-protocol/SKILL.md)" -- \
     packages/sql/src/connection.ts packages/sql/src/driver.ts \
     packages/sqlite/src/driver.ts packages/sqlite/src/busy.ts \
     packages/postgres/src/driver.ts packages/postgres/src/connection.ts \
     packages/duckdb/src/driver.ts packages/duckdb/src/locks.ts packages/duckdb/src/append.ts \
     packages/core/src/internal.ts packages/core/src/engine/client.ts
   ```
2. If you changed where a wait is interruptible, what runs on a failed or interrupted `open`, when the phase changes, or what `commit` and `rollback` do, change the actions in `verify/formal/sql-transaction/SqlTransaction.tla` to match, and add each new action to both `Step` and `Next`. One action is one stretch of code that an interrupt or another run cannot split. A broken variant is a branch on `Is("<name>")` in the spec plus an entry in `model.json`. A new SQL driver gets its own `Driver` value, its own `open` actions, a configuration in `model.json` and a chart configuration.
3. Run both commands above. Both must exit `0`.
4. Tell a bug from a modeling error. Read the result with `/statechart`, then walk the shortest path against the real lines in the mapping.
   - If every step can happen, it is a bug in the code. Reproduce it as a test next to the driver (`packages/sqlite/src/sqlite.open.test.ts`, `packages/postgres/src/cancel.test.ts`, `packages/duckdb/src/overlap.test.ts`, `packages/sql/src/connection.test.ts`), then fix the code. Never weaken an invariant to make it pass.
   - If a step cannot happen, the model is too loose. Tighten that step's guard and name the line that forbids it.
5. Any commit that changes the model or this file moves the sync commit below forward, so commit such a change only after you confirmed that the model describes the covered files at that commit and both commands exit `0`. Use `/maintain-formal-verification-skill` after changes that skipped this check.

## Coverage record

- **Sync commit:** the last commit that changed `verify/formal/sql-transaction/` or this file, `git log -1 --format=%H -- verify/formal/sql-transaction .agents/skills/sql-transaction-protocol/SKILL.md`. It names no SHA, so it survives a squash merge: the merged commit becomes the sync commit.
- **Covered files and functions:**
  - `packages/sql/src/connection.ts`: `Phase` (`:12-15`), `open` (`:43-52`), `finish` (`:54-65`), `claim`, `commit`, `rollback` (`:67-86`), `begin` (`:97`).
  - `packages/core/src/internal.ts`: `untilAborted` (`:95-111`), the `claim`, `commit` and `rollback` wrappers of `fromEffect` (`:137-150`).
  - `packages/core/src/engine/client.ts`: `untilSettled` (`:20-36`), `transaction` (`:153-184`).
  - `packages/sqlite/src/driver.ts`: `transaction` (`:28-31`), `open` (`:33-49`). `packages/sqlite/src/busy.ts`: `retryWhileBusy`.
  - `packages/postgres/src/driver.ts`: the setup transaction (`:31-35`), `transaction` (`:37-42`), `open` (`:44-71`). `packages/postgres/src/connection.ts`: `release` and the client's `acquireRelease` (`:39-55`), `destroy`, `destroyed`.
  - `packages/duckdb/src/driver.ts`: the setup permit (`:37-39`), `open` (`:41-71`). `packages/duckdb/src/append.ts`: `appendWriter`, as one `WritesRowsAndState` step.
  - `packages/sql/src/connection.ts` `insert` and `upsert` (`:77-78`) call `SqlDriver.write`; `writeWithStatements` in `packages/sql/src/driver.ts` is the SQLite and Postgres `write`.
- **Replayed against the code at the sync commit:** removing the `onError` rollback from the SQLite `open` fails `packages/sqlite/src/sqlite.open.test.ts`, as `sqlite-no-rollback-on-failed-open` predicts.
