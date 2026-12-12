---- MODULE EngineLoad ----
EXTENDS Naturals

CONSTANTS Runs, FullRefreshRuns, RestartRuns, Segments, Order, Shape, TableDrops, StateDrops, Variant

VARIABLES rows, cursor, progress, lock, pc, outcome, expect, at, start, high, buf, wipe, pending, stale,
          unreported, selfTakeover,
          table, schema, drops, plan, dep, vouch, seed, lastv, cont

vars == <<rows, cursor, progress, lock, pc, outcome, expect, at, start, high, buf, wipe, pending, stale,
          unreported, selfTakeover,
          table, schema, drops, plan, dep, vouch, seed, lastv, cont>>

hint == <<seed, lastv, dep, vouch>>
reconciled == <<table, schema, plan, cont>>

Seg == 1..Segments
Is(variant) == Variant = variant
NoCursor == <<0, {}>>
Unset == <<0, {0}>>
None == <<0, 0, NoCursor>>

Value(s) ==
  CASE Order = "sorted" -> s
    [] Order = "shared" -> IF s = 1 THEN 1 ELSE 2
    [] Order = "unsorted" -> IF s = 2 THEN 1 ELSE 2

Merging == Shape # "plain"

IsDel(s) == (Shape = "delete" /\ s = 3) \/ (Shape = "recreate" /\ s = 2)

KeyOf(s) ==
  IF Shape = "delete" /\ s = 3 THEN 1
  ELSE IF Shape = "recreate" /\ s >= 2 THEN 1
  ELSE s

ModeOf(r) ==
  IF r \in FullRefreshRuns THEN "fullRefresh" ELSE IF r \in RestartRuns THEN "restart" ELSE "normal"

Init ==
  /\ rows = [s \in Seg |-> 0]
  /\ cursor = NoCursor
  /\ progress = None
  /\ lock = 0
  /\ pc = [r \in Runs |-> "start"]
  /\ outcome = [r \in Runs |-> "none"]
  /\ expect = [r \in Runs |-> None]
  /\ at = [r \in Runs |-> 0]
  /\ start = [r \in Runs |-> Unset]
  /\ high = [r \in Runs |-> NoCursor]
  /\ buf = [r \in Runs |-> {}]
  /\ wipe = [r \in Runs |-> FALSE]
  /\ pending = [r \in Runs |-> "none"]
  /\ stale = [r \in Runs |-> FALSE]
  /\ unreported = [r \in Runs |-> 0]
  /\ selfTakeover = [r \in Runs |-> FALSE]
  /\ table = "absent"
  /\ schema = FALSE
  /\ drops = <<0, 0>>
  /\ plan = [r \in Runs |-> "none"]
  /\ dep = [r \in Runs |-> FALSE]
  /\ vouch = [r \in Runs |-> FALSE]
  /\ seed = [r \in Runs |-> NoCursor]
  /\ lastv = [r \in Runs |-> 0]
  /\ cont = [r \in Runs |-> FALSE]

HasRows == \E s \in Seg : rows[s] > 0

Recreating == schema /\ table = "absent"

ClaimPlan ==
  IF Is("trust-the-state") THEN "sync"
  ELSE IF table = "absent" THEN (IF schema THEN "recreate" ELSE "create")
  ELSE IF schema THEN "sync"
  ELSE IF HasRows /\ ~Is("skip-foreign-check") THEN "fail"
  ELSE "adopt"

ChangedUnderneath(r) ==
  /\ ~Is("skip-agreement-check")
  /\ dep[r] \/ cont[r]
  /\ ClaimPlan \in {"create", "adopt", "recreate"}
  /\ schema \/ vouch[r]

