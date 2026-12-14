---
name: postgres-changes-protocol
description: Formally verify the replication slot protocol of postgresSource().changes() in packages/postgres/src/changes.ts with a TLA+ model checked by TLC: the first run that creates the slot only when it is missing and never moves it, the position the copy is stamped with, the later run that moves the slot to the stored cursor, the peek, and the move of a quiet table's slot to the end of the log. Use whenever changing snapshot, streaming, copyPosition, flushedLsn or advance in packages/postgres/src/changes.ts, or any call to pg_create_logical_replication_slot, pg_drop_replication_slot, pg_replication_slot_advance or pg_logical_slot_peek_binary_changes, or when investigating a copy that misses a change without an error, a slot that never moves, or a slot that vanished.
---

# Postgres changes protocol verification

`changes()` keeps two things that no transaction ties together: the rows and cursor in the destination, and a replication slot on the source server. A run moves the slot with separate calls, and a second run, a failed run or another app can make those calls in between. Component tests cover single traces on a real Postgres. This check explores every interleaving of two runs of one app, a first run into another destination and a first run of another database, while the source keeps changing.

## Tool choice

A TLA+ specification, `verify/formal/postgres-changes/PostgresChanges.tla`, checked with TLC through `verify/formal/tlc.mjs`, the same runner as the other protocol models. `model.json` next to the spec lists the invariants, the two configurations and the broken variants. The spec extends only `Naturals`, because `/statechart` cannot read a spec that extends `Sequences` or `FiniteSets`.

## Properties and harms

1. **NoSilentGap**
   - _Property:_ The copy of the app that follows the table holds the row's last change, or the row's last change is past both the slot and the stored cursor, so a later run reads it. A missing slot and a slot of another database count as safe, because the next run fails with an error.
   - _Harm if broken:_ The copy keeps an old value or a deleted row for good, and no run reports it.
2. **QuietSlotMoves**
   - _Property:_ A run that peeked nothing for the table leaves the slot at or past the end of the log that it read before the peek.
   - _Harm if broken:_ The slot of a table that rarely changes never moves, Postgres keeps every log file after it, and the server's disk fills.
3. **NoForeignDrop**
   - _Property:_ No run removes a slot that belongs to another database.
   - _Harm if broken:_ An app on another database of the same server, or another tool, loses its slot and its changes.

## Run the check

From the repository root:

```sh
node verify/formal/tlc.mjs postgres-changes
node verify/formal/tlc.mjs postgres-changes --verify-variants
```

The first prints `PASS [baseline] configs=2` and exits `0`. The second also runs three broken variants, and each must fail on the invariant it names (about 20 s in all on 11 cores). `vp run verify:formal` runs the second form for every protocol check. `--variant <name>` runs one variant and prints its shortest path.

| Variant             | Injected break                                                        | Caught as        |
| ------------------- | --------------------------------------------------------------------- | ---------------- |
| `recreate-slot`     | A first run drops the slot it finds and creates it again              | `NoSilentGap`    |
| `no-quiet-advance`  | A run that peeked nothing for the table leaves the slot where it was  | `QuietSlotMoves` |
| `drop-foreign-slot` | A first run drops a slot of the same name in another database         | `NoForeignDrop`  |

`recreate-slot` is the protocol this package first had. Its shortest path needs one app: a run saves its copy, the row changes, a full refresh recreates the slot past that change and then fails before it saves anything. The old copy stays, and the change is behind the slot.

Read a result with the pstack `/statechart` skill. `eval "$(node verify/formal/tlc.mjs --env)"` points it at the TLC and Java this repo already has. `chart-recreate.cfg` is small enough to draw (one run of the app, a stray first run, one change), and `slot.view.mjs` labels it.

## Code-to-model mapping

Line numbers are for `packages/postgres/src/changes.ts`.

