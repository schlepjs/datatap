---
name: mysql-commit-protocol
description: Formally verify the MySQL destination commit protocol in packages/mysql/src/transaction.ts with a TLA+ model checked by TLC: the setup lock, GET_LOCK per table and the wait ended by destroying the connection on interrupt, rows and tombstones staged in a TEMPORARY table, the recorded DDL before START TRANSACTION, the one move transaction (DELETE, DELETE of the tombstoned keys, INSERT ... SELECT of the live rows, state, COMMIT), cleanup, rollback, a lost COMMIT reply, SIGKILL and the end of a dropped session. Use whenever changing packages/mysql/src/transaction.ts, statements.ts or connection.ts around claim, acquire, observeTable, shapeStage, write, delete, finish, abandon, destroy, destroyed or giveBack, or when investigating rows without state, a lost update, a cancelled run that hangs or keeps a table lock, or a wrong run outcome on MySQL.
---

# MySQL commit protocol verification

`packages/mysql` gives a table commit on MySQL, where every DDL statement commits the open transaction implicitly. So the code keeps DDL out of the one transaction that changes the real table. A run takes a session lock (`GET_LOCK`) on its table, stages every row in a per-session `TEMPORARY` table, and only records truncate, schema changes and the state. A merge stage holds one row per key with a `_datatap_deleted` flag: `upsert` stores the row with the flag off, `delete` stores the key with it on, so the last call per key wins. At commit, `finish` runs the recorded DDL on the real table (the engine records only what `observe` found missing under the table lock), and then one transaction runs `DELETE` (for a replace), the `DELETE ... JOIN` of the keys whose flag is on, `INSERT ... SELECT` of the rows whose flag is off, the state write and `COMMIT`. Component tests cover single traces on a real MySQL. This check explores every interleaving of two runs of one table, with SIGKILL at any step, a dropped connection, a lost `COMMIT` reply, a cancelled lock wait, a column that arrives after rows were staged and a deletion staged before or after an upsert of the same key.

## Tool choice

A TLA+ specification, `verify/formal/mysql-commit/MysqlCommit.tla`, checked with TLC through `verify/formal/tlc.mjs`, the same runner as the other protocol models. The question is whether statements of two sessions can happen in a bad order, which a model checker over a small model of the design answers. `model.json` next to the spec lists the invariants, the configuration and the broken variants. Nothing has to be installed by hand: the runner uses `java` from the `PATH` or downloads a JRE, and downloads a pinned, checksummed `tla2tools.jar`, both into `node_modules/.cache/tlc`. The spec extends only `Naturals`, because `/statechart` cannot read a spec that extends `Sequences` or `FiniteSets`.

## Properties and harms

1. **RowsAndStateTogether**
   - _Property:_ The rows in the real table are exactly the rows that the committed state rows account for: every change to the real table lands in the same commit as the state row of its run.
   - _Harm if broken:_ A reader sees rows of a run that failed or is still loading, a replace empties the table without its new rows, or the cursor in the state is ahead of or behind the rows.
2. **NoLostUpdate**
   - _Property:_ Every state write that commits replaces the state that its run claimed.
   - _Harm if broken:_ Two overlapping runs both commit, and the cursor progress of one is dropped silently, so its records load again or are skipped.
3. **CancelledWaiterNeverHolds**
   - _Property:_ A run that was cancelled while it waited for a table lock never owns a live session that holds a lock.
   - _Harm if broken:_ The cancelled run's connection gets the lock after the other run releases it. Its `close` restores the app's session settings and hands the connection back to the pool still holding the lock, so the next run waits for a lock nobody uses.
4. **HonestOutcome**
   - _Property:_ A run that reports success committed, and a run that reports a failure did not commit. The one exception is a connection that dropped after `COMMIT` was sent: no client can tell whether it landed, so the run reports a failure either way (the failure is classified `transient`).
   - _Harm if broken:_ The app trusts a commit that never landed, or retries one that did as if it had not.