ReadState(r) ==
  /\ pc[r] = "start"
  /\ pc' = [pc EXCEPT ![r] = "idle"]
  /\ expect' = [expect EXCEPT ![r] = progress]
  /\ LET gone == Recreating /\ ~Is("trust-the-state")
         resumes == ModeOf(r) = "normal" /\ ~gone /\ progress[2] > 0
         lastvalue == IF ModeOf(r) = "fullRefresh" \/ gone THEN 0 ELSE cursor[1] IN
     /\ at' = [at EXCEPT ![r] = IF resumes THEN progress[2] ELSE 0]
     /\ seed' = [seed EXCEPT ![r] = IF gone THEN NoCursor ELSE progress[3]]
     /\ lastv' = [lastv EXCEPT ![r] = lastvalue]
     /\ dep' = [dep EXCEPT ![r] = resumes \/ lastvalue > 0]
     /\ vouch' = [vouch EXCEPT ![r] = schema]
  /\ stale' = [stale EXCEPT ![r] = FALSE]
  /\ UNCHANGED <<rows, cursor, progress, lock, outcome, start, high, buf, wipe, pending, unreported,
                 selfTakeover, table, schema, drops, plan, cont>>

SameProgress(left, right) ==
  left[1] = right[1] /\ (Is("compare-load-id-only") \/ left[2] = right[2])

Tracker(r) ==
  LET stored == IF ModeOf(r) = "fullRefresh" \/ ClaimPlan = "recreate" THEN NoCursor ELSE cursor
      resumed == IF ModeOf(r) = "normal" /\ ~Is("resume-forgets-high") THEN seed[r] ELSE NoCursor IN
  IF start[r] # Unset THEN <<start[r], high[r]>>
  ELSE <<stored, IF resumed # NoCursor THEN resumed ELSE stored>>

Owns(r) == Is("skip-ownership-check") \/ SameProgress(progress, expect[r])

ClaimTable(r) ==
  /\ pc[r] = "idle"
  /\ lock = 0
  /\ Owns(r)
  /\ ClaimPlan # "fail"
  /\ ~ChangedUnderneath(r)
  /\ lock' = r
  /\ pc' = [pc EXCEPT ![r] = "open"]
  /\ start' = [start EXCEPT ![r] = Tracker(r)[1]]
  /\ high' = [high EXCEPT ![r] = Tracker(r)[2]]
  /\ wipe' = [wipe EXCEPT ![r] = ModeOf(r) = "fullRefresh"]
  /\ pending' = [pending EXCEPT ![r] = "none"]
  /\ plan' = [plan EXCEPT ![r] = ClaimPlan]
  /\ UNCHANGED <<rows, cursor, progress, outcome, expect, at, buf, stale, unreported, selfTakeover,
                 table, schema, drops, hint, cont>>

ClaimStops(r) ==
  /\ pc[r] = "idle"
  /\ lock = 0
  /\ Owns(r)
  /\ ClaimPlan = "fail" \/ ChangedUnderneath(r)
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ outcome' = [outcome EXCEPT ![r] = "failed"]
  /\ UNCHANGED <<rows, cursor, progress, lock, expect, at, start, high, buf, wipe, pending, stale,
                 unreported, selfTakeover, table, schema, drops, plan, hint, cont>>

TakenOver(r) ==
  /\ pc[r] = "idle"
  /\ lock = 0
  /\ ~Owns(r)
  /\ IF Is("continue-after-takeover")
       THEN /\ expect' = [expect EXCEPT ![r] = progress]
            /\ seed' = [seed EXCEPT ![r] = progress[3]]
            /\ UNCHANGED <<pc, outcome, selfTakeover>>
       ELSE /\ pc' = [pc EXCEPT ![r] = "done"]
            /\ outcome' = [outcome EXCEPT ![r] = "partial"]
            /\ selfTakeover' = [selfTakeover EXCEPT ![r] = ~stale[r]]
            /\ UNCHANGED <<expect, seed>>
  /\ UNCHANGED <<rows, cursor, progress, lock, at, start, high, buf, wipe, pending, stale, unreported,
                 table, schema, drops, plan, lastv, dep, vouch, cont>>

