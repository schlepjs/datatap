---
name: engine-load-protocol
description: Formally verify the engine's loop of transactions for one resource (claim and ownership check, the reconciler's plan against the real table, checkpoint, resume, complete, taken-over, deadline, cancel, and the cursor with its boundary keys and high-water mark) in packages/core/src/engine/load.ts, packages/core/src/engine/client.ts and packages/core/src/engine/incremental.ts with a TLA+ model checked by TLC. Use whenever changing loadResource, loadTransaction, claimTable, applyChanges, sameProgress, checkpoint, carryAfter or loadInTransactions in packages/core/src/engine/load.ts, reconcile, changedUnderneath or applicable in packages/core/src/engine/reconcile.ts, makeCursorTracker or startingBoundary in packages/core/src/engine/incremental.ts, or the transaction, commit and rollback path in packages/core/src/engine/client.ts, or when investigating duplicate rows, missing rows, a dropped table, a deleted state row, a stale progress in a state row, two overlapping runs of one table, or a run outcome that disagrees with the destination.
---

# Engine load protocol verification

`loadResource` loads one resource as a loop of destination transactions over one pulled stream. Each transaction claims the table, checks that the stored `progress` is the one this run expects, writes rows, and commits them together with the state row. Runs of one table can overlap, fail, be cancelled or run out of time between any two of those steps. Property tests sample such schedules. This check explores every interleaving of up to three runs.

## Tool choice

A TLA+ specification, `verify/formal/engine-load/EngineLoad.tla`, checked with TLC. The question is whether steps can happen in a bad order, which is what a model checker over a small model of the design answers, and TLA+ with TLC is the usual tool for that. `verify/formal/tlc.mjs` runs it: it uses `java` from the `PATH` when there is one, and otherwise downloads a Temurin JRE, and it downloads a pinned, checksummed `tla2tools.jar`, both into `node_modules/.cache/tlc`. Nothing has to be installed by hand. `model.json` next to the spec lists the invariants, the configurations and the broken variants.

## Properties and harms

The source stream is a list of segments, each one record with a cursor value, with a position after each segment but the last. A record can be a deletion of a key. Without deletions (`Shape = "plain"`) every segment has its own key, the table is an append table, and the model stores how many times each key's record is in it. With deletions (`Shape = "delete"` or `"recreate"`) the table is a `merge` table: the model stores whether each key has a row, and a transaction leaves the last record it wrote for a key (a row, or no row for a deletion). The table sits next to the state row: the `cursor` (its value and the keys of the records that have that value) and the `progress` (load ID, position and high-water mark). The state row also records whether it holds a `schema`, and the table is `absent` or `present`. Two actions of the environment change them between any two steps while no run holds the lock: someone drops the table (the rows go with it, the state row stays), and someone deletes the state row (the cursor, the progress and the schema go, the rows stay). Each is bounded by `TableDrops` and `StateDrops`.

1. **NoRowMissing**
   - _Property:_ Every record that the state row covers is in the table: a record below the cursor value, a record with the cursor value and a key in the cursor's boundary, or a record at or before `progress.position`. With deletions, a covered live record counts only when no later covered record has its key.
   - _Harm if broken:_ A resumed or later run skips records, and the table silently misses data.
2. **NoRowLoadedTwice**
   - _Property:_ Without `restart`, no segment is in the table more than once.
   - _Harm if broken:_ Two runs load the same stretch of the stream, and an `append` table holds duplicate rows.
3. **TakeoverOnlyByOthers**
   - _Property:_ A run ends as taken over only when another run committed to the table since this run last read its state.
   - _Harm if broken:_ A run that is alone on its table stops as `partial` at its own checkpoint and never finishes.
4. **OutcomeMatchesStore**
   - _Property:_ The rows a run reports are the rows its committed transactions wrote. A commit that lands while the destination reports a failure is the one exception: the run cannot know, so it reports the transaction as failed, and the other four rules must still hold.
   - _Harm if broken:_ `RunError.resources` or `LoadResult` tells the caller that a transaction rolled back when its rows are in the destination.