5. **DeletionsWithState**
   - _Property:_ A key whose deletion a committed state covers is absent from the real table (unless a later committed upsert re-created it), and a key is never absent unless a committed state covers its deletion, its replace or its never having existed.
   - _Harm if broken:_ A deleted record comes back with the state that says it is gone, or a record disappears from the table while the state still says it was loaded, so a run that failed after the delete leaves the table short of rows the cursor already passed.

TLC also checks that no state is stuck (deadlock): a killed or dropped session always ends and gives back its locks.

## Run the check

From the repository root:

```sh
node verify/formal/tlc.mjs mysql-commit
node verify/formal/tlc.mjs mysql-commit --verify-variants
```

The first prints `PASS [baseline] configs=1 states=217626` and exits `0`, in about 5 s. The second also runs nine broken variants, and each must fail on the invariant it names (about 18 s in all on 11 cores, with a warm JRE). `vp run verify:formal` runs the second form for every protocol check. `--variant <name>` runs one variant and prints its shortest path, and `--list-variants` lists them.

Read every result with the pstack `/statechart` skill. It shows each violated invariant as its shortest path in plain words, and when the check passes it draws how the system moves between states. `node verify/formal/tlc.mjs --env` prints the environment settings that point `/statechart` at the TLC and Java this repo already has. `chart-append.cfg` is a configuration small enough to draw (one run appends one row to a table that exists, so no deletion), and `commit.view.mjs` labels it for a reader.

| Variant                   | Injected break                                                                                         | Caught as                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------- |
| `ddl-inside-move`         | `finish` applies the schema changes after `START TRANSACTION` and the `DELETE` of a replace            | `RowsAndStateTogether`      |
| `no-stage`                | `insert` and `upsert` write the real table at once instead of the temporary stage                      | `RowsAndStateTogether`      |
| `no-table-lock`           | `claim` reads the state without `GET_LOCK` on the table                                                | `NoLostUpdate`              |
| `release-before-commit`   | `finish` releases the table lock after the state write and before `COMMIT`                             | `NoLostUpdate`              |
| `no-destroy-on-interrupt` | `acquire` does not destroy the connection when the lock wait is interrupted                            | `CancelledWaiterNeverHolds` |
| `commit-error-ignored`    | `finish` ignores an error of `COMMIT`, as it ignores errors of the cleanup after it                    | `HonestOutcome`             |
| `move-keeps-tombstoned`   | the move copies every staged row, whatever its `_datatap_deleted` flag                                 | `DeletionsWithState`        |
| `delete-outside-move`     | `finish` runs the tombstone `DELETE` before `START TRANSACTION`, under autocommit                      | `DeletionsWithState`        |
| `delete-keeps-staged-row` | `delete` stages its tombstone but leaves the live row the key has in the stage                         | `DeletionsWithState`        |

## Code-to-model mapping

Line numbers are for `packages/mysql/src/transaction.ts` unless another file is named. `w[r].pc` names the run's next call. `sess[r]` is the server session of the run's one connection: `alive`, `gone` (the client destroyed or lost the socket, or the process died, but the server has not ended the session yet) or `ended`.

