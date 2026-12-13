---- MODULE MysqlCommit ----
EXTENDS Naturals

CONSTANTS Runs, Choices, Existing, Variant

VARIABLES cols, data, version, stateTable, expect, deleted, landed, lostUpdate,
          holder, sess, waitFor, txn, pending, stage, net, reply, w

vars == <<cols, data, version, stateTable, expect, deleted, landed, lostUpdate,
          holder, sess, waitFor, txn, pending, stage, net, reply, w>>

stored == <<data, version, expect, deleted, landed, lostUpdate>>

Is(variant) == Variant = variant

Keys == {"a", "b"}
NoTx == 0
OldTx == 9
None == 0
Locks == {"setup", "table"}
Terminal == {"done", "killed"}
NoEffect == [clear |-> FALSE, keys |-> {}, gone |-> {}, state |-> FALSE]
NoStage == [exists |-> FALSE, cols |-> {}, keys |-> {}, gone |-> {}]

Up(k) == [key |-> k, op |-> "up"]
Del(k) == [key |-> k, op |-> "del"]

Workloads ==
  <<[replace |-> FALSE, ops |-> <<Up("a")>>, extraFor |-> {}],
    [replace |-> FALSE, ops |-> <<Up("b")>>, extraFor |-> {}],
    [replace |-> TRUE, ops |-> <<>>, extraFor |-> {}],
    [replace |-> TRUE, ops |-> <<Up("a"), Up("b")>>, extraFor |-> {"b"}],
    [replace |-> FALSE, ops |-> <<Del("a")>>, extraFor |-> {}],
    [replace |-> FALSE, ops |-> <<Up("a"), Del("a")>>, extraFor |-> {}],
    [replace |-> FALSE, ops |-> <<Del("a"), Up("a")>>, extraFor |-> {}]>>

LastOp(ops, k) ==
  LET at == {i \in DOMAIN ops : ops[i].key = k}
  IN IF at = {} THEN "none" ELSE ops[CHOOSE i \in at : \A j \in at : j <= i].op

FinalKeys(ops) == {k \in Keys : LastOp(ops, k) = "up"}
FinalGone(ops) == {k \in Keys : LastOp(ops, k) = "del"}

Fresh(load) ==
  [replace |-> load.replace, ops |-> load.ops, extraFor |-> load.extraFor,
   keys |-> FinalKeys(load.ops), gone |-> FinalGone(load.ops),
   pc |-> "setupWait", claimedVersion |-> 0, changes |-> {}, needs |-> {}, ensured |-> {},
   n |-> 0, cancelled |-> FALSE, ambiguous |-> FALSE, reported |-> "none"]

Init ==
  /\ \E existing \in Existing :
       /\ cols = IF existing THEN {"id"} ELSE {}
       /\ data = [k \in Keys |-> IF existing /\ k = "a" THEN OldTx ELSE NoTx]
       /\ expect = data
       /\ deleted = {}
       /\ version = IF existing THEN 1 ELSE 0
       /\ stateTable = existing
  /\ landed = {}
  /\ lostUpdate = FALSE
  /\ holder = [l \in Locks |-> None]
  /\ sess = [r \in Runs |-> "alive"]
  /\ waitFor = [r \in Runs |-> "setup"]
  /\ txn = [r \in Runs |-> FALSE]
  /\ pending = [r \in Runs |-> NoEffect]
  /\ stage = [r \in Runs |-> NoStage]
  /\ net = {}
  /\ reply = [r \in Runs |-> "none"]
  /\ \E pick \in [Runs -> Choices] :
       /\ \A a, b \in Runs : a < b => pick[a] <= pick[b]
       /\ w = [r \in Runs |-> Fresh(Workloads[pick[r]])]

Merge(rec, changes) == [k \in DOMAIN rec |-> IF k \in DOMAIN changes THEN changes[k] ELSE rec[k]]
Update(r, changes) == w' = [w EXCEPT ![r] = Merge(w[r], changes)]

Release(r) == [l \in Locks |-> IF holder[l] = r THEN None ELSE holder[l]]