Skips(r, s) ==
  Value(s) < start[r][1] \/ (Value(s) = start[r][1] /\ s \in start[r][2] /\ ~Is("ignore-boundary-keys"))

Raised(mark, s) ==
  IF Value(s) > mark[1] \/ Is("cursor-is-last-value") THEN <<Value(s), {s}>>
  ELSE IF Value(s) = mark[1] THEN <<mark[1], mark[2] \union {s}>>
  ELSE mark

Passes(r, s) == Value(s) >= lastv[r] /\ ~Skips(r, s)

WriteBatch(r) ==
  /\ pc[r] = "open"
  /\ at[r] < Segments
  /\ at' = [at EXCEPT ![r] = at[r] + 1]
  /\ buf' = [buf EXCEPT ![r] = IF Passes(r, at[r] + 1) THEN buf[r] \union {at[r] + 1} ELSE buf[r]]
  /\ high' = [high EXCEPT ![r] = IF Passes(r, at[r] + 1) THEN Raised(high[r], at[r] + 1) ELSE high[r]]
  /\ pending' = [pending EXCEPT ![r] = IF at[r] + 1 < Segments THEN "position" ELSE "none"]
  /\ UNCHANGED <<rows, cursor, progress, lock, pc, outcome, expect, start, wipe, stale, unreported,
                 selfTakeover, table, schema, drops, plan, hint, cont>>

Checkpoint(r) ==
  /\ pc[r] = "open"
  /\ pending[r] = "position"
  /\ ModeOf(r) # "fullRefresh"
  /\ pc' = [pc EXCEPT ![r] = "committing"]
  /\ pending' = [pending EXCEPT ![r] = "checkpoint"]
  /\ at' = [at EXCEPT ![r] = IF Is("drop-rest-of-chunk") THEN at[r] + 1 ELSE at[r]]
  /\ progress' = progress
  /\ UNCHANGED <<rows, cursor, lock, outcome, expect, start, high, buf, wipe, stale, unreported,
                 selfTakeover, table, schema, drops, plan, hint, cont>>

StreamEnds(r) ==
  /\ pc[r] = "open"
  /\ at[r] = Segments
  /\ pc' = [pc EXCEPT ![r] = "committing"]
  /\ pending' = [pending EXCEPT ![r] = "complete"]
  /\ UNCHANGED <<rows, cursor, progress, lock, outcome, expect, at, start, high, buf, wipe, stale,
                 unreported, selfTakeover, table, schema, drops, plan, hint, cont>>

Hits(r, k) == {s \in buf[r] : KeyOf(s) = k}

LastOf(hits) == CHOOSE s \in hits : \A t \in hits : t <= s

Applied(r, k) ==
  LET hits == Hits(r, k)
      dels == {s \in hits : IsDel(s)}
      deciding == IF Is("deletes-after-upserts") /\ dels # {} THEN LastOf(dels) ELSE LastOf(hits) IN
  IF Is("drop-deletes") /\ IsDel(deciding) THEN IF wipe[r] THEN 0 ELSE rows[k]
  ELSE IF IsDel(deciding) THEN 0 ELSE 1

Written(r) ==
  [k \in Seg |->
    IF Merging /\ Hits(r, k) # {} THEN Applied(r, k)
    ELSE (IF wipe[r] THEN 0 ELSE rows[k]) + (IF ~Merging /\ k \in buf[r] THEN 1 ELSE 0)]

Position(r) == IF Is("drop-rest-of-chunk") THEN at[r] - 1 ELSE at[r]

