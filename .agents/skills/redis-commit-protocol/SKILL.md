---
name: redis-commit-protocol
description: Formally verify the Redis destination commit protocol in packages/redis/src/protocol.ts and scripts.ts with a TLA+ model checked by TLC: the one-read claim, staged batches with rows and tombstones and the stage TTL, the commit script (transaction check, version check, count check, promote, remove, state), the lost reply and its one resend, rollback and SIGKILL. Use whenever changing packages/redis/src/protocol.ts, scripts.ts or names.ts around claim, staging, the commit script, the resend, StateConflict, StagedRowsExpired or CommitOutcomeUnknown, or when investigating rows without state, a partial replace, a deleted row that is still there or a row that vanished without a commit, a lost update or a wrong run outcome on Redis.
---

# Redis commit protocol verification

`packages/redis` gives a table commit on Redis, which has no rollback and no multi-statement transaction. A run stages its rows in one hash, and a deletion goes into the same hash as a tombstone under the key the row was written under. One Lua script promotes the rows, removes the tombstoned keys, writes the state and bumps the version. Component tests cover single traces on a real Redis. This check explores every interleaving of two writers, with a lost reply, an expired stage, a failed cleanup and `SIGKILL`.

## Tool choice

A TLA+ specification, `verify/formal/redis-commit/RedisCommit.tla`, checked with TLC through `verify/formal/tlc.mjs`, the same runner as the other protocol models. `model.json` next to the spec lists the invariants, the configuration and the broken variants. Nothing has to be installed by hand: the runner uses `java` from the `PATH` or downloads a JRE, and downloads a pinned, checksummed `tla2tools.jar`, both into `node_modules/.cache/tlc`.

## Properties and harms

1. **RowsAndStateTogether**
   - _Property:_ Every visible row was written by a transaction whose commit script applied, and the version counts exactly the applied transactions.
   - _Harm if broken:_ A reader sees rows of a run that failed or is still loading, or the cursor in the state is ahead of or behind the rows.
2. **CompletePromote**
   - _Property:_ A commit that applies stages and writes exactly the last operation of the run for every key, and a replace leaves only the keys it staged in the table.
   - _Harm if broken:_ A run reports success with part of its rows missing, or a replace keeps rows that the source no longer has.
3. **DeletionsWithState**
   - _Property:_ A key leaves the table only in the commit script of a transaction that applied, together with its index entry and the state. A commit that applies leaves no row and no index entry for any key whose last operation in the run was a deletion.
   - _Harm if broken:_ A run that failed, was rolled back or was killed has already removed rows, or a run that reports success leaves rows that the source deleted.
4. **NoLostUpdate**
   - _Property:_ Every commit that applies replaces the version, and the state, that its writer claimed.
   - _Harm if broken:_ Two overlapping runs both commit, and the cursor progress of one is dropped silently.
5. **HonestOutcome**
   - _Property:_ A run that reports success landed, and a run that reports `StateConflict` or `StagedRowsExpired` did not. `CommitOutcomeUnknown` is allowed in both cases.
   - _Harm if broken:_ The app retries a commit that landed as if it failed for a known reason, or trusts a commit that never landed.

TLC also checks that no state is stuck (deadlock).

## Run the check

From the repository root:

```sh
node verify/formal/tlc.mjs redis-commit
node verify/formal/tlc.mjs redis-commit --verify-variants
```

The first prints `PASS [baseline] configs=1 states=566496` and exits `0`. The second also runs nine broken variants, and each must fail on the invariant it names (about 10 s in all on 11 cores, with a warm JRE). `vp run verify:formal` runs the second form for every protocol check. `--variant <name>` runs one variant and prints its shortest path, and `--list-variants` lists them.

| Variant                                | Injected break                                                                               | Caught as              |
| -------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------- |
| `promote-outside-script`               | `insert` and `upsert` write the final keys at once, and the script writes only the state     | `RowsAndStateTogether` |
| `no-count-check`                       | The script does not compare `HLEN` of the stage with the count the run staged                | `CompletePromote`      |
| `replace-keeps-old`                    | The script of a replace does not `UNLINK` the index members that the run did not stage       | `CompletePromote`      |
| `delete-outside-script`                | `delete` removes the key and its index entry at once instead of staging a tombstone          | `DeletionsWithState`   |
| `script-skips-tombstones`              | The script promotes the staged rows and ignores the tombstones                               | `DeletionsWithState`   |
| `no-version-check`                     | The script does not compare the stored version with the claimed version                      | `NoLostUpdate`         |
| `claim-two-reads`                      | `claim` reads the state and the version with two commands instead of one `HMGET`             | `NoLostUpdate`         |
| `resend-without-tx-check`              | The script does not answer `ok` when the stored `tx` is this transaction                     | `HonestOutcome`        |
| `resend-conflict-reported-as-conflict` | `commit` reports `StateConflict` for a `conflict` answer to the resend                       | `HonestOutcome`        |

## Code-to-model mapping

Line numbers are for `packages/redis/src/protocol.ts` unless another file is named.