| Action in `MysqlCommit.tla`                          | Code                                                                     | What it models                                                                                                                                                                                                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Grant`                                              | `lock-statements.ts` `acquireLock`, `transaction.ts:97-98`              | The server grants a `GET_LOCK(..., -1)` to a waiting session, live or `gone`: a lock is free, or this session holds it. A `gone` session can still be granted until the server ends it.                                                                         |
| `SetupGranted`, `SetupUnlock`                        | `:109-118`                                                                | `lock(SETUP)` returns, the database and state table are created if missing, `ensuring(unlock(SETUP))` releases. `SetupUnlock` also sends `GET_LOCK` on the table (`claim`, `:271-274`). `connect` takes no signal, so the setup wait is not cancellable.          |
| `Granted`                                            | `:163-179`, `:120-124`                                                   | `GET_LOCK` returns, the phase becomes `claimed`, and `storedState` reads the state row. The engine's `applySchemaChanges` and `truncate` only record, so the run's replace flag is set here, and its create-table change when the table is missing: the engine records one only after `observe` answered `absent` under the lock.                             |
| `Claim`                                              | none (variant `no-table-lock`)                                           | The broken claim that reads the state without a lock.                                                                                                                                                                                                           |
| none (reads)                                         | `:126-130`, `:275-277`, `observation.ts`                                  | `observe` lists the real columns from `information_schema.columns` and `hasRows` runs `SELECT 1 ... LIMIT 1`, both under autocommit with no transaction open, on the connection that holds the table lock. `observe` also reads the changes the run already recorded in memory. They change no server state, session state or lock, and a failing read is a `Fail`, so the model has no action for them. |
| `Cancel`                                             | `:163-167`, `connection.ts:151-153`, `internal.ts:122`                    | The signal fires while the claim waits, before or after the server granted the lock. `onInterrupt` destroys the connection, so the session becomes `gone` and the run reports a failure. In the variant the session stays alive and the run goes to `closing`. |
| `Close`                                              | `connection.ts:82-96`, `internal.ts:136`                                  | Variant only: `close` (`giveBack`) restores the session settings datatap changed and returns the connection to the pool. It frees nothing the session holds: the lock and the stage stay with the pooled connection.                                                                                                                             |
| `RecordColumn`                                       | `:278-279`                                                               | `applySchemaChanges` records the new column that arrives with a later batch, as DDL to run only when the table lacks it at that moment, which is what the engine's `observe` under the lock tells it. Nothing runs on the server.                                                                                                                                                        |
| `StageNext`                                          | `:198-215`, `:281-288`, `statements.ts` `stageOf`, `stagedRow`, `dropStage` | `write`: the first call runs `DROP TEMPORARY TABLE IF EXISTS` and `CREATE TEMPORARY TABLE` with the columns known now (neither commits implicitly), then each `upsert` or `delete` call writes its keys into the stage under autocommit. An upsert stores the row with `_datatap_deleted` off and a delete stores the key with it on, over any row the key already has, so one stage row holds the last operation of its key.                                                     |
| `AlterStage`                                         | `:181-196`                                                               | `shapeStage` adds a column the stage lacks. `ALTER TABLE` on a temporary table commits implicitly; no transaction is open, so nothing is committed.                                                                                                             |
| `BeginCommit`                                        | `:289-296`                                                               | The engine records the state (`writeState` only records) and calls `commit`, which runs `finish` uninterruptibly (`internal.ts:131-132`).                                                                                                                         |
| `Ensure`                                             | `:218-224`, `:132-145`                                                   | One recorded change: `CREATE TABLE` or `ADD COLUMN`, built by the kit's `schemaChange`, with no look at the table first. Each DDL commits implicitly and runs before `START TRANSACTION`. It is enabled only while the table or the column is still missing; otherwise the statement fails, which is `Fail`. For a merge, `requireMergeKey` then reads `information_schema.statistics`; it writes nothing, and its failure is a `Fail`.                                         |
| `Start`, `Delete`, `Tombstones`, `Move`, `WriteState` | `:226-244`, `statements.ts` `deleteStaged`, `moveRows`                  | `START TRANSACTION`, `DELETE FROM` for a replace, `DELETE ... JOIN` of the keys whose stage row has the flag on (a merge table only; `Tombstones` removes them from the table and from any pending insert), `INSERT ... SELECT` of the rows whose flag is off, the state upsert. Their effects stay in `pending` until the transaction commits.                                                                                            |
| `SendCommit`, `CommitRuns`                           | `:246`                                                                   | `COMMIT` is sent, and the server applies the pending effects atomically. It can run after the client is `gone`, until the session ends.                                                                                                                          |
| `ReplyArrives`, `DropStage`, `Unlock`                | `:246-251`                                                               | The reply arrives, the phase is `closed`, then `DROP TEMPORARY TABLE` and `RELEASE_LOCK` as best-effort cleanup. The run reports success.                                                                                                                      |
| `Fail`                                               | `:198-215`, `:217-244`, `internal.ts:121-134`                              | A statement fails, or the signal fires during a call other than the lock wait. The phase stays `claimed`, so the engine calls `rollback`.                                                                                                                       |
| `Rollback`, `RollbackDropStage`, `RollbackUnlock`    | `:254-268`                                                               | `abandon` on a live connection: `ROLLBACK`, `DROP TEMPORARY TABLE`, `RELEASE_LOCK`, then the run reports a failure.                                                                                                                                             |
| `ConnectionDrops`                                    | `connection.ts:64-69`, `:154`, `:255-257`                                | The socket fails: `connectionError` is set, so `destroyed` is true, the current call fails and `abandon` sends nothing. In `waitCommit` this is the lost `COMMIT` reply. During the cleanup after `COMMIT` the run still reports success.                          |
| `Kill`                                               | every step                                                               | SIGKILL: no rollback, no report. A `COMMIT` already sent can still run.                                                                                                                                                                                         |
| `SessionEnds`                                        | MySQL server                                                             | The server ends a `gone` session: an open transaction rolls back, a `COMMIT` not yet read is dropped, the temporary table is dropped, every `GET_LOCK` lock is released and a waiting `GET_LOCK` ends.                                                           |

## Bounds and assumptions

- One table, two runs, two keys and one optional column. Each run runs one of seven workloads: append `{a}`, upsert `{b}`, replace with no row, replace with `{a, b}` where `b` brings a new column, delete `a`, upsert then delete `a`, delete then upsert `a`. The table starts missing or with one committed row. One TLC run covers every pair of workloads and both starting tables.
- Each run runs one engine transaction on its own connection. The engine's later transactions on the same connection (`GET_LOCK` is reentrant in one session) are not modelled.
- A run records a create-table change at claim only when the table is missing then, and an add-column only when the table lacks the column when the column arrives (`needs` in the spec). That is the engine's rule: it asks `observe` under the table lock and passes on only what is missing (`applicable` in `packages/core/src/engine/reconcile.ts`). A destination driven without the engine can record a change the table already has, and its commit then fails on the DDL.
- A statement other than `COMMIT` is one step that either runs or fails. A lost reply of another statement is `ConnectionDrops`, which ends the session and rolls back, so it is the same as a failure.
- `GET_LOCK` is exclusive per name across sessions, and a session ends when its client disconnects: the server notices a closed socket during a `GET_LOCK` wait (the MDL wait checks the connection) and after any statement. `lock-wait.property.test.ts` checks this on a real server.
- `DELETE FROM` and the multi-table `DELETE ... JOIN` are DML. `DROP TEMPORARY TABLE` and `CREATE TEMPORARY TABLE` do not commit implicitly; `ALTER TABLE`, `CREATE TABLE` and the setup DDL do.
- InnoDB row locks are not modelled. They only make an interleaving the model allows wait; they never add one.
- A delete of a key the table does not hold removes nothing, so the model has no separate case for it, and the table always exists at the move because the recorded create-table ran first.
- `observe` and `hasRows` are reads. The transaction's versions run after the claim (`claimed` refuses them before it), so the table lock is held and no other run's `finish` can fall between the claim and the read. The connection's `observe` (the engine's hint) runs with no lock and writes nothing, so it is a read that any interleaving may precede or follow. Neither adds a model action: what the engine does with the answer is a different set of changes to record (a create-table, add-columns for what is missing, a truncate), and the model lets a run record each of them at claim or with a later batch (`Granted`, `RecordColumn`), each only when the table lacks it at that moment. `engine-load` checks the choice of plan.
- Not covered: the SQL text and value encoding (`dialect.ts`, `identifiers.ts`), a table or column that something other than datatap adds or retypes between the claim's `observe` and the commit, a failure of `ROLLBACK` or `RELEASE_LOCK` on a live connection, `readState` outside a transaction, `mysqlSource`, three or more runs, and more than one table per transaction.

## Workflow when changing covered code

1. See whether your change touches covered code, committed or not:
   ```sh
   git diff "$(git log -1 --format=%H -- verify/formal/mysql-commit .agents/skills/mysql-commit-protocol/SKILL.md)" -- packages/mysql/src/transaction.ts packages/mysql/src/statements.ts packages/mysql/src/lock-statements.ts packages/mysql/src/connection.ts
   ```
2. If you changed the order of statements in `finish` or `abandon`, which statements run inside the transaction, where a wait is interruptible, what `destroy`, `destroyed` or `giveBack` do, or how the stage is shaped, change the actions in `MysqlCommit.tla` to match, and add each new action to `Next` and to `STEP` in `commit.view.mjs`. One action is one statement or one stretch of code that an interrupt or another session cannot split. A DDL step calls `ImplicitCommit`. A broken variant is a branch on `Is("<name>")` in the spec plus an entry in `model.json`.
3. Run both commands above. Both must exit `0`.
4. Tell a bug from a modeling error. Read the result with `/statechart`, then walk the shortest path against the lines in the mapping.
   - If every step can happen, it is a bug. Reproduce it as a test next to the code (`packages/mysql/src/overlap.test.ts`, `lock-wait.property.test.ts`, `cancel.test.ts`, `transaction.test.ts`), then fix the code. Never weaken an invariant to make it pass.
   - If a step cannot happen, tighten that action's guard and name the line that forbids it.
5. Any commit that changes the model or this file moves the sync commit below forward, so commit such a change only after you confirmed that the model describes the covered files at that commit and both commands exit `0`. Use `/maintain-formal-verification-skill` after changes that skipped this check.

## Coverage record

- **Sync commit:** the last commit that changed `verify/formal/mysql-commit/` or this file, `git log -1 --format=%H -- verify/formal/mysql-commit .agents/skills/mysql-commit-protocol/SKILL.md`. It names no SHA, so it survives a squash merge: the merged commit becomes the sync commit.
- **Covered files and functions:**
  - `packages/mysql/src/transaction.ts`: `mysqlConnection` (`lock`, `unlock`, the setup lock `:109-118`, `storedState`, `observeTable`, `requireMergeKey`), `transaction` (`acquire`, `shapeStage`, `write`, `finish`, `abandon`, `claim`, `observe`, `hasRows`, `applySchemaChanges`, `truncate`, `delete`, `writeState`, `commit`, `rollback`).
  - `packages/mysql/src/observation.ts`: `observation`, `firstRow`. Read only, no model action.
  - `packages/mysql/src/statements.ts`: `stageOf`, `stagedRow`, `dropStage`, `deleteStaged`, `moveRows`; `packages/mysql/src/lock-statements.ts`: `acquireLock`, `releaseLock`.
  - `packages/mysql/src/connection.ts`: `release`, `giveBack`, `destroy`, `destroyed`, the `error` listener that sets `connectionError`.
- **Replayed against the code at the sync commit, on a real MySQL:** removing `Effect.onInterrupt(() => client.destroy)` from `acquire` fails `packages/mysql/src/lock-wait.property.test.ts`, as `no-destroy-on-interrupt` predicts.
- **Replayed against the code, on a real MySQL:** removing the `WHERE new._datatap_deleted = 0` filter from `moveRows` in `statements.ts` fails the delete property of the shared contract in `mysql.property.test.ts` and three tests in `transaction.test.ts`, as `move-keeps-tombstoned` predicts.