| Action in `PostgresChanges.tla` | Code                  | What it models                                                                                                                                                                                                 |
| ------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Write`                         | none                  | A committed change in the source: of the followed row, or of a table outside the publication, which the peek does not return.                                                                                   |
| `Start`                         | `load` (`:238-243`)   | The engine claims the destination table. `lastValue === undefined` chooses the first run. A full refresh is a first run with a stored cursor. A later claim fences the earlier run's commits, not its slot calls. |
| `EnsureSlot`                    | `copyPosition` (`:125-145`, `advance` `:147-151`) | No slot: create it, and its position is the stamp. A slot of this database: leave it, and take the stamp from a temporary slot. A slot of another database: fail.                                          |
| `ReadTable`, `CommitCopy`       | `snapshot` (`:153-181`)| The table is read after the stamp was taken, and the engine commits the rows with the stamp as the cursor.                                                                                                    |
| `AdvanceToCursor`               | `:195-201`            | `advance` moves a slot of this database to the stored cursor when the cursor is ahead and leaves it otherwise, and the end of the log is read before the peek. A missing slot or a slot of another database fails the peek.                                                                      |
| `Peek`                          | `:202-223`            | Changes of the row after the slot. With none, the slot moves to the end read before the peek.                                                                                                                   |
| `CommitChanges`                 | engine                | The engine commits the changes with the last change's position as the cursor, if no later run claimed the table.                                                                                                |

## What the model leaves out

- One row stands for the table, and its value is the position of its last change. Deletes, key changes and decoding are in `fold.property.test.ts`.
- A first run reads the table in one step. A snapshot resumed from a checkpoint stamps its later pages with the slot's position, which no first run moves.
- `maxChanges`. A peek cut by the limit moves a quiet slot only to the last commit it saw, which `changes.test.ts` covers.
- A publication that holds other tables. Their transactions reach the peek and carry no row, which is the same case as `Write("other")` with a commit position.
- TRUNCATE, a missing publication and an invalidated slot. They fail the run with an error.
- A slot that someone drops by hand while the destination holds a cursor. A full refresh then creates a new slot, and if that refresh fails before its first commit, a plain run reads from the new slot and misses the changes before it. The README says to finish a full refresh after dropping a slot.
- The time between reading the slot's position and advancing it. `advance` asks Postgres for the greater of its target and the slot's position, so a run that another run overtook does not fail, which the model writes as `Max`.
- How long the temporary slot lives. The statement that creates it drops it.
- Two destinations that both follow one table through one slot for good. Each moves the slot past changes the other has not read, and nothing detects it. The README says to give each destination its own slot. The model's stray run only ever makes first runs.

## Workflow when changing covered code

1. See whether your change touches covered code, committed or not:
   ```sh
   git diff "$(git log -1 --format=%H -- verify/formal/postgres-changes .agents/skills/postgres-changes-protocol/SKILL.md)" -- packages/postgres/src/changes.ts
   ```
2. If you changed when a slot is created, dropped or moved, or which position a row is stamped with, change the actions in `PostgresChanges.tla` to match. Keep one action for one statement sent to Postgres. A broken variant is a branch on `Is("<name>")` in the spec plus an entry in `model.json`.
3. Run both commands above. Both must exit `0`.
4. Tell a bug from a modelling error. Walk the shortest path against the lines in the mapping.
   - If every step can happen, it is a bug. Reproduce it in `packages/postgres/src/changes.test.ts`, then fix the code. Never weaken an invariant.
   - If a step cannot happen, tighten that action's guard and name the line that forbids it.
5. Any commit that changes the model or this file moves the sync commit below forward, so commit such a change only after you confirmed that the model describes `changes.ts` at that commit.

## Coverage record

- **Sync commit:** the last commit that changed `verify/formal/postgres-changes/` or this file, `git log -1 --format=%H -- verify/formal/postgres-changes .agents/skills/postgres-changes-protocol/SKILL.md`.
- **Covered:** `packages/postgres/src/changes.ts`: `copyPosition`, `flushedLsn`, `advance`, `snapshot`, `streaming`.
- **Replayed against the code at the sync commit, on a real Postgres**, in `changes.test.ts`. Each failed on the protocol that recreated the slot:
  - `keeps a change made before a full refresh that fails` is the shortest path of `recreate-slot`.
  - `keeps a change made while two first runs overlap` is its path with the stray run.
  - `advances the slot of a quiet table past the changes of a table outside the publication` is the path of `no-quiet-advance`.
  - `fails a slot of another database and leaves it in place` is the path of `drop-foreign-slot`.