Apply(r, eff) ==
  /\ data' = [k \in Keys |-> IF k \in eff.keys THEN r
                             ELSE IF k \in eff.gone \/ eff.clear THEN NoTx ELSE data[k]]
  /\ IF eff.state
       THEN /\ version' = version + 1
            /\ landed' = landed \cup {r}
            /\ lostUpdate' = (lostUpdate \/ w[r].claimedVersion # version)
            /\ expect' = [k \in Keys |-> IF k \in w[r].keys THEN r
                                         ELSE IF k \in w[r].gone \/ w[r].replace THEN NoTx
                                         ELSE expect[k]]
            /\ deleted' = (deleted \ w[r].keys) \cup w[r].gone
       ELSE UNCHANGED <<version, landed, lostUpdate, expect, deleted>>

Exec(r, eff) ==
  IF txn[r]
    THEN /\ pending' = [pending EXCEPT ![r] =
                          [clear |-> @.clear \/ eff.clear,
                           keys |-> IF eff.clear THEN eff.keys
                                    ELSE (@.keys \ eff.gone) \cup eff.keys,
                           gone |-> IF eff.clear THEN eff.gone
                                    ELSE (@.gone \ eff.keys) \cup eff.gone,
                           state |-> @.state \/ eff.state]]
         /\ UNCHANGED stored
    ELSE /\ Apply(r, eff)
         /\ UNCHANGED pending

ImplicitCommit(r) ==
  IF txn[r]
    THEN /\ Apply(r, pending[r])
         /\ txn' = [txn EXCEPT ![r] = FALSE]
         /\ pending' = [pending EXCEPT ![r] = NoEffect]
    ELSE UNCHANGED <<stored, txn, pending>>

Grant(r) ==
  /\ waitFor[r] \in Locks
  /\ holder[waitFor[r]] \in {None, r}
  /\ holder' = [holder EXCEPT ![waitFor[r]] = r]
  /\ waitFor' = [waitFor EXCEPT ![r] = "none"]
  /\ UNCHANGED <<cols, stored, stateTable, sess, txn, pending, stage, net, reply, w>>

SetupGranted(r) ==
  /\ w[r].pc = "setupWait"
  /\ waitFor[r] = "none"
  /\ stateTable' = TRUE
  /\ Update(r, [pc |-> "setupUnlock"])
  /\ UNCHANGED <<cols, stored, holder, sess, waitFor, txn, pending, stage, net, reply>>

SetupUnlock(r) ==
  /\ w[r].pc = "setupUnlock"
  /\ holder' = [holder EXCEPT !["setup"] = None]
  /\ IF Is("no-table-lock")
       THEN /\ Update(r, [pc |-> "claim"])
            /\ UNCHANGED waitFor
       ELSE /\ Update(r, [pc |-> "waitLock"])
            /\ waitFor' = [waitFor EXCEPT ![r] = "table"]
  /\ UNCHANGED <<cols, stored, stateTable, sess, txn, pending, stage, net, reply>>

Claimed(r) ==
  /\ Update(r, [pc |-> "staging", claimedVersion |-> version, changes |-> {"table"},
                needs |-> IF cols = {} THEN {"table"} ELSE {}])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, stage, net, reply>>

Granted(r) ==
  /\ w[r].pc = "waitLock"
  /\ waitFor[r] = "none"
  /\ Claimed(r)

Claim(r) ==
  /\ w[r].pc = "claim"
  /\ Claimed(r)

Cancel(r) ==
  /\ w[r].pc = "waitLock"
  /\ IF Is("no-destroy-on-interrupt")
       THEN /\ Update(r, [pc |-> "closing", cancelled |-> TRUE])
            /\ UNCHANGED sess
       ELSE /\ Update(r, [pc |-> "done", cancelled |-> TRUE, reported |-> "failed"])
            /\ sess' = [sess EXCEPT ![r] = "gone"]
  /\ UNCHANGED <<cols, stored, stateTable, holder, waitFor, txn, pending, stage, net, reply>>

