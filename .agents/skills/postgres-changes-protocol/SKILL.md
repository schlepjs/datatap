---
name: postgres-changes-protocol
description: Formally verify the replication slot protocol of postgresSource().changes() in packages/postgres/src/changes.ts and packages/sql/src/changes/ with a TLA+ model checked by TLC: the copy that creates the slot only when it is missing and never moves it, the position the copy is stamped with, the later run that moves the slot to the stored cursor, the peek, the stop on a slot that is not at the stored cursor, and the cursor mark that the engine applies only from the cursor the run started at. Use whenever changing start, resume, read, copyPosition, flushedLsn or advance in packages/postgres/src/changes.ts, snapshot or streaming in packages/sql/src/changes/resource.ts, cursorMark in packages/core/src/engine/incremental.ts or its use in admitBatch in packages/core/src/engine/extract.ts, or any call to pg_create_logical_replication_slot, pg_drop_replication_slot, pg_replication_slot_advance or pg_logical_slot_peek_binary_changes, or when investigating a copy that misses a change without an error, a slot that never moves, a run that fails because its slot is ahead, or a slot that vanished.
---

# Postgres changes protocol verification

`changes()` keeps two things that no transaction ties together: the rows and cursor in the destination, and a replication slot on the source server. A run moves the slot with separate calls, and a second run, a failed run, another destination or another app can make those calls in between. Component tests cover single traces on a real Postgres. This check explores every interleaving of two runs of one app, a run into another destination through the same slot, a slot that the user drops and a first run of another database, while the source keeps changing.

The protocol rests on one rule: a run moves a slot only to a cursor that its destination has committed. The slot of a destination that owns it alone is then never ahead of that destination's cursor, so a slot that is ahead means someone else moved it or created it again, and the run stops.

## Tool choice

A TLA+ specification, `verify/formal/postgres-changes/PostgresChanges.tla`, checked with TLC through `verify/formal/tlc.mjs`, the same runner as the other protocol models. `model.json` next to the spec lists the invariants, the four configurations and the broken variants. The spec extends only `Naturals`, because `/statechart` cannot read a spec that extends `Sequences` or `FiniteSets`.

## Properties and harms

1. **NoSilentGap**
   - _Property:_ Each copy that follows the table holds every row's last change, or that change is past the stored cursor, so a later run reads it, or the next run fails: the slot is missing, belongs to another database, or is ahead of the stored cursor.
   - _Harm if broken:_ The copy keeps an old value or a deleted row for good, and no run reports it.
2. **QuietCursorMoves**
   - _Property:_ A run that peeked nothing for the table commits a cursor at or past the end of the log that it read before the peek. The next run moves the slot there.
   - _Harm if broken:_ The slot of a table that rarely changes never moves, Postgres keeps every log file after it, and the server's disk fills.
3. **AloneNeverRefused**
   - _Property:_ With one run at a time and a slot that nobody dropped, no run stops because the slot is ahead.
   - _Harm if broken:_ The check that protects a shared slot fails runs that share nothing, and every run needs a full refresh.
4. **NoForeignDrop**
   - _Property:_ No run removes a slot that belongs to another database.
   - _Harm if broken:_ An app on another database of the same server, or another tool, loses its slot and its changes.

## Run the check

From the repository root:

```sh
node verify/formal/tlc.mjs postgres-changes
node verify/formal/tlc.mjs postgres-changes --verify-variants
```

The first prints `PASS [baseline] configs=4` and exits `0`. The second also runs six broken variants, and each must fail on the invariant it names (about 25 s in all on 11 cores). `vp run verify:formal` runs the second form for every protocol check. `--variant <name>` runs one variant and prints its shortest path.