5. **LockReleased**
   - _Property:_ Only a run inside an open transaction holds the table lock.
   - _Harm if broken:_ A finished or failed run blocks every later run of the table.
6. **DeletionApplied**
   - _Property:_ Every deletion that the state row covers is applied: the key has no row, unless a later covered record created it again. Not checked with `restart`, which loads committed rows again by design.
   - _Harm if broken:_ The cursor moves past a deletion record that never reached the table, and no later run deletes the row, so the destination keeps a row the source removed.

7. **NoWriteOverUnownedRows**
   - _Property:_ A run that holds the table lock never finds a table that has rows and a state row with no schema. The claim refuses such a table, because datatap did not create it.
   - _Harm if broken:_ A run writes into a table it does not own, and an `append` or `replace` load mixes its rows with someone else's, or wipes them.
8. **NoCursorRowsInRecreatedTable**
   - _Property:_ A run that holds the lock and started from the stored state (a resume point or a cursor, at the hint or in an earlier transaction) never writes into a table the claim has to create, adopt or recreate, when the state row vouched for a schema. The claim fails with a retryable error instead, and the next run starts from the table as it is.
   - _Harm if broken:_ The rows a run pulled from the cursor go into a table that was dropped and created again, so the table holds only the rows after the cursor and misses every row before it.

`NoRowMissing` holds for a table that exists. A dropped table has no rows to miss, and the next run recreates it from the start of the stream. TLC also checks that no state is stuck (deadlock).

## Run the check

From the repository root:

```sh
node verify/formal/tlc.mjs engine-load
node verify/formal/tlc.mjs engine-load --verify-variants
```

The first prints `PASS [baseline] configs=18 states=4396380` and exits `0`, in about 30 s. The second also runs fifteen broken variants, and each must fail on the invariant it names (about 30 s). Add `--deep` to also check four overlapping runs over two segments (`configs=19 states=9268950`, about 45 s). Times are for a machine with 11 cores: the baseline uses all of them. `vp run verify:formal` runs the second form for every protocol check. `--variant <name>` runs one variant, and `--list-variants` lists them. A failure prints the invariant, the shortest path as a list of the spec's actions, and the last state.

Read every result with the pstack `/statechart` skill. It shows each violated invariant as its shortest path in plain words, and when the check passes it draws how the system moves between states. `node verify/formal/tlc.mjs --env` prints the environment settings that point `/statechart` at the TLC and Java this repo already has. `chart-2.cfg` is a configuration small enough to draw (two runs, two segments, the second run never fails), and `run.view.mjs`, `table.view.mjs` and `overlap.view.mjs` label it for a reader: one run's lifecycle, the table's state, and both runs side by side.

| Variant                         | Injected break                                                        | Caught as              |
| ------------------------------- | --------------------------------------------------------------------- | ---------------------- |
| `skip-ownership-check`          | `claimTable` does not compare the stored `progress`                   | `NoRowLoadedTwice`     |
| `compare-load-id-only`          | `sameProgress` ignores `position`                                     | `NoRowLoadedTwice`     |
| `continue-after-takeover`       | `loadInTransactions` opens another transaction after `TableTakenOver` | `NoRowLoadedTwice`     |
| `state-in-separate-transaction` | Rows commit first, `writeState` commits in a second transaction       | `NoRowLoadedTwice`     |
| `drop-rest-of-chunk`            | `checkpoint` does not `items.unread` the items after the position     | `NoRowMissing`         |
| `stale-carry-progress`          | `carryAfter` keeps the hint's `progress` after this run's checkpoint  | `TakeoverOnlyByOthers` |
| `race-commit-with-cancel`       | `transaction` races the commit against the signal                     | `OutcomeMatchesStore`  |
| `ignore-boundary-keys`          | The cursor tracker does not skip a record with the cursor value and a key in the boundary | `NoRowLoadedTwice` |
| `cursor-is-last-value`          | The cursor tracker stores the last record's value instead of the highest | `NoRowLoadedTwice`     |
| `resume-forgets-high`           | A resumed run starts its high-water mark at the stored cursor, not at `progress.high` | `NoRowLoadedTwice` |
| `drop-deletes`                  | `flush` never calls `delete`, so a deletion record advances the cursor and its row stays | `DeletionApplied` |
| `deletes-after-upserts`         | `flush` does not keep the last operation per key: it upserts every live row, then deletes every deleted key | `NoRowMissing` |
| `skip-foreign-check`            | `claimTable` writes into a table that has rows when the state has no schema | `NoWriteOverUnownedRows` |
| `skip-agreement-check`          | `claimTable` does not stop a run that started from the state when the table is created or adopted | `NoCursorRowsInRecreatedTable` |
| `trust-the-state`               | Neither the hint nor the claim observes the table, as before the reconciler | `NoRowMissing` |