StateLands(r) ==
  /\ IF pending[r] = "complete"
       THEN cursor' = high[r] /\ progress' = None
       ELSE /\ cursor' = IF plan[r] = "recreate" THEN NoCursor ELSE cursor
            /\ progress' = <<r, Position(r), high[r]>>
  /\ schema' = IF buf[r] # {} THEN TRUE ELSE IF plan[r] = "recreate" THEN FALSE ELSE schema
  /\ table' = IF buf[r] # {} THEN "present" ELSE table
  /\ lock' = 0
  /\ buf' = [buf EXCEPT ![r] = {}]
  /\ wipe' = [wipe EXCEPT ![r] = FALSE]
  /\ stale' = [x \in Runs |-> x # r]

Commit(r) ==
  /\ \/ pc[r] = "committing" /\ ~Is("state-in-separate-transaction") /\ rows' = Written(r)
     \/ pc[r] = "committingState" /\ rows' = rows
  /\ StateLands(r)
  /\ IF pending[r] = "complete"
       THEN /\ pc' = [pc EXCEPT ![r] = "done"]
            /\ outcome' = [outcome EXCEPT ![r] = "loaded"]
            /\ expect' = expect
       ELSE /\ pc' = [pc EXCEPT ![r] = "checkpointed"]
            /\ outcome' = outcome
            /\ expect' = IF Is("stale-carry-progress") THEN expect
                         ELSE [expect EXCEPT ![r] = <<r, Position(r), high[r]>>]
  /\ UNCHANGED <<at, start, high, pending, unreported, selfTakeover, drops, plan, hint, cont>>

CommitRows(r) ==
  /\ Is("state-in-separate-transaction")
  /\ pc[r] = "committing"
  /\ rows' = Written(r)
  /\ pc' = [pc EXCEPT ![r] = "committingState"]
  /\ buf' = [buf EXCEPT ![r] = {}]
  /\ wipe' = [wipe EXCEPT ![r] = FALSE]
  /\ table' = IF buf[r] # {} THEN "present" ELSE table
  /\ schema' = IF buf[r] # {} THEN TRUE ELSE schema
  /\ plan' = [plan EXCEPT ![r] = "sync"]
  /\ UNCHANGED <<cursor, progress, lock, outcome, expect, at, start, high, pending, stale, unreported,
                 selfTakeover, drops, hint, cont>>

CancelWinsRaceWhileCommitLands(r) ==
  /\ Is("race-commit-with-cancel")
  /\ pc[r] = "committing"
  /\ rows' = Written(r)
  /\ StateLands(r)
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ outcome' = [outcome EXCEPT ![r] = "failed"]
  /\ unreported' = [unreported EXCEPT ![r] = IF buf[r] = {} THEN 0 ELSE 1]
  /\ UNCHANGED <<expect, at, start, high, pending, selfTakeover, drops, plan, hint, cont>>

CommitLandsButReportsFailure(r) ==
  /\ pc[r] = "committing"
  /\ ~Is("state-in-separate-transaction")
  /\ rows' = Written(r)
  /\ StateLands(r)
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ outcome' = [outcome EXCEPT ![r] = "failed"]
  /\ UNCHANGED <<expect, at, start, high, pending, unreported, selfTakeover, drops, plan, hint, cont>>

Fails(r) ==
  /\ pc[r] \in {"idle", "open", "committing", "committingState", "checkpointed"}
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ outcome' = [outcome EXCEPT ![r] = "failed"]
  /\ lock' = IF lock = r THEN 0 ELSE lock
  /\ buf' = [buf EXCEPT ![r] = {}]
  /\ wipe' = [wipe EXCEPT ![r] = FALSE]
  /\ UNCHANGED <<rows, cursor, progress, expect, at, start, high, pending, stale, unreported, selfTakeover,
                 table, schema, drops, plan, hint, cont>>

NextTransaction(r) ==
  /\ pc[r] = "checkpointed"
  /\ pc' = [pc EXCEPT ![r] = "idle"]
  /\ cont' = [cont EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<rows, cursor, progress, lock, outcome, expect, at, start, high, buf, wipe, pending, stale,
                 unreported, selfTakeover, table, schema, drops, plan, hint>>