| Variant                    | Injected break                                                                         | Caught as           |
| -------------------------- | -------------------------------------------------------------------------------------- | ------------------- |
| `shared-slot-unchecked`    | A run never compares the slot with the stored cursor, with a second destination        | `NoSilentGap`       |
| `recreated-slot-unchecked` | The same, with one destination and a slot that the user drops                          | `NoSilentGap`       |
| `no-cursor-compare`        | The commit moves the cursor whatever cursor it finds                                   | `NoSilentGap`       |
| `no-cursor-mark`           | A run that peeked nothing commits no cursor                                            | `QuietCursorMoves`  |
| `quiet-slot-advance`       | A run that peeked nothing moves the slot to the end of the log and commits no cursor   | `AloneNeverRefused` |
| `drop-foreign-slot`        | A first run drops a slot of the same name in another database                          | `NoForeignDrop`     |

The two unchecked variants are the protocol this package had before the check. `quiet-slot-advance` is how it kept a quiet slot moving, which is why the check could not be added on top of it: a slot that a quiet run moved looked the same as a slot that another destination moved. `no-cursor-compare` needs a full refresh that overlaps two later runs: the refresh commits an older stamp over a newer cursor, and a run that started from the newer cursor then commits past changes that the refreshed copy does not hold.

Read a result with the pstack `/statechart` skill. `eval "$(node verify/formal/tlc.mjs --env)"` points it at the TLC and Java this repo already has. `chart-unchecked.cfg` is small enough to draw (one run at a time, one row, one change, the `recreated-slot-unchecked` variant), and `slot.view.mjs` labels it.

## Code-to-model mapping

Line numbers are for `packages/postgres/src/changes.ts` unless a file is named. `changes/resource.ts` is `packages/sql/src/changes/resource.ts`.

