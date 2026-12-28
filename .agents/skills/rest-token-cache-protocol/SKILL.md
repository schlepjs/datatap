---
name: rest-token-cache-protocol
description: Formally verify the OAuth2 single-flight token cache, interruption, expiry, and 401 discard/retry protocol in packages/rest/src/token-cache.ts and packages/rest/src/client.ts with a TLA+ model checked by TLC. Use whenever changing packages/rest/src/token-cache.ts or the credentialsFor/sendOnce/send 401 token-refresh path in packages/rest/src/client.ts, or when investigating stuck waiters, orphan fetching states, concurrent token fetches, stale 401 discards, or expiry boundary races.
---

# REST token cache protocol verification

`packages/rest` shares one OAuth2 client-credentials token between concurrent page requests. A `Ref` holds the cache (`none`, `fresh` or `fetching`), a `Deferred` hands the result of one fetch to the requests that wait for it, `Effect.uninterruptibleMask` protects the claim of a fetch and the attaching of `onExit(settle)`, a waiter tries again when the fetcher was interrupted, and a 401 discards the token it was sent with and retries once. Unit and property tests sample schedules. This check explores every interleaving of three request fibers.

## Tool choice

A TLA+ specification, `verify/formal/rest-token-cache/RestTokenCache.tla`, checked with TLC. The question is whether steps of several fibers can happen in a bad order, which is what a model checker over a small model of the design answers, and TLA+ with TLC is the usual tool for that. `verify/formal/tlc.mjs` runs it: it uses `java` from the `PATH` when there is one, and otherwise downloads a Temurin JRE, and it downloads a pinned, checksummed `tla2tools.jar`, both into `node_modules/.cache/tlc`. Nothing has to be installed by hand. `model.json` next to the spec lists the invariants, the configurations and the broken variants. TLC checks `MCRestTokenCache.tla`, which adds only the symmetry of the three fibers.

## Properties and harms

1. **SingleFlight**
   - _Property:_ At most one `fetchGrant` call is in flight.
   - _Harm if broken:_ Concurrent requests send duplicate grant requests to the token endpoint, which risks rate limits and racing cache updates.
2. **NoOrphanFetchingState**
   - _Property:_ Whenever the cache is `fetching`, the fiber that claimed the fetch is still claiming, fetching or settling it.
   - _Harm if broken:_ The cache stays `fetching` forever (the race fixed in commit `89614c4`), and every later request of the run blocks.
3. **NoStuckWaiters**
   - _Property:_ Whenever a fiber waits on a `Deferred` that is not completed, the fiber that owns it is still running toward `Deferred.done`.
   - _Harm if broken:_ Requests hang forever after a fetch fails or is interrupted.
4. **NoStaleDiscard**
   - _Property:_ `discardToken` from an earlier 401 never removes a newer token and never clears a fetch in flight.
   - _Harm if broken:_ A late 401 for an old token throws away a fresh token or a running fetch, which causes extra or concurrent fetches.
5. **NoExpiredTokenServedFromCache**
   - _Property:_ A cache hit returns a token whose `expiresAt` is after the time `stepOf` ran with.
   - _Harm if broken:_ Requests reuse a token at or past its expiry and get avoidable 401s.
6. **NoSpuriousWaiterInterrupt**
   - _Property:_ A fiber ends interrupted only when it was interrupted itself.
   - _Harm if broken:_ Aborting one request kills unrelated requests that shared its token fetch.

TLC also checks that no state is stuck (deadlock).

## Run the check

From the repository root:

```sh
node verify/formal/tlc.mjs rest-token-cache
node verify/formal/tlc.mjs rest-token-cache --verify-variants
```

The first prints `PASS [baseline] configs=4 states=125069` and exits `0`, in about 3 s. The second also runs seven broken variants, and each must fail on the invariant it names (about 4 s). `vp run verify:formal` runs the second form for every protocol check. `--variant <name>` runs one variant, and `--list-variants` lists them. A failure prints the invariant, the shortest path as a list of the spec's actions, and the last state.

Read every result with the pstack `/statechart` skill. It shows each violated invariant as its shortest path in plain words, and when the check passes it draws how the system moves between states. `node verify/formal/tlc.mjs --env` prints the environment settings that point `/statechart` at the TLC and Java this repo already has. Give `/statechart` `RestTokenCache.tla`, not the `MC` module: its script cannot read a spec that extends `TLC`. `chart-2.cfg` is a configuration small enough to draw (two fibers, a token that does not expire, no 401), and `cache.view.mjs` labels it as the life of the cache.

| Variant                             | Injected break                                                                                              | Caught as                       |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `interruptible-claim-before-settle` | `Ref.modify` runs outside `uninterruptibleMask`, so a fiber can be interrupted before `onExit(settle)` attaches (the bug before `89614c4`) | `NoOrphanFetchingState`         |
| `skip-deferred-done-on-failure`     | `settle` resets the cache on a failed or interrupted fetch without `Deferred.done`                          | `NoStuckWaiters`                |
| `unconditional-discard`             | `discardToken` clears a `fresh` cache without comparing the token                                           | `NoStaleDiscard`                |
| `discard-during-fetch`              | `discardToken` clears the cache whatever its state                                                          | `NoStaleDiscard`                |
| `no-waiter-retry-on-interrupt`      | A waiter returns the shared exit without looping when it has interrupts                                     | `NoSpuriousWaiterInterrupt`     |
| `allow-concurrent-fetch`            | `stepOf` starts a second fetch instead of waiting when the cache is `fetching`                              | `SingleFlight`                  |
| `inclusive-expiry-check`            | `stepOf` checks `now <= expiresAt` instead of `now < expiresAt`                                             | `NoExpiredTokenServedFromCache` |

## Code-to-model mapping

