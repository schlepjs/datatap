---
name: filesystem-commit-protocol
description: Formally verify the filesystem destination commit, conflict, replace, merge rewrite, delete, ambiguous-write recovery, orphan cleanup, and crash-cleanup protocol in packages/filesystem/src/filesystem.ts with a TLA+ model checked by TLC. Use whenever changing packages/filesystem/src/filesystem.ts, local-directory.ts, s3.ts, or storage.ts around commit ordering, conditional state writes, StateConflict/StateLocked cleanup, partial upload completion cleanup, replace or merge file deletion, tombstones for deleted keys, the re-read after an ambiguous state write, orphan cleanup, or rollback, or when investigating dangling manifests, stray files, or concurrent writer races.
---

# Filesystem commit protocol verification

`packages/filesystem` builds transactional table commits on object storage and local directories without database transactions. It coordinates staged uploads, a conditional write to `_datatap/<table>.json`, and best-effort cleanup across concurrent writers, storage errors without an answer, failed deletes, and `SIGKILL`. Unit tests cover single traces. This check explores every interleaving of two writers.

## Tool choice

A TLA+ specification, `verify/formal/filesystem-commit/FilesystemCommit.tla`, checked with TLC. The question is whether steps of two writers can happen in a bad order, which is what a model checker over a small model of the design answers, and TLA+ with TLC is the usual tool for that. `verify/formal/tlc.mjs` runs it: it uses `java` from the `PATH` when there is one, and otherwise downloads a Temurin JRE, and it downloads a pinned, checksummed `tla2tools.jar`, both into `node_modules/.cache/tlc`. Nothing has to be installed by hand. `model.json` next to the spec lists the invariants, the configuration and the broken variants.

## Properties and harms

1. **NoInvisibleManifest**
   - _Property:_ No upload that is still staged appears in `_datatap/<table>.json`.
   - _Harm if broken:_ A reader follows the state object to a file that is half written or not there yet.
2. **NoDanglingManifest**
   - _Property:_ Every file listed in `_datatap/<table>.json` is visible in storage, at every point in time.
   - _Harm if broken:_ A reader following the state object fails with `ENOENT` or `NoSuchKey` and loses committed data.
3. **NoLostCommittedWrite**
   - _Property:_ Every state write replaces the version its writer claimed, and a write that does not truncate keeps every committed file it did not replace.
   - _Harm if broken:_ Two concurrent runs overwrite each other's state object, and committed files and cursor progress are dropped silently.
4. **DeletionAppliedWithState**
   - _Property:_ When a state write that carries deletes lands, no file in the manifest holds the deleted key. The rewrite of each older file that holds the key, or the drop of a file with no row left, is part of the same commit as the state object, including a commit that writes no new file.
   - _Harm if broken:_ A row the source deleted comes back for every reader that follows the manifest, and stays until a later run loads the key again.
5. **NoStrayAfterCleanAbortOrConflict**
   - _Property:_ Once every writer has ended as committed or rolled back, with no storage error that had no answer, no failed delete and no failed abort, every visible file is listed in the state object, no staged upload remains, and no `.lock` file remains.
   - _Harm if broken:_ A failed, rolled back or conflicted run leaves files in `<table>/` that a reader globbing the folder counts as rows, or leaves uploads in `_datatap/tmp/` or as S3 multipart uploads.

TLC also checks that no state is stuck (deadlock).

## Run the check

From the repository root:

```sh
node verify/formal/tlc.mjs filesystem-commit
node verify/formal/tlc.mjs filesystem-commit --verify-variants
```

The first prints `PASS [baseline] configs=1 states=995884` and exits `0`, in about 35 s. The second also runs fifteen broken variants, and each must fail on the invariant it names (about 55 s). Times are for a machine with 11 cores: the baseline uses all of them. `vp run verify:formal` runs the second form for every protocol check. `--variant <name>` runs one variant, and `--list-variants` lists them. A failure prints the invariant, the shortest path as a list of the spec's actions, and the last state.

Read every result with the pstack `/statechart` skill. It shows each violated invariant as its shortest path in plain words, and when the check passes it draws how the system moves between states. `node verify/formal/tlc.mjs --env` prints the environment settings that point `/statechart` at the TLC and Java this repo already has. `chart-append.cfg` is a configuration small enough to draw (one writer appends one file to a new table), and `commit.view.mjs` labels it for a reader.