OutOfTime(r) ==
  /\ pc[r] = "checkpointed"
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ outcome' = [outcome EXCEPT ![r] = "partial"]
  /\ UNCHANGED <<rows, cursor, progress, lock, expect, at, start, high, buf, wipe, pending, stale,
                 unreported, selfTakeover, table, schema, drops, plan, hint, cont>>

DropTable ==
  /\ lock = 0
  /\ table = "present"
  /\ drops[1] < TableDrops
  /\ table' = "absent"
  /\ rows' = [s \in Seg |-> 0]
  /\ drops' = <<drops[1] + 1, drops[2]>>
  /\ UNCHANGED <<cursor, progress, lock, pc, outcome, expect, at, start, high, buf, wipe, pending, stale,
                 unreported, selfTakeover, schema, plan, hint, cont>>

DropState ==
  /\ lock = 0
  /\ schema \/ cursor # NoCursor \/ progress # None
  /\ drops[2] < StateDrops
  /\ schema' = FALSE
  /\ cursor' = NoCursor
  /\ progress' = None
  /\ stale' = [r \in Runs |-> TRUE]
  /\ drops' = <<drops[1], drops[2] + 1>>
  /\ UNCHANGED <<rows, lock, pc, outcome, expect, at, start, high, buf, wipe, pending, unreported,
                 selfTakeover, table, plan, hint, cont>>

AllDone == (\A r \in Runs : pc[r] = "done") /\ UNCHANGED vars

Next ==
  \/ \E r \in Runs : ReadState(r)
  \/ \E r \in Runs : ClaimTable(r)
  \/ \E r \in Runs : ClaimStops(r)
  \/ \E r \in Runs : TakenOver(r)
  \/ \E r \in Runs : WriteBatch(r)
  \/ \E r \in Runs : Checkpoint(r)
  \/ \E r \in Runs : StreamEnds(r)
  \/ \E r \in Runs : Commit(r)
  \/ \E r \in Runs : CommitRows(r)
  \/ \E r \in Runs : CancelWinsRaceWhileCommitLands(r)
  \/ \E r \in Runs : CommitLandsButReportsFailure(r)
  \/ \E r \in Runs : Fails(r)
  \/ \E r \in Runs : NextTransaction(r)
  \/ \E r \in Runs : OutOfTime(r)
  \/ DropTable
  \/ DropState
  \/ AllDone

Covered(s) ==
  \/ s <= progress[2]
  \/ Value(s) < cursor[1]
  \/ Value(s) = cursor[1] /\ s \in cursor[2]

Superseded(s) == \E d \in Seg : d > s /\ KeyOf(d) = KeyOf(s) /\ Covered(d)

NoRowMissing == table = "present" => \A s \in Seg : Covered(s) /\ ~IsDel(s) /\ ~Superseded(s) => rows[KeyOf(s)] >= 1

DeletionApplied == RestartRuns # {} \/ \A d \in Seg : IsDel(d) /\ Covered(d) /\ ~Superseded(d) => rows[KeyOf(d)] = 0

NoRowLoadedTwice == RestartRuns # {} \/ \A s \in Seg : rows[s] <= 1

TakeoverOnlyByOthers == \A r \in Runs : ~selfTakeover[r]

OutcomeMatchesStore == \A r \in Runs : pc[r] = "done" => unreported[r] = 0

LockReleased == lock = 0 \/ pc[lock] \in {"open", "committing", "committingState"}

NoWriteOverUnownedRows == lock = 0 \/ ~(~schema /\ HasRows)

NoCursorRowsInRecreatedTable ==
  \A r \in Runs : lock = r =>
    ~((dep[r] \/ cont[r]) /\ plan[r] \in {"create", "adopt", "recreate"} /\ (schema \/ vouch[r]))

ChartBound == \A r \in Runs : r # 1 => outcome[r] # "failed"

====