| Action in `RestTokenCache.tla`                                        | Code                                              | What it models                                                                                                                                                                             |
| --------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Interrupted`                                                         | `token-cache.ts:68-71`, `:89`, `client.ts:255-301` | The fiber is interrupted where it can be: before the mask, while it waits on the `Deferred`, while it sends the request, or before `discardToken`. The cache is not touched.               |
| `UseCachedToken`, `WaitForFetch`, `ClaimFetch`                        | `token-cache.ts:38-48`, `:69-77`                  | One `Ref.modify(cache, stepOf(now, claim))` with the clock value read just before: a hit, a wait on the fetch in flight, or the claim of a new fetch.                                      |
| `AttachSettle`                                                        | the code before `89614c4`                         | Only in `interruptible-claim-before-settle`: the gap between the claim and `onExit(settle)`.                                                                                               |
| `FetchGrantSucceeds`, `FetchGrantFails`, `FetchGrantInterrupted`      | `token-cache.ts:79`, `client.ts:239-245`          | `restore(fetchGrant)`: the grant request, the only interruptible part inside the mask. Every way it ends goes on to `settle`.                                                              |
| `SettleRef`                                                           | `token-cache.ts:50-62`                            | The first step of `settle`: the cache becomes `fresh` with the expiry counted from the time the fetch started, or `none`.                                                                  |
| `SettleDeferred`                                                      | `token-cache.ts:62`, `:81`                        | The second step of `settle`: `Deferred.done` gives the exit to every fiber that waits on it. The fetcher goes on with the token, or ends as failed or interrupted.                         |
| `AwaitReturns`                                                        | `token-cache.ts:89-93`                            | The waiter gets the shared exit: it uses the token, fails with the fetch's error, or loops back to `stepOf` when the exit has interrupts.                                                  |
| `SendReturns`, `SendGets401`                                          | `client.ts:255-301`                               | The API request with the token. A first 401 goes to `discardToken`, anything else ends the request.                                                                                        |
| `DiscardToken`                                                        | `token-cache.ts:97-98`, `client.ts:297-300`       | `Ref.update` clears the cache only when it is `fresh` with the token that was sent, then the request tries once more.                                                                      |
| `Tick`                                                                | `token-cache.ts:69`                               | The clock moves one step, so a token can expire before a read and while a fetch is in flight.                                                                                              |

## Bounds and assumptions

- Three request fibers, each running `RestClient.send` with at most one 401 retry and any number of waiter retries.
- Four configurations: a cold cache with a token lifetime of 1 and the clock from 0 to 2, a warm cache with the same, a cold cache with a lifetime of 0, and a cold cache with a token that does not expire.
- Reading the clock and `Ref.modify` see the same tick: no I/O separates `token-cache.ts:69` and `:73`.
- Effect v4 does what its documentation says: `Ref.modify`, `Ref.update` and `Ref.set` are atomic, nothing interrupts inside `uninterruptibleMask` outside `restore` or inside `onExit`, and an interrupted waiter ends without changing the cache.
- Each successful grant returns a token that no earlier grant returned. If a server issues the same string twice, a late 401 for it does name the cached token.
- Not covered: four or more fibers, the skew arithmetic of `expiryOf` (`token-cache.property.test.ts`), the outer retry schedule, throttling, redirects, credential stripping across origins, decoding the token response, secret redaction, and the `failureOf` hook that fails a 200 response from its body.

## Workflow when changing covered code

1. See whether your change touches covered code, committed or not:
   ```sh
   git diff "$(git log -1 --format=%H -- verify/formal/rest-token-cache .agents/skills/rest-token-cache-protocol/SKILL.md)" -- \
     packages/rest/src/token-cache.ts \
     packages/rest/src/client.ts
   ```
2. If you changed `TokenState`, `stepOf`, `settle`, `accessToken`, `discardToken`, `credentialsFor` or the 401 retry in `send`, change the actions in `verify/formal/rest-token-cache/RestTokenCache.tla` to match. Keep one action for one indivisible step of the code, and keep every point where a fiber can be interrupted. A broken variant is a branch on `Is("<name>")` in the spec plus an entry in `model.json`. If the change removes the code a variant breaks, replace the variant with one that breaks the new code.
3. Run both commands above. Both must exit `0`.
4. Tell a bug from a modeling error. Read the result with `/statechart`, then walk the shortest path against the real lines in the mapping.
   - If every step can happen, it is a bug in the code. Reproduce it as a test in `packages/rest/src/token-cache.property.test.ts`, `client.token-sharing.property.test.ts` or `client.oauth2.test.ts`, then fix the code. Never weaken an invariant to make it pass.
   - If a step cannot happen, the model is too loose. Tighten that step's guard and name the line that forbids it.
5. Any commit that changes the model or this file moves the sync commit below forward, so commit such a change only after you confirmed that the model describes the covered files at that commit and both commands exit `0`. Use `/maintain-formal-verification-skill` after changes that skipped this check.

## Coverage record

- **Sync commit:** the last commit that changed `verify/formal/rest-token-cache/` or this file, `git log -1 --format=%H -- verify/formal/rest-token-cache .agents/skills/rest-token-cache-protocol/SKILL.md`. It names no SHA, so it survives a squash merge: the merged commit becomes the sync commit.
- **Covered files and functions:**
  - `packages/rest/src/token-cache.ts`: `TokenState` (`:8-11`), `Step` (`:13-16`), `expiryOf` (`:26-34`), `stepOf` (`:38-48`), `settle` (`:50-62`), `accessToken` (`:64-95`), `discardToken` (`:97-98`).
  - `packages/rest/src/client.ts`: `credentialsFor` (`:228-248`), `sendOnce` (`:255-288`), `send` (`:290-301`).