| Variant                         | Injected break                                                                                                          | Caught as                          |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `delete-on-ambiguous-write`     | `writeManifest` deletes `runKeys()` on any `storage.write` error without reading the state object again                 | `NoDanglingManifest`               |
| `recover-deletes-all-run-keys`  | `confirmWritten` counts a write as landed only when the state object lists every new file (the code before `d296e17`)   | `NoDanglingManifest`               |
| `cleanup-keeps-own-manifest`    | `removeOrphans` keeps this run's own manifest instead of the state object read again (the code before `d296e17`)        | `NoDanglingManifest`               |
| `cleanup-ignores-age`           | `removeOrphans` deletes unlisted files of writers that are still running, as with a `minAgeMs` shorter than a run       | `NoDanglingManifest`               |
| `delete-old-before-state-write` | A replace deletes `base.files` before `storage.write` succeeds                                                          | `NoDanglingManifest`               |
| `write-state-before-complete`   | `commit` writes the state object before `completeFiles` makes the uploads visible                                       | `NoInvisibleManifest`              |
| `unconditional-state-write`     | `writeManifest` calls `storage.write` without `ifVersion`                                                               | `NoLostCommittedWrite`             |
| `skip-rewrite-abort`            | `storeRewrite` does not abort the upload of a rewritten copy when `part` or `complete` fails                            | `NoStrayAfterCleanAbortOrConflict` |
| `skip-conflict-cleanup`         | `writeManifest` does not remove `runKeys()` on `StateConflict`                                                          | `NoStrayAfterCleanAbortOrConflict` |
| `skip-locked-cleanup`           | `writeManifest` does not remove `runKeys()` on `StateLocked`                                                            | `NoStrayAfterCleanAbortOrConflict` |
| `skip-failed-commit-cleanup`    | `commit` does not remove `completedKeys()` when `completeFiles` or `manifestOf` fails                                   | `NoStrayAfterCleanAbortOrConflict` |
| `interruptible-commit`          | `fromEffect` runs `commit` interruptibly, so `manifestOf` abandons a rewrite in flight when another file's merge fails | `NoStrayAfterCleanAbortOrConflict` |
| `keeps-tombstoned-rows`         | `mergeFile` keeps an older file that holds a deleted key, as when `remove` leaves the key out of the key map            | `DeletionAppliedWithState`         |
| `rewrite-keeps-tombstoned-rows` | `merge.rewrite` copies the rows of a deleted key into the new file                                                      | `DeletionAppliedWithState`         |
| `delete-only-skips-rewrite`     | A commit that only deletes builds no key index (`remove` does not create it), so `manifestOf` lists every older file    | `DeletionAppliedWithState`         |

## Code-to-model mapping

Line numbers are for `packages/filesystem/src/filesystem.ts` unless another file is named.