Close(r) ==
  /\ w[r].pc = "closing"
  /\ waitFor[r] = "none"
  /\ Update(r, [pc |-> "done", reported |-> "failed"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, stage, net, reply>>

RecordColumn(r) ==
  /\ w[r].pc = "staging"
  /\ w[r].extraFor # {}
  /\ "extra" \notin w[r].changes
  /\ Update(r, [changes |-> w[r].changes \cup {"extra"},
                needs |-> IF "extra" \in cols THEN w[r].needs ELSE w[r].needs \cup {"extra"}])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, stage, net, reply>>

StageCols(r) == IF "extra" \in w[r].changes THEN {"id", "extra"} ELSE {"id"}

StageNext(r) ==
  /\ w[r].pc = "staging"
  /\ w[r].n + 1 \in DOMAIN w[r].ops
  /\ LET o == w[r].ops[w[r].n + 1]
         up == o.op = "up"
     IN /\ o.key \in w[r].extraFor => "extra" \in w[r].changes
        /\ (stage[r].exists /\ o.key \in w[r].extraFor) => "extra" \in stage[r].cols
        /\ IF Is("no-stage")
             THEN /\ cols # {}
                  /\ Apply(r, [clear |-> FALSE, keys |-> IF up THEN {o.key} ELSE {},
                               gone |-> IF up THEN {} ELSE {o.key}, state |-> FALSE])
                  /\ UNCHANGED stage
             ELSE /\ stage' = [stage EXCEPT ![r] =
                                 [exists |-> TRUE,
                                  cols |-> IF @.exists THEN @.cols ELSE StageCols(r),
                                  keys |-> IF up THEN @.keys \cup {o.key}
                                           ELSE IF Is("delete-keeps-staged-row") THEN @.keys
                                           ELSE @.keys \ {o.key},
                                  gone |-> IF up THEN @.gone \ {o.key} ELSE @.gone \cup {o.key}]]
                  /\ UNCHANGED stored
  /\ Update(r, [n |-> w[r].n + 1])
  /\ UNCHANGED <<cols, stateTable, holder, sess, waitFor, txn, pending, net, reply>>

AlterStage(r) ==
  /\ w[r].pc = "staging"
  /\ stage[r].exists
  /\ "extra" \in w[r].changes
  /\ "extra" \notin stage[r].cols
  /\ \E i \in DOMAIN w[r].ops : i > w[r].n /\ w[r].ops[i].key \in w[r].extraFor
  /\ stage' = [stage EXCEPT ![r].cols = @ \cup {"extra"}]
  /\ ImplicitCommit(r)
  /\ UNCHANGED <<cols, stateTable, holder, sess, waitFor, net, reply, w>>

Staged(r) == w[r].n > 0

Tombstoned(r) == Staged(r) /\ ~w[r].replace

ToMove(r) ==
  IF ~Staged(r) THEN "state"
  ELSE IF Tombstoned(r) /\ ~Is("delete-outside-move") THEN "tombstones"
  ELSE "move"

AfterEnsure(r) ==
  IF Is("ddl-inside-move") THEN ToMove(r)
  ELSE IF Is("delete-outside-move") /\ Tombstoned(r) THEN "tombstones"
  ELSE "start"

ToEnsure(r) == IF w[r].needs = {} THEN AfterEnsure(r) ELSE "ensure"

AfterDelete(r) == IF Is("ddl-inside-move") THEN ToEnsure(r) ELSE ToMove(r)

AfterTombstones(r) == IF Is("delete-outside-move") THEN "start" ELSE "move"

AfterState == IF Is("release-before-commit") THEN "earlyUnlock" ELSE "commit"

BeginCommit(r) ==
  /\ w[r].pc = "staging"
  /\ w[r].n + 1 \notin DOMAIN w[r].ops
  /\ Update(r, [pc |-> IF Is("ddl-inside-move") THEN "start" ELSE ToEnsure(r)])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, stage, net, reply>>

NextChange(r) == IF "table" \in w[r].needs \ w[r].ensured THEN "table" ELSE "extra"

Ensure(r) ==
  /\ w[r].pc = "ensure"
  /\ w[r].needs \ w[r].ensured # {}
  /\ LET c == NextChange(r)
         done == w[r].ensured \cup {c}
     IN /\ IF c = "table" THEN cols = {} ELSE cols # {} /\ "extra" \notin cols
        /\ cols' = cols \cup (IF c = "table" THEN {"id"} ELSE {"extra"})
        /\ ImplicitCommit(r)
        /\ Update(r, [ensured |-> done,
                      pc |-> IF done = w[r].needs THEN AfterEnsure(r) ELSE "ensure"])
  /\ UNCHANGED <<stateTable, holder, sess, waitFor, stage, net, reply>>

Start(r) ==
  /\ w[r].pc = "start"
  /\ txn' = [txn EXCEPT ![r] = TRUE]
  /\ Update(r, [pc |-> IF w[r].replace THEN "delete" ELSE AfterDelete(r)])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, pending, stage, net, reply>>

Delete(r) ==
  /\ w[r].pc = "delete"
  /\ cols # {}
  /\ Exec(r, [clear |-> TRUE, keys |-> {}, gone |-> {}, state |-> FALSE])
  /\ Update(r, [pc |-> AfterDelete(r)])
  /\ UNCHANGED <<cols, stateTable, holder, sess, waitFor, txn, stage, net, reply>>

Tombstones(r) ==
  /\ w[r].pc = "tombstones"
  /\ cols # {}
  /\ Exec(r, [clear |-> FALSE, keys |-> {}, gone |-> stage[r].gone, state |-> FALSE])
  /\ Update(r, [pc |-> AfterTombstones(r)])
  /\ UNCHANGED <<cols, stateTable, holder, sess, waitFor, txn, stage, net, reply>>

Move(r) ==
  /\ w[r].pc = "move"
  /\ cols # {}
  /\ stage[r].cols \subseteq cols
  /\ IF Is("move-keeps-tombstoned")
       THEN Exec(r, [clear |-> FALSE, keys |-> stage[r].keys \cup stage[r].gone,
                     gone |-> {}, state |-> FALSE])
       ELSE Exec(r, [clear |-> FALSE, keys |-> stage[r].keys, gone |-> {}, state |-> FALSE])
  /\ Update(r, [pc |-> "state"])
  /\ UNCHANGED <<cols, stateTable, holder, sess, waitFor, txn, stage, net, reply>>

WriteState(r) ==
  /\ w[r].pc = "state"
  /\ stateTable
  /\ Exec(r, [clear |-> FALSE, keys |-> {}, gone |-> {}, state |-> TRUE])
  /\ Update(r, [pc |-> AfterState])
  /\ UNCHANGED <<cols, stateTable, holder, sess, waitFor, txn, stage, net, reply>>

EarlyUnlock(r) ==
  /\ w[r].pc = "earlyUnlock"
  /\ holder' = Release(r)
  /\ Update(r, [pc |-> "commit"])
  /\ UNCHANGED <<cols, stored, stateTable, sess, waitFor, txn, pending, stage, net, reply>>

SendCommit(r) ==
  /\ w[r].pc = "commit"
  /\ net' = net \cup {r}
  /\ Update(r, [pc |-> "waitCommit"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, stage, reply>>

CommitRuns(r) ==
  /\ r \in net
  /\ net' = net \ {r}
  /\ IF txn[r] THEN Apply(r, pending[r]) ELSE UNCHANGED stored
  /\ txn' = [txn EXCEPT ![r] = FALSE]
  /\ pending' = [pending EXCEPT ![r] = NoEffect]
  /\ reply' = [reply EXCEPT ![r] = "ok"]
  /\ UNCHANGED <<cols, stateTable, holder, sess, waitFor, stage, w>>

ReplyArrives(r) ==
  /\ w[r].pc = "waitCommit"
  /\ reply[r] = "ok"
  /\ Update(r, [pc |-> "dropStage"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, stage, net, reply>>

DropStage(r) ==
  /\ w[r].pc = "dropStage"
  /\ stage' = [stage EXCEPT ![r] = NoStage]
  /\ Update(r, [pc |-> "unlock"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, net, reply>>

Unlock(r) ==
  /\ w[r].pc = "unlock"
  /\ holder' = Release(r)
  /\ Update(r, [pc |-> "done", reported |-> "ok"])
  /\ UNCHANGED <<cols, stored, stateTable, sess, waitFor, txn, pending, stage, net, reply>>

FailPoints == {"staging", "ensure", "start", "delete", "tombstones", "move", "state"}

Fail(r) ==
  /\ w[r].pc \in FailPoints
  /\ Update(r, [pc |-> "rollback"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, stage, net, reply>>

Rollback(r) ==
  /\ w[r].pc = "rollback"
  /\ txn' = [txn EXCEPT ![r] = FALSE]
  /\ pending' = [pending EXCEPT ![r] = NoEffect]
  /\ Update(r, [pc |-> "rollbackDropStage"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, stage, net, reply>>

RollbackDropStage(r) ==
  /\ w[r].pc = "rollbackDropStage"
  /\ stage' = [stage EXCEPT ![r] = NoStage]
  /\ Update(r, [pc |-> "rollbackUnlock"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, sess, waitFor, txn, pending, net, reply>>

RollbackUnlock(r) ==
  /\ w[r].pc = "rollbackUnlock"
  /\ holder' = Release(r)
  /\ Update(r, [pc |-> "done", reported |-> "failed"])
  /\ UNCHANGED <<cols, stored, stateTable, sess, waitFor, txn, pending, stage, net, reply>>

Kill(r) ==
  /\ w[r].pc \notin Terminal
  /\ Update(r, [pc |-> "killed"])
  /\ sess' = [sess EXCEPT ![r] = IF @ = "alive" THEN "gone" ELSE @]
  /\ UNCHANGED <<cols, stored, stateTable, holder, waitFor, txn, pending, stage, net, reply>>

Dropped(r) ==
  IF w[r].pc \in {"dropStage", "unlock"} THEN "ok"
  ELSE IF w[r].pc = "waitCommit" /\ Is("commit-error-ignored") THEN "ok"
  ELSE "failed"

ConnectionDrops(r) ==
  /\ w[r].pc \notin Terminal \cup {"closing"}
  /\ sess[r] = "alive"
  /\ sess' = [sess EXCEPT ![r] = "gone"]
  /\ Update(r, [pc |-> "done", reported |-> Dropped(r), ambiguous |-> w[r].pc = "waitCommit"])
  /\ UNCHANGED <<cols, stored, stateTable, holder, waitFor, txn, pending, stage, net, reply>>

SessionEnds(r) ==
  /\ sess[r] = "gone"
  /\ sess' = [sess EXCEPT ![r] = "ended"]
  /\ holder' = Release(r)
  /\ waitFor' = [waitFor EXCEPT ![r] = "none"]
  /\ txn' = [txn EXCEPT ![r] = FALSE]
  /\ pending' = [pending EXCEPT ![r] = NoEffect]
  /\ stage' = [stage EXCEPT ![r] = NoStage]
  /\ net' = net \ {r}
  /\ UNCHANGED <<cols, stored, stateTable, reply, w>>

AllDone ==
  /\ \A r \in Runs : w[r].pc \in Terminal /\ sess[r] # "gone"
  /\ net = {}
  /\ UNCHANGED vars

Next ==
  \/ \E r \in Runs : Grant(r)
  \/ \E r \in Runs : SetupGranted(r)
  \/ \E r \in Runs : SetupUnlock(r)
  \/ \E r \in Runs : Granted(r)
  \/ \E r \in Runs : Claim(r)
  \/ \E r \in Runs : Cancel(r)
  \/ \E r \in Runs : Close(r)
  \/ \E r \in Runs : RecordColumn(r)
  \/ \E r \in Runs : StageNext(r)
  \/ \E r \in Runs : AlterStage(r)
  \/ \E r \in Runs : BeginCommit(r)
  \/ \E r \in Runs : Ensure(r)
  \/ \E r \in Runs : Start(r)
  \/ \E r \in Runs : Delete(r)
  \/ \E r \in Runs : Tombstones(r)
  \/ \E r \in Runs : Move(r)
  \/ \E r \in Runs : WriteState(r)
  \/ \E r \in Runs : EarlyUnlock(r)
  \/ \E r \in Runs : SendCommit(r)
  \/ \E r \in Runs : CommitRuns(r)
  \/ \E r \in Runs : ReplyArrives(r)
  \/ \E r \in Runs : DropStage(r)
  \/ \E r \in Runs : Unlock(r)
  \/ \E r \in Runs : Fail(r)
  \/ \E r \in Runs : Rollback(r)
  \/ \E r \in Runs : RollbackDropStage(r)
  \/ \E r \in Runs : RollbackUnlock(r)
  \/ \E r \in Runs : Kill(r)
  \/ \E r \in Runs : ConnectionDrops(r)
  \/ \E r \in Runs : SessionEnds(r)
  \/ AllDone

DeletionsWithState ==
  \A k \in Keys :
    /\ k \in deleted => data[k] = NoTx
    /\ k \notin deleted => (data[k] = NoTx => expect[k] = NoTx)

RowsAndStateTogether == data = expect

NoLostUpdate == ~lostUpdate

CancelledWaiterNeverHolds ==
  \A r \in Runs : (w[r].cancelled /\ sess[r] = "alive") => \A l \in Locks : holder[l] # r

HonestOutcome ==
  \A r \in Runs :
    /\ w[r].reported = "ok" => r \in landed
    /\ (w[r].reported = "failed" /\ ~w[r].ambiguous) => r \notin landed

====
