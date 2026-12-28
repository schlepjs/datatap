---
name: mysql-changes-protocol
description: Formally verify the binary log protocol of mysqlSource().changes() in packages/mysql/src/changes/ and packages/sql/src/changes/resource.ts with a TLA+ model checked by TLC: gtid_executed read before anything else, the purged and unknown checks, the anchor that notices a reset server, the second look at gtid_executed when a copy starts, the dump that handles only transactions of that set and stops at maxChanges, XA transactions and statements it cannot follow, the rows read after it, and the cursor mark that the engine applies only from the cursor the run started at and refuses over the rows of another load. Use whenever changing packages/mysql/src/changes/{feed,fold,checks,position,gtid,dump}.ts, snapshot or streaming in packages/sql/src/changes/resource.ts, or cursorMark in packages/core/src/engine/incremental.ts and its use in admitBatch in packages/core/src/engine/extract.ts, or when investigating a MySQL copy that misses a change without an error, a run that fails for no reason, or a cursor that never moves.
---

# MySQL changes protocol verification

`changes()` ties a destination to a MySQL binary log with nothing but reads. A run reads `gtid_executed`, the log and the rows in separate statements on separate connections, and takes no lock. Writers commit in between, and a commit is itself three steps: it is in the log, then its rows are visible, then its GTID is in `gtid_executed`. The owner can purge the log, or reset it so that the server gives the same GTIDs to other transactions. Component tests cover single traces on a real MySQL. This check explores every interleaving within the bounds below.

The protocol rests on two rules. A run handles only the transactions of the `gtid_executed` it read first, because a read of the table after that sees all of them. A position holds one transaction with its commit time, the anchor, so a server that uses its GTIDs again is noticed.

## Tool choice

A TLA+ specification, `verify/formal/mysql-changes/MysqlChanges.tla`, checked with TLC through `verify/formal/tlc.mjs`, the same runner as the other protocol models. `model.json` next to the spec lists the invariants, the configurations and the broken variants. The spec extends only `Naturals`, because `/statechart` cannot read a spec that extends `Sequences` or `FiniteSets`.

## Properties and harms

1. **NoSilentGap**
   - _Property:_ When a run commits and the owner left the log alone during it, each row of the copy equals the source, or the log still holds a change of that row past the cursor. So once writes stop, a run that reaches the end without a fault leaves the copy equal to the source.
   - _Harm if broken:_ The copy keeps an old value or a deleted row for good, and no run reports it.
2. **NoNeedlessFault**
   - _Property:_ A run fails only for a cause: the owner changed the log, the log holds a change that cannot be followed or nothing to start from, or the owner asked for a copy over the rows of another load.
   - _Harm if broken:_ A healthy app needs a full refresh, or never gets past one transaction.
3. **RunsMakeProgress**
   - _Property:_ A run that commits moves the cursor when the log holds a finished transaction after it.
   - _Harm if broken:_ Every run succeeds and reads the same changes, and the copy never catches up.

A run that the owner disturbed is not checked for a gap itself. The next run is: it must fail, or commit without one.

## Run the check

From the repository root:

```sh
node verify/formal/tlc.mjs mysql-changes
node verify/formal/tlc.mjs mysql-changes --verify-variants
node verify/formal/tlc.mjs mysql-changes --deep
```

The first prints `PASS [baseline] configs=6 states=3185391` and exits `0`, in about 40 s. The second also runs twenty broken variants, and each must fail on the invariant it names. It takes about 130 s with one TLC at a time and at most 4 workers. The third adds three configurations that run for about 4 minutes on 4 workers (30,890,790 states in all): two overlapping runs while the owner resets or purges, everything the owner can do on a log of three transactions, and XA transactions with a reset or a purge. Run it when you change what a run compares or when it stops. `vp run verify:formal` runs the second form for every protocol check. `--variant <name>` runs one variant and prints its shortest path.