| Action in `FilesystemCommit.tla`                                     | Code                                                         | What it models                                                                                                                                                                                                                              |
| -------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Claim`                                                              | `:396-401`, `state.ts` `loadState`                           | Reads the version and the files of `_datatap/<table>.json`.                                                                                                                                                                                 |
| `Truncate`                                                           | `:403-406`                                                   | A `replace` of a table that has state marks the entry as truncated.                                                                                                                                                                         |
| `OpenFile`, `FirstPartFails`, `RotateFile`, `RotateFileFails`        | `:166-216`                                                   | `write` opens a staged upload, and closes it to start a second file when the Parquet columns change. A failure leads to `rollback`.                                                                                                         |
| `WriteState`, `FailsBeforeCommit`                                    | `:410-413`, `packages/core/src/engine/client.ts`             | The engine reaches `commit`, or a call fails or the signal fires first and the engine calls `rollback`.                                                                                                                                     |
| `CloseFiles`, `CloseFilesFails`                                      | `:242-243`                                                   | `completeFiles` writes the footer of the open file.                                                                                                                                                                                         |
| `CompleteUpload`, `CompleteFails`, `CompleteLandsButFails`           | `:245-248`, `:426-430`                                       | `upload.complete` makes one file visible. It can fail cleanly, or fail after the file became visible. On a failure `commit` removes `completedKeys()`.                                                                                      |
| `StartMerge`, `MergeKeeps`, `MergeDrops`, `MergeStartsRewrite`       | `:293-325`                                                   | `manifestOf` merges up to 8 previous files at once. Each file is kept, dropped, or rewritten into a new upload whose key is pushed to `rewrites` before its bytes are sent. A writer with `deletes` never keeps a file that holds the deleted key (`Holds`): `remove` (`:230-233`) put the key in the key map, so `losers` finds its row. A commit with no new file still gets here, because `remove` creates the key index (`mergeIndex`, `:218-222`).                                                                 |
| `RewriteLands`, `RewriteFails`, `MergeReadFails`                     | `:251-272`, `:274-291`                                       | A rewrite's upload completes, or fails and is aborted. A read of a previous file fails, for example because another writer removed it.                                                                                                      |
| `MergeGivesUp`                                                       | `:308-315`, `:426-430`, `packages/core/src/internal.ts:148`   | After one file's merge fails, the rewrites in flight still run to their end, because `fromEffect` runs `commit` uninterruptibly. Only then does `commit` remove `completedKeys()`.                                                          |
| `MergeEnds`                                                          | `:316-324`                                                   | Every previous file is merged, and the manifest and its obsolete files are known.                                                                                                                                                           |
| `LockState`, `StateLocked`, `UnlockState`                            | `local-directory.ts:73-99`                                   | `storage.write` creates the `.lock` file with `open(lock, "wx")`, fails with `StateLocked` when it exists, and removes it in `finally`. A killed writer leaves it. S3's conditional `PutObject` (`s3.ts:136-159`) is these steps in a row. |
| `StoreState`, `WriteConflicts`                                       | `:366-378`                                                   | The conditional write lands, or the version changed. A `StateConflict` or `StateLocked` removes `runKeys()`.                                                                                                                                |
| `WriteLandsButFails`, `WriteFailsUnknown`                            | `:369-377`                                                   | Any other error from `storage.write`: the write may or may not have landed.                                                                                                                                                                 |
| `ConfirmWritten`, `ConfirmReadFails`                                 | `:327-356`                                                   | A separate step, so the other writer can commit between the write and the read. The write counts as landed when the state object lists one of `runKeys()`, or holds the same files and the same state. The files it does not list are removed. |
| `ListOrphans`, `ListFails`, `OrphanRead`, `OrphanReadFails`          | `:113-137`                                                   | `removeOrphans` lists the table folder and `_datatap/tmp/`, keeps the keys older than `minAgeMs`, reads the state object again, and removes the listed keys it does not list.                                                               |
| `DeleteFile`, `DeleteFails`, `CleanupEnds`                           | `:93-99`, `:379`                                             | `removeFiles` deletes one key at a time. A failed delete is logged and ignored.                                                                                                                                                             |
| `AbortUpload`, `AbortFails`, `RollbackEnds`                          | `:436-447`                                                   | `rollback` aborts each upload that is not completed. A failed abort is logged and ignored.                                                                                                                                                  |
| `Kill`                                                               | every step after `Claim`                                     | `SIGKILL`: no cleanup, no `finally`, no `rollback`. Staged uploads, completed files and the `.lock` file stay.                                                                                                                              |

## Bounds and assumptions

- One table and two writers. Each writer runs one of eight workloads: `append` of 1 or 2 files, `replace` of 0, 1 or 2 files, `merge` of 1 file, `merge` of 1 file that also deletes a key, or a `merge` that only deletes a key and writes no file. The table starts new, or with one committed file. One TLC run covers every pair of workloads and both starting tables.
- One deleted key. `Holds` says which files hold its row: the committed file, and every file or rewrite of a writer that does not delete, because that writer may have loaded the key. Files and rewrites of a deleting writer hold it only in `rewrite-keeps-tombstoned-rows`. Whether a merge keeps, drops or rewrites a file that does not hold the key stays free, as before. `DeletionAppliedWithState` is checked when a state write lands, so a later writer that loads the key again is not a violation.
- A file older than `minAgeMs` is modelled as a file whose writer has ended. This is the documented contract that `minAgeMs` is longer than any run. `cleanup-ignores-age` shows what breaks without it.
- Deletes, aborts and merges of several keys happen in any order in the model. The code deletes and aborts in list order, so the model checks more orders than the code has.
- The state object's files are a set, so a key listed twice is not modelled. Keys never collide (`fileName` adds a random suffix).
- Versions only grow in the model. The backends use content hashes: an empty table rewritten with the same state could repeat a version, and then `base.files` is empty and nothing is lost.
- A rewrite reads a previous file in one step. Duplicate keys inside one run's own new files are not modelled.
- The storage does what the `Storage` interface says: an atomic conditional write and an atomic rename or `PutObject`. A network filesystem without an atomic exclusive create, or an S3-compatible store that ignores conditional headers, is outside the model.
- Not covered: three or more writers, more than one table per transaction, a caller that skips `claim` or `writeState`, the Parquet and JSON Lines encoding, `InvalidStateObject`, and S3 multipart part sizes. Also not covered, and checked by tests: which rows a file holds. The model has no rows, so an upsert followed by a delete in one transaction (the rewrite of the run's own file), key matching in the physical form (bigints, timestamps spelled with an offset) and the last operation per key winning are the contract property in `testing/src/contract.ts` and `delete.property.test.ts`. The merge of the run's own new files is not modelled either.

## Workflow when changing covered code

1. See whether your change touches covered code, committed or not:
   ```sh
   git diff "$(git log -1 --format=%H -- verify/formal/filesystem-commit .agents/skills/filesystem-commit-protocol/SKILL.md)" -- \
     packages/filesystem/src/filesystem.ts \
     packages/filesystem/src/merge.ts \
     packages/filesystem/src/state.ts \
     packages/filesystem/src/local-directory.ts \
     packages/filesystem/src/s3.ts \
     packages/filesystem/src/storage.ts \
     packages/core/src/internal.ts
   ```
2. If you changed the order of the commit, an error branch, the lock, a cleanup or `rollback`, change the actions in `verify/formal/filesystem-commit/FilesystemCommit.tla` to match. Keep one action for one indivisible step of the code. A broken variant is a branch on `Is("<name>")` in the spec plus an entry in `model.json`. If the change removes the code a variant breaks, replace the variant with one that breaks the new code.
3. Run both commands above. Both must exit `0`.
4. Tell a bug from a modeling error. Read the result with `/statechart`, then walk the shortest path against the real lines in the mapping.
   - If every step can happen, it is a bug in the code. Reproduce it as a test in `packages/filesystem/src/filesystem.test.ts` or `overlap.test.ts`, then fix the code. Never weaken an invariant to make it pass.
   - If a step cannot happen, the model is too loose. Tighten that step's guard and name the line that forbids it. Run the path against the code before you call it a bug: a first version of this model abandoned a merge rewrite in flight when another file failed, and a replay showed the code waits for it (`internal.ts:148`). That path is now the `interruptible-commit` variant.
5. Any commit that changes the model or this file moves the sync commit below forward, so commit such a change only after you confirmed that the model describes the covered files at that commit and both commands exit `0`. Use `/maintain-formal-verification-skill` after changes that skipped this check.

## Coverage record

- **Sync commit:** the last commit that changed `verify/formal/filesystem-commit/` or this file, `git log -1 --format=%H -- verify/formal/filesystem-commit .agents/skills/filesystem-commit-protocol/SKILL.md`. It names no SHA, so it survives a squash merge: the merged commit becomes the sync commit.
- **Covered files and functions:**
  - `packages/filesystem/src/filesystem.ts`: `removeFiles`, `removeOrphans`, `conflictIfChanged`, `closeFile`, `openFile`, `write`, `mergeIndex`, `upsert`, `remove`, `completeFiles`, `storeRewrite`, `mergeFile`, `manifestOf`, `confirmWritten`, `writeManifest`, `completedKeys`, `claim`, `truncate`, `writeState`, `commit`, `rollback`.
  - `packages/filesystem/src/merge.ts`: `keyIndex` (`add`, `remove`, `lostRows`, `losers`, `rewrite`), at the level of keep, drop or rewrite per file and whether a file holds a deleted key.
  - `packages/filesystem/src/state.ts`: `loadState`, `isConflict`.
  - `packages/filesystem/src/local-directory.ts`: `write`, `upload`, `read`, `delete`, `list`.
  - `packages/filesystem/src/s3.ts`: `read`, `write`, `upload`, `delete`, `list`.
  - `packages/filesystem/src/storage.ts`: `Storage`, `Upload`, `WriteCondition`, `ListedObject`.
  - `packages/core/src/internal.ts`: the `uninterruptible` commit in `fromEffect` (`:147-148`).
- **Replayed against the code at the sync commit:** a commit that only deletes, with `remove` changed to leave `entry.merge` undefined, lists the committed file as it is. The contract property (`supportsDelete`), `delete.property.test.ts` and four tests per format in `filesystem.test.ts` fail, as `delete-only-skips-rewrite` predicts. A merge run over two previous files, where reading the second file fails while the rewrite of the first is in flight, leaves no stray file. With `uninterruptible: true` changed to `false` at `internal.ts:148`, the same run leaves the rewritten copy in `<table>/`, as `interruptible-commit` predicts.