| Action in `PostgresChanges.tla` | Code                                    | What it models                                                                                                                                                                                                                              |
| ------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Write`                         | none                                    | A committed change in the source: of any set of the followed rows, or of none, which is a change of a table that the peek does not return.                                                                                                    |
| `DropSlot`                      | none                                    | The user drops the slot by hand, once, in the configuration with one run.                                                                                                                                                                     |
| `Start`                         | `load` in `changes/resource.ts` (`:133-138`)                     | The run reads the stored cursor. `lastValue === undefined` chooses the copy. A full refresh is a copy with a stored cursor.                                                                                                                   |
| `Crash`                         | none                                    | A run stops anywhere before its commit.                                                                                                                                                                                                       |
| `EnsureSlot`                    | `copyPosition` (`:96-116`)             | No slot: create it, and its position is the stamp. A slot of this database: leave it, and take the stamp from a temporary slot. A slot of another database: fail.                                                                             |
| `ReadTable`, `CommitCopy`       | `start` and `resume` (`:124-155`), `snapshot` in `changes/resource.ts` (`:83-111`)| The table is read after the stamp was taken. The load yields a mark at the stamp before the rows, so the engine commits the stamp as the cursor even when the table is empty, over whatever the table and the cursor held.                                                                                       |
| `AdvanceToCursor`               | `read` (`:169`), `advance` (`:118-122`) | `advance` moves a slot of this database to the stored cursor when the slot is behind it, and leaves a slot that is ahead. A missing slot or a slot of another database fails the peek.                                                         |
| `ReadEnd`                       | `read` (`:171-175`)                     | The end of the flushed log, read in a statement of its own before the peek.                                                                                                                                                                   |
| `Peek`                          | `read` (`:176-183`)                     | The rows' changes after the slot, then `flushedLsn` again: a slot that is not at the stored cursor stops the run.                                                                                                                             |
| `CommitChanges`                 | `streaming` in `changes/resource.ts` (`:113-125`), `extract.ts:111-128`, engine  | The load yields `cursorMark(lastValue, end)` before the records. `admitBatch` ends the transaction as taken over when the cursor stored at the claim is not `lastValue`. Otherwise the records are applied and the cursor is the higher of the last change and the mark. |

## What the model leaves out

- Two rows stand for the table, and a row's value is the position of its last change. Deletes, key changes and decoding are in `fold.property.test.ts`.
- A copy reads the table in one step. A copy resumed from a checkpoint takes its stamp from the position it stored and fails when the slot is ahead of that stamp, which `changes.test.ts` covers (`fails a snapshot that resumes after its slot moved`).
- `maxChanges`. A peek cut by the limit marks the last commit it saw, not the end of the log, which `changes.test.ts` covers.
- A publication that holds other tables. Their transactions reach the peek and carry no row, which is the same case as `Write({})` with a commit position.
- TRUNCATE, a missing publication, an invalidated slot and a source column named `_lsn`. They fail the run with an error.
- The time between reading the slot's position and moving it. `advance` asks Postgres for the greater of its target and the slot's position, which the model writes as `Max`.
- A second look that fails although the peek was whole: a slot moved after the peek and before the read of its position stops a run that lost nothing. The model reads the slot and peeks in one step, which allows more commits than the code does.
- A run that stops although nothing is shared: with three overlapping runs of one destination, the third can move the slot to a cursor that the first has not started from. The run fails with a hint to run again, and the next run starts from the new cursor.
- How long the temporary slot lives. The statement that creates it drops it.
- The engine's fence between overlapping copies of one destination (`sameProgress`), and the copy's mark, which stops a copy that is not a full refresh when the destination already holds a cursor. The engine also refuses the mark of a copy that is neither a full refresh nor resumed when the destination's state already has a schema, so a copy never adds to the rows of another load. The model lets every copy commit and replace the rows, which is more than the engine allows.

## Workflow when changing covered code

1. See whether your change touches covered code, committed or not:
   ```sh
   git diff "$(git log -1 --format=%H -- verify/formal/postgres-changes .agents/skills/postgres-changes-protocol/SKILL.md)" -- packages/postgres/src/changes.ts packages/sql/src/changes packages/core/src/engine/incremental.ts packages/core/src/engine/extract.ts
   ```
2. If you changed when a slot is created, dropped or moved, which position a row is stamped with, when a run stops on the slot's position, or when a cursor mark is applied, change the actions in `PostgresChanges.tla` to match. Keep one action for one statement sent to Postgres. A broken variant is a branch on `Is("<name>")` in the spec plus an entry in `model.json`.
3. Run both commands above. Both must exit `0`.
4. Tell a bug from a modelling error. Walk the shortest path against the lines in the mapping.
   - If every step can happen, it is a bug. Reproduce it in `packages/postgres/src/changes.test.ts`, then fix the code. Never weaken an invariant.
   - If a step cannot happen, tighten that action's guard and name the line that forbids it.
5. Any commit that changes the model or this file moves the sync commit below forward, so commit such a change only after you confirmed that the model describes both files at that commit.

## Coverage record

- **Sync commit:** the last commit that changed `verify/formal/postgres-changes/` or this file, `git log -1 --format=%H -- verify/formal/postgres-changes .agents/skills/postgres-changes-protocol/SKILL.md`.
- **Covered:** `packages/postgres/src/changes.ts`: `copyPosition`, `flushedLsn`, `advance`, `start`, `resume`, `read`. `packages/sql/src/changes/resource.ts`: `resume`, `snapshot`, `streaming`. `packages/core/src/engine/incremental.ts`: `cursorMark`, `reach`. `packages/core/src/engine/extract.ts`: the mark branch of `admitBatch`.
- **Replayed against the code at the sync commit, on a real Postgres**, in `changes.test.ts`. Each failed on the protocol before the check, with a run that reported success:
  - `fails a destination whose slot another destination moved, and writes nothing` is the path of `shared-slot-unchecked`.
  - `fails a run on a slot that a failed full refresh created again, until a full refresh finishes` is the path of `recreated-slot-unchecked`.
  - `moves the slot of a quiet table past the changes of a table outside the publication on the next run` is the path of `no-cursor-mark`, and `moves the slot of a table that was empty when it was copied` is the same path after a copy with no row.
  - `fails a slot of another database and leaves it in place` is the path of `drop-foreign-slot`.
- **Replayed in the engine**, in `packages/core/src/engine/load.cursor-mark.test.ts`: `writes nothing when the stored cursor is not the one the mark started from` is the commit step of `no-cursor-compare`. Its full path needs three overlapping runs on one destination and is not replayed on a real Postgres.