## Code-to-model mapping

| Action in `EngineLoad.tla`       | Code                                    | What it models                                                                                                                                                    |
| -------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ReadState`                      | `load.ts:111-146`                       | The unlocked read and the hint's `observe`. A `normal` run resumes at `hint.progress.position`. Every other run pulls the stream from its start. All expect the stored `progress`. When the state row has a schema and the table is absent, the plan is `recreate`: the hint becomes empty, so the run resumes from nothing and starts with no cursor (`seed`, `lastv`, `dep`, `vouch`). |
| `ClaimTable`                     | `load.ts:168-232`, `reconcile.ts`, `client.ts`, `incremental.ts`  | `transaction.claim` takes the table lock and reads the state row again, then `observe` (and `hasRows` when the state has no schema) and `reconcile`, in one step. The plan is `create`, `adopt`, `recreate` or `sync`. The first claim builds the cursor tracker: it filters with the cursor stored then (`start`), none for `recreate`, and its high-water mark starts at `progress.high` for a resumed run, or at that cursor. |
| `ClaimStops`                     | `load.ts:188-201`                       | The plan is `fail` (the table has rows and the state has no schema), or `changedUnderneath`: the run started from the state (`dep`, or an earlier transaction, `cont`), the state vouched for a schema, and the plan is not `sync`. The transaction rolls back and the run fails, with nothing written. |
| `TakenOver`                      | `load.ts:171-173`, `stored.ts`, `:446-450` | `sameProgress` is false, the transaction rolls back, and the resource ends `partial` with the rows it already committed.                                          |
| `DropTable`, `DropState`         | none (the environment)                  | Someone drops the table, or deletes the state row, while no run holds the lock. A drop while a run holds the lock is a destination transaction conflict, which the lock excludes. |
| `WriteBatch`                     | `load.ts:264-331`, `incremental.ts:296-344` | `admit` skips a record below the starting cursor value, or with that value and a key in its boundary. The source also starts after the cursor value the hint passed to it (`lastv`). When that value is a day that no calendar has, the source gets the last real day before it (`lastRealDay`), which only makes it send more records for `admit` to skip. A kept record raises the high-water mark, or joins its keys. `flush` (through `applyChanges`, which observes the table again and fails with `tableChanged` when it vanished) writes the kept record into the open transaction: a live record is an upsert, a deleted one removes its key, and the last operation per key wins. A batch sends its deletes first, which changes nothing here, because a key is never both. A deletion advances the cursor like any record. |
| `Checkpoint`                     | `load.ts:346-365`, `:404-408`           | At a position, the engine may checkpoint (after `batchSize` records, or past the deadline). The model takes both branches at every position. The state keeps the old cursor and stores the high-water mark in `progress.high`. |
| `StreamEnds`                     | `load.ts:370-383`, `incremental.ts:358-361` | The completing state write: the high-water mark becomes the cursor, and there is no `progress`.                                                                 |
| `Commit`                         | `client.ts:158-172`                     | The rows and the state row become visible in one step, and the lock is released. The commit is not raced against the signal.                                      |
| `CommitLandsButReportsFailure`   | `client.ts:158-184`                     | The destination commits the rows and the state row, and reports a failure. The engine counts the transaction as failed. The stored state is what the next run reads. |
| `Fails`                          | `client.ts:173-184`, `load.ts:465-467`  | A failed call, a fired signal, a failed commit or a killed process: the open transaction is discarded, the lock is released, and earlier checkpoints stay.        |
| `NextTransaction`                | `load.ts:61-67`, `:452-453`                 | `carryAfter` makes the checkpoint this run wrote the `progress` it expects at the next claim, and sets `continuing`.                                              |
| `OutOfTime`                      | `load.ts:469-471`                       | After a checkpoint commit, the run stops when `pastDeadline`.                                                                                                     |

## Bounds and assumptions

- Two or three runs of one table, a stream of 3 segments with a position after the first and the second, eighteen configurations. Four have distinct cursor values in stream order: two `normal` runs, three `normal` runs, a `fullRefresh` run between two `normal` runs, and a `restart` run between two `normal` runs. Three more have three runs over other cursor values: the last two records share a value, the stream is not sorted by the cursor (values 2, 1, 2), and that same stream with a `restart` run. `NoRowLoadedTwice` is not checked with `restart`, which loads committed rows again by design. Five more run three `normal` runs over a `merge` table with deletions: a key deleted by a later record, a key deleted and created again, the same with a `fullRefresh` run between two `normal` runs, a deletion over records that share a cursor value, and a deletion over a source that is not sorted by the cursor. Six more drop the table or delete the state row once between any two steps: two `normal` runs with a table drop, with a state deletion and with both, three runs with a `fullRefresh` run and a table drop, a shared cursor value with a table drop, and a deleted key created again with a table drop. `--deep` adds four `normal` runs over two segments.
- The destination's transaction is atomic and isolated, and `claim` holds the table lock until `commit` or `rollback`. The `sql-transaction-protocol` and `filesystem-commit-protocol` skills check that for the first-party destinations.
- A table drop or a state deletion happens only while no run holds the lock. The model reads a state row with no schema and a table with no rows as a table that does not exist yet (`create` or `adopt`), and a `present` table as one with the columns the state recorded: which columns are missing or have another type (`ColumnDrift`) is a function from two schemas to a plan, covered by `reconcile.property.test.ts`, and `memory()` and each destination's `observe` are covered by the destination contract. A destination that cannot observe answers `in-state`, and the model's `trust-the-state` variant is exactly that behavior.
- Each run has its own load ID, a position names the same point of the stream in every run, and the source is static: no record appears, changes or disappears between runs. A record that arrives later with the stored cursor value is outside the model.
- Not covered: the cursor mark (`cursorMark` in `incremental.ts`, read by `admitBatch` in `extract.ts`), which only the `changes()` resources of `@datatap/sql` yield: it ends the transaction as taken over when the cursor stored at the claim, or its absence, is not what the run started from, fails the run when it starts a copy (no cursor before it) over a table whose stored state has a schema, unless the run resumes that copy or empties the table, and otherwise raises the high-water mark without a record. `verify/formal/postgres-changes` models it as `CommitChanges`, and `load.cursor-mark.test.ts`, `load.copy.property.test.ts` and `incremental.test.ts` check the code. Also not covered: how two cursor values compare (`compare` in `incremental.ts`, covered by the `incremental.order` property tests), a source that skips records before `admit` sees them (`filesystemSource` skips a file whose largest possible `_datatap_file_row` compares below `lastValue` through `compareCursorValues`, the same `compare`, so it drops only records `admit` would drop; checked by `source.property.test.ts` and `lineage.property.test.ts`), `cursor.start`, `write: "merge"` key handling beyond a key's last record winning: the model's keys are atoms, so which values name one key is outside it (`lastOperationPerKey` and `primaryKeyOf`, which compares a `timestamp` key by its UTC instant as every destination does, are checked by `load.deletes.property.test.ts` and the shared destination contract), the destination's own `delete` (each destination's protocol check), more than one resource per run, and five or more runs. Schema evolution (`evolveTable`) is a function from a table and a batch to a list of changes, with no steps to interleave, so property tests fit it and a model does not.

## Workflow when changing covered code

1. See whether your change touches covered code, committed or not:
   ```sh
   git diff "$(git log -1 --format=%H -- verify/formal/engine-load .agents/skills/engine-load-protocol/SKILL.md)" -- \
     packages/core/src/engine/load.ts \
     packages/core/src/engine/reconcile.ts \
     packages/core/src/engine/stored.ts \
     packages/core/src/engine/client.ts \
     packages/core/src/engine/incremental.ts
   ```
2. If you changed what a step in the mapping does, when the state row is written, what `sameProgress` compares, or what happens after each way a transaction ends, change the actions in `verify/formal/engine-load/EngineLoad.tla` to match. Keep one action for one indivisible step of the code. A broken variant is a branch on `Is("<name>")` in the spec plus an entry in `model.json`. If the change removes the code a variant breaks, replace the variant with one that breaks the new code.
3. Run both commands above. Both must exit `0`.
4. Tell a bug from a modeling error. Read the result with `/statechart`, then walk the shortest path against the real lines in the mapping.
   - If every step can happen, it is a bug in the code. Reproduce it as a test in `packages/core/src/engine/load.ownership.property.test.ts`, `load.resume.property.test.ts` or `load.state.property.test.ts` (or `load.deletes.property.test.ts` for a deletion, `datatap.drift.property.test.ts` for a dropped table or a deleted state row), then fix the code. Never weaken an invariant to make it pass.
   - If a step cannot happen, the model is too loose. Tighten that step's guard and name the line that forbids it.
5. Any commit that changes the model or this file moves the sync commit below forward, so commit such a change only after you confirmed that the model describes the covered files at that commit and both commands exit `0`. Use `/maintain-formal-verification-skill` after changes that skipped this check.

## Coverage record

- **Sync commit:** the last commit that changed `verify/formal/engine-load/` or this file, `git log -1 --format=%H -- verify/formal/engine-load .agents/skills/engine-load-protocol/SKILL.md`. It names no SHA, so it survives a squash merge: the merged commit becomes the sync commit.
- **Covered files and functions:**
  - `packages/core/src/engine/load.ts`: the hint with its `observe` and `recreate` (`:110-145`), `loadTransaction` (`:147-411`) with `claimTable`, `applyChanges`, `flush`, `writeState` and `checkpoint`, `loadInTransactions` (`:422-473`), `carryAfter` (`:61-67`).
  - `packages/core/src/engine/reconcile.ts`: `reconcile`, `changedUnderneath` and `applicable`, as far as which plan each pair of stored schema and observed table gets. `reconcile.property.test.ts` checks the decision table itself.
  - `packages/core/src/engine/stored.ts`: `sameProgress`.
  - `packages/core/src/engine/client.ts`: `transaction`, `observe` and `hasRows`.
  - `packages/core/src/engine/incremental.ts`: `startingBoundary` and `makeCursorTracker` (`:195-311`), as far as which records `admit` skips and how the high-water mark moves.
- **Replayed against the code at the sync commit:** replacing the `sameProgress` check in `claimTable` with `false` fails `load.ownership.property.test.ts`, as `skip-ownership-check` predicts. Removing `boundaryOf(cursor, resumed?.high) ??` from `makeCursorTracker` fails `datatap.checkpoint.property.test.ts` and `load.deadline.property.test.ts`, as `resume-forgets-high` predicts. Skipping the `remove` call in `flush` fails `load.deletes.property.test.ts` and the `memory()` contract run in `testing/src/memory.property.test.ts`, as `drop-deletes` predicts.