| Action in `RedisCommit.tla`           | Code                               | What it models                                                                                                                                                                                                 |
| ------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Claim`                               | `:215-234`                         | One `HMGET state version state`. The version and the state come from the same commit.                                                                                                                          |
| `ClaimState`, `ClaimVersion`          | none (variant `claim-two-reads`)   | The two reads of the broken claim, with another commit possible between them.                                                                                                                                  |
| `StageBatch`                          | `:94-132`, `scripts.ts` `STAGE`    | `insert`, `upsert` and `delete` run the stage script: `HSET` of the batch and `PEXPIRE` together, and the count of new fields is added to `staged`. A row is a JSON object and a deletion is `TOMBSTONE`, so a later operation on a key replaces the earlier one and adds nothing to the count. `truncate` (`:236-239`) only sets a flag, so it is part of the workload. |
| `StageExpires`                        | `STAGE_TTL_MS` (`:35`)             | Redis removes the stage hash between two batches or before the commit: its TTL ran out, or an eviction policy took it.                                                                                         |
| `Rollback`, `RollbackFails`           | `:248-261`                         | The engine calls `rollback` after a failure or a cancel. `UNLINK stage` runs once, and a failure is a logged warning.                                                                                          |
| `Kill`                                | every step after `Claim`           | `SIGKILL`: no rollback. The stage stays until its TTL. A commit command already sent can still run.                                                                                                            |
| `SendCommit`                          | `:156-169`                         | `commit` sends `EVAL COMMIT` with the transaction id, the claimed version, the staged count, the replace flag, the TTL and the state.                                                                          |
| `ScriptRuns`, `Result`, `Applies`     | `scripts.ts` `COMMIT`              | The script, atomic on the server, in this order: stored `tx` equals this transaction gives `ok`, a version that is not the claimed one gives `conflict`, a wrong `HLEN` gives `stage-lost`, else it promotes the rows, removes the keys and index entries of the tombstones, writes the state and removes the stage. It can run after the writer gave up. |
| `ReplyArrives`                        | `:192-209`                         | The answer reaches the writer. `ok` is success. `conflict` and `stage-lost` remove the stage (`cleaned` says whether the `UNLINK` worked) and fail with `StateConflict` or `StagedRowsExpired`.                  |
| `ConnectionError`, `Resend`           | `:177-188`                         | Any error of the first send: the command possibly ran. The same script is sent once more.                                                                                                                      |
| `GiveUp`                              | `:180-189`                         | A second error, or `conflict` on the resend, fails with `CommitOutcomeUnknown` and removes the stage. If the first send is still on its way, it then answers `stage-lost` and writes nothing.                  |

## Bounds and assumptions

- One table, two writers and two keys. Each writer runs one of eight workloads, as a sequence of operations applied in call order: put `a`, put `b`, replace with no row, replace with put `b`, delete `a`, put then delete `a`, delete then put `b`, put `b` then delete `a`. A delete of a key that is not there is a no-op, which `b` covers on a new table. The table starts new or with one committed row. One TLC run covers every pair of workloads and both starting tables.
- Each writer runs one transaction and sends its commit at most twice, which is what the code does.
- A Lua script is atomic: Redis runs it to its end with no other command between its steps. A server crash in the middle of a script with AOF or replication is outside the model.
- The transaction id is unique. The code draws 48 random bits.
- Expiry of visible rows (`ttlMs`) and the pruning of the index are not modelled: a row that expires breaks none of the five properties.
- The check that a key function of an entry reads only primary-key columns when a delete reaches it (`keyColumnsOnly`) is not modelled: it fails before anything is staged, and `lifecycle.test.ts` covers it. A deletion together with a replace is not a workload, because the engine never sends one.
- Not covered: three or more writers, more than one table per transaction (the code refuses a second `claim`), Redis Cluster, and the encoding of rows and keys.

## Workflow when changing covered code

1. See whether your change touches covered code, committed or not:
   ```sh
   git diff "$(git log -1 --format=%H -- verify/formal/redis-commit .agents/skills/redis-commit-protocol/SKILL.md)" -- packages/redis/src/protocol.ts packages/redis/src/scripts.ts packages/redis/src/names.ts
   ```
2. If you changed the claim, the stage script, the order of the checks in the commit script, the resend, an error branch or `rollback`, change the actions in `RedisCommit.tla` to match. Keep one action for one indivisible step: one Redis command or one script. A broken variant is a branch on `Is("<name>")` in the spec plus an entry in `model.json`.
3. Run both commands above. Both must exit `0`.
4. Tell a bug from a modelling error. `--variant <name>` or a failing baseline prints the shortest path. Walk it against the lines in the mapping.
   - If every step can happen, it is a bug. Reproduce it in `packages/redis/src/interleaving.property.test.ts` (the `intercepting` client holds or fails one command), then fix the code. Never weaken an invariant.
   - If a step cannot happen, tighten that action's guard and name the line that forbids it.
5. Stryker does not mutate string literals, so it does not see the Lua text. `interleaving.property.test.ts`, `lifecycle.test.ts` and `protocol.property.test.ts` are the guard for each script branch: break the branch, see a test fail, restore.
6. Any commit that changes the model or this file moves the sync commit below forward, so commit such a change only after you confirmed that the model describes the covered files at that commit and both commands exit `0`.

## Coverage record

- **Sync commit:** the last commit that changed `verify/formal/redis-commit/` or this file, `git log -1 --format=%H -- verify/formal/redis-commit .agents/skills/redis-commit-protocol/SKILL.md`. It names no SHA, so it survives a squash merge: the merged commit becomes the sync commit.
- **Covered files and functions:**
  - `packages/redis/src/protocol.ts`: `transaction` (`claim`, `truncate`, `write`, `remove`, `writeState`, `commit`, `rollback`), `keyColumnsOnly`, `connection`.
  - `packages/redis/src/scripts.ts`: `STAGE`, `COMMIT`, `TOMBSTONE`.
  - `packages/redis/src/names.ts`: `keyspace` (the state, index and stage keys of one table are distinct from each row key).
- **Replayed against the code at the sync commit, on a real Redis:** the six cases of `interleaving.property.test.ts`, each with a delete of generated keys in the first run, are the paths `ScriptRuns` before `ReplyArrives` of another writer, a lost reply with `Resend`, a failed send with `Resend`, both of those with another writer's commit before the resend, and two failed sends. Each compares the reported outcome, the commands sent and the whole store with the model's answer.