| Variant                 | Injected break                                                                             | Caught as          |
| ----------------------- | ------------------------------------------------------------------------------------------ | ------------------ |
| `position-after-copy`   | A copy reads `gtid_executed` after its pages                                               | `NoSilentGap`      |
| `dump-end-as-position`  | A run handles every transaction the dump shows, also one the engine has not committed      | `NoSilentGap`      |
| `rows-before-position`  | A run reads the rows before `gtid_executed`                                                | `NoSilentGap`      |
| `no-cursor-compare`     | A run commits its cursor over any other cursor                                             | `NoSilentGap`      |
| `no-completeness-check` | A run does not ask that each transaction of `gtid_executed` arrived                        | `NoSilentGap`      |
| `no-purged-check`       | A run does not compare `gtid_purged` with its position                                     | `NoSilentGap`      |
| `purged-anchor-asked`   | A run asks for an anchor that MySQL purged                                                 | `NoNeedlessFault`  |
| `anchor-not-requested`  | The dump starts after the anchor, so the anchor never arrives                              | `NoNeedlessFault`  |
| `ddl-ignored`           | A run passes a `TRUNCATE`                                                                  | `NoSilentGap`      |
| `xa-rows-ignored`       | A run accepts an `XA PREPARE` that changed the table                                       | `RunsMakeProgress` |
| `xa-prepare-counted`    | A prepared XA transaction of another table joins the cursor                                | `NoNeedlessFault`  |
| `xa-commit-ignored`     | A run passes the `XA COMMIT` of a transaction prepared before the copy                     | `NoSilentGap`      |
| `no-known-check`        | A run does not ask that the server has each transaction of its position                    | `NoSilentGap`      |
| `no-anchor-check`       | No run compares the commit time of the anchor                                              | `NoSilentGap`      |
| `resume-skips-anchor`   | Only a copy that resumes skips that comparison                                             | `NoSilentGap`      |
| `stop-before-anchor`    | A run stops at `maxChanges` before the anchor arrived                                      | `NoSilentGap`      |
| `equal-set-skips-dump`  | A run whose position equals `gtid_executed` reads no log                                   | `NoSilentGap`      |
| `copy-without-anchor`   | A copy starts when the log holds no transaction to take as its anchor                      | `NoSilentGap`      |
| `no-second-look`        | A copy that starts does not read `gtid_executed` again after its anchor                    | `NoSilentGap`      |
| `copy-over-rows`        | The engine lets a copy start over the rows of another load                                 | `NoSilentGap`      |

The last three are the code before commit `487f89d`. This model found those losses.

- `copy-without-anchor`: a copy starts on a server without a GTID. A row changes, and the server is reset. The change is in no log and the position has nothing that shows the reset, so the next run succeeds without the change.
- `no-second-look`: a copy reads `gtid_executed`, the server is reset, and as many transactions are logged again. The last one is in the log and its rows are not visible yet. The copy takes it as its anchor and reads the row before it.
- `copy-over-rows`: `table()` loaded the table before, and a copy starts over its rows. A copy only adds and replaces, so a row that the source no longer has stays. The same happens when a copy stops after its first page, a row of that page is deleted in the source, and `restart: true` copies again.

Read a result with the pstack `/statechart` skill. `eval "$(node verify/formal/tlc.mjs --env)"` points it at the TLC and Java this repo already has.

## Code-to-model mapping

Line numbers are for `packages/mysql/src/changes/feed.ts` unless a file is named. `resource.ts` is `packages/sql/src/changes/resource.ts`, `extract.ts` and `load.ts` are in `packages/core/src/engine`.

| Action in `MysqlChanges.tla`        | Code                                                                                    | What it models                                                                                                                                                                                                                                                                             |
| ----------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Flush`, `EngineCommit`, `Finish`   | none                                                                                    | The three steps of a commit in MySQL: in the log, visible to a read, in `gtid_executed`. Any other step can run between them, and transactions finish in any order. A transaction holds its rows from the first step to the second, and a prepared XA transaction until its outcome.         |
| `Purge`, `Reset`, `Lose`            | none                                                                                    | The owner purges the oldest files, runs `RESET BINARY LOGS AND GTIDS` once, or removes one transaction's file by hand.                                                                                                                                                                     |
| `Start`                             | `load` in `resource.ts` (`:133-139`), `load.ts:133-141`                                 | The run reads the stored state. A cursor means follow, an unfinished copy means resume, and nothing means copy. `fullRefresh` copies whatever is stored, and `restart: true` sets an unfinished copy aside.                                                                                   |
| `Crash`                             | none                                                                                    | A run stops anywhere before its commit.                                                                                                                                                                                                                                                    |
| `ReadExecuted`                      | `settings` in `checks.ts` (`:111-116`)                                                  | The first statement. Its set is the position of a copy that starts and the end of a run that follows.                                                                                                                                                                                       |
| `CheckPurged`                       | `checks.ts:117-121`, `checkedAt` (`:123-152`), `comparable`, `newestOf` (`:37-78`)        | `gtid_purged` must be inside the position, and the position inside `gtid_executed`. A purged anchor is not asked for. A copy that starts takes the newest transaction in the log as its anchor and fails when that one is purged or there is none. With one server the newest number is also the last one logged.                                                       |
| `FindAnchor`                        | `anchorIn` (`:182-188`), `reachAnchor` in `fold.ts` (`:89-101`)                          | A dump of the anchor alone, or of the last transaction of each server that wrote the newest file, where the last to arrive is the anchor. A copy that starts reads its commit time. A copy that resumes compares it.                                                                                                                                                                                     |
| `Confirm`                           | `holding` (`:93-109`)                                                                        | `gtid_executed` again, on the connection that reads the pages. It must still hold the position of the copy. The code asks this on each connection that reads the log or rows, which is more than the model needs.                                                                                                                                                                                                                        |
| `ReadPage`                          | `snapshot` in `resource.ts` (`:83-111`)                                                 | The pages of `table()`, each a statement of its own.                                                                                                                                                                                                                                       |
| `Checkpoint`                        | `load.ts:171-173`, `:269-275`, `:346-365`, `extract.ts:113-128`                         | The first page commits with the position to resume from. The transaction is taken over when the stored progress or cursor is not the one the run started from. It fails when the destination's state already knows the table.                                                                  |
| `Dump`                              | `folded` (`:154-180`), `binlogFold` in `fold.ts` (`:56-288`)                             | The log from the position without its anchor. The fold skips a transaction outside the first `gtid_executed`, keeps a prepared XA transaction out of the position until its outcome, stops at the end of the transaction that reaches `maxChanges` once it compared the anchor, and fails on a statement or XA transaction it cannot follow, another anchor time, or a missing transaction. |
| `ReadRows`                          | `rowsOf` (`:201-226`), `changesSince` (`:228-265`)                                      | The current rows of the changed keys, after the dump. A key without a row is a delete.                                                                                                                                                                                                     |
| `Commit`                            | `streaming` in `resource.ts` (`:113-125`), `extract.ts:113-128`, `load.ts:370-383`      | Rows and cursor in one transaction, only from the cursor the run started at. A full refresh empties the table and commits over any cursor.                                                                                                                                                  |

## What the model leaves out

- **A purged anchor before a reset is noticed.** This is a known gap of the code, listed in `docs/cdc-loss-table.md` under reused GTIDs. When the server was reset, its new transactions cover the stored position, and MySQL purged the anchor's GTID again before the next run, that run has nothing to compare and succeeds. The change it misses stays missing. The spec marks such a position as `blind`, and `NoSilentGap` says nothing about the copy until a full refresh. Without that exception TLC finds the gap in 21 steps.
- `SET sql_log_bin = 0`, anonymous transactions, foreign key cascades, `binlog-do-db`, storage engines without a log and tagged GTIDs. The code refuses a table with any cascade, whatever `innodb_native_foreign_keys` says, and refuses or documents the others, and `docs/cdc-loss-table.md` names the test of each.
- One server and one UUID. Failover, a replica, and a copy that takes its anchor from another server's transactions are in `server.test.ts` (`a copy without a GTID to notice a reset by`, `reused GTIDs`, `reused GTIDs of another server`), as far as they are tested.
- An address that leads to several servers. Each connection of a run must have seen `gtid_executed` as the first one read it (`one address, several servers` in `server.test.ts`).
- What a session brings along. The code opens connections of its own, so nothing that an app left on a pooled one reaches a run (`pool.test.ts`). Every read of the model sees what is committed.
- Which table a position belongs to. The code compares the database and table in it before anything else (`another table` in `changes.test.ts`).
- Keys that the destination takes for one. The model's rows have distinct keys. The engine sends deletes before upserts.
- More than one reset, and two transactions with the same GTID and the same commit time in microseconds.
- A reset or a purge in the middle of a dump. A dump is one step. The server's own refusal of a dump that starts at a position it lacks or purged is left out too, so the model allows more than MySQL does.
- Decoding: events, checksums, compressed payloads, keys and which statement changes the table. `TRUNCATE` stands for each statement that the classifier cannot follow. `fold.property.test.ts`, `classifier.property.test.ts` and the other tests next to them cover this.
- Several statements for the rows of one run. Each row is read once after the dump, and a later read is only newer.
- A copy that ends without a checkpoint, or with more than one. The first is a full refresh onto an empty table, and later checkpoints keep the same position.
- How two cursors compare, and the boundary keys of the engine's cursor. The mark is compared for equality, as the engine does, and `incremental.property.test.ts` covers the order.
- A state that knows the table although no row was ever loaded. The code refuses a copy onto it, and the model allows one, which cannot leave a row behind. A table that the user drops at the destination is in the `engine-load-protocol` model.
- A dirty read and a low `sql_select_limit`, which datatap's sessions rule out (`server.test.ts`).

## Workflow when changing covered code

1. See whether your change touches covered code, committed or not:
   ```sh
   git diff "$(git log -1 --format=%H -- verify/formal/mysql-changes .agents/skills/mysql-changes-protocol/SKILL.md)" -- packages/mysql/src/changes packages/sql/src/changes/resource.ts packages/core/src/engine/incremental.ts packages/core/src/engine/extract.ts packages/core/src/engine/load.ts
   ```
2. If you changed what a run reads and in which order, what it compares, when it stops or fails, what joins the position, or when a cursor mark is applied, change the actions in `MysqlChanges.tla` to match. Keep one action for one statement sent to MySQL. A broken variant is a branch on `Is("<name>")` in the spec plus an entry in `model.json`, and it removes a safeguard that a line of code holds.
3. Run the first two commands above. Both must exit `0`.
4. Tell a bug from a modelling error. Walk the shortest path against the lines in the mapping.
   - If every step can happen, it is a bug. Reproduce it in `packages/mysql/src/changes/server.test.ts` or `changes.test.ts`, then fix the code. Never weaken an invariant.
   - If a step cannot happen, tighten that action's guard and name the line that forbids it.
5. Any commit that changes the model or this file moves the sync commit below forward, so commit such a change only after you confirmed that the model describes the covered files at that commit.

## Coverage record

- **Sync commit:** the last commit that changed `verify/formal/mysql-changes/` or this file, `git log -1 --format=%H -- verify/formal/mysql-changes .agents/skills/mysql-changes-protocol/SKILL.md`.
- **Covered:** `packages/mysql/src/changes/`: `start`, `resume`, `read`, `holding`, `checkedAt`, `anchorIn`, `newestOf` and `comparable` in `feed.ts`, the fold's decisions in `fold.ts` (not its decoding), the order of `settings` in `checks.ts`, and what a position holds in `position.ts`. `packages/sql/src/changes/resource.ts`: `resume`, `snapshot`, `streaming`. `packages/core/src/engine/extract.ts`: the mark branch of `admitBatch`, with the argument `load.ts` gives it.
- **Replayed against the code on a real MySQL**, in `server.test.ts` unless a file is named:
  - `a copy without a GTID to notice a reset by fails, and one of another server is enough` stops the path of `copy-without-anchor`.
  - `a reset while a copy starts fails it when a reused GTID is not committed yet` is the path of `no-second-look`.
  - `restart: true over an unfinished copy is refused, and the copy still resumes` and `a table that table() loaded before is refused until a full refresh`, both in `changes.test.ts`, are the two ways into `copy-over-rows`.
  - `a commit held between the binlog and the engine is applied by the run after it commits` is the path of `dump-end-as-position`.
  - `a transaction that the log does not hold fails the run`, `purged binlogs fail the run, and nothing is written`, `a copy that resumes after the log is gone fails` and `reused GTIDs fail a resumed copy before it reads another page` cover `no-completeness-check`, `no-purged-check` and `resume-skips-anchor`.
  - `XA transactions of other tables are followed past, also when a run ends between prepare and commit` and `XA transactions prepared before the copy fail when they commit` cover the XA variants.
- **Replayed in the engine**, in `packages/core/src/engine`: `load.copy.property.test.ts` for `copy-over-rows`, and `load.cursor-mark.test.ts` for the commit step of `no-cursor-compare`.
