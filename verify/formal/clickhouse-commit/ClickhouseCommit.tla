---- MODULE ClickhouseCommit ----
EXTENDS Naturals

CONSTANTS Writers, Pick1, Pick2, Pick3, Retries, Crashes, AmbiguousWrites, FailedMoves,
          FailedDrops, Resets, TableDrops, Variant

VARIABLES mk, stg, tx, tgt, rv, chain, limbo, fl, res, w

world == <<mk, stg, tx, tgt, rv, chain, limbo>>

vars == <<mk, stg, tx, tgt, rv, chain, limbo, fl, res, w>>

Is(variant) == Variant = variant

Workloads ==
  <<[rounds |-> 1, kinds |-> <<"append">>],
    [rounds |-> 1, kinds |-> <<"replace">>],
    [rounds |-> 2, kinds |-> <<"append", "append">>],
    [rounds |-> 2, kinds |-> <<"replace", "append">>],
    [rounds |-> 2, kinds |-> <<"append", "noop">>],
    [rounds |-> 1, kinds |-> <<"upsert">>],
    [rounds |-> 1, kinds |-> <<"delete">>],
    [rounds |-> 2, kinds |-> <<"upsert", "delete">>],
    [rounds |-> 2, kinds |-> <<"delete", "upsert">>]>>

Plan == <<Workloads[Pick1], Workloads[Pick2], Workloads[Pick3]>>

Rounds(f) == Plan[f].rounds
Runs == UNION {{10 * f + n : n \in 1..Rounds(f)} : f \in Writers}
Versions == 1..((IF 1 \in Writers THEN Rounds(1) ELSE 0) + (IF 2 \in Writers THEN Rounds(2) ELSE 0)
                + (IF 3 \in Writers THEN Rounds(3) ELSE 0))

NoRun == 0
Absent == [v |-> 0, full |-> FALSE]

Blank ==
  [pc |-> "claim", round |-> 1, base |-> 0, ds |-> {}, dm |-> {}, ap |-> NoRun, ctx |-> "none",
   left |-> 0, thn |-> "none", sw |-> {}]

KindOf(r) == Plan[r \div 10].kinds[r % 10]
Stageful(r) == KindOf(r) # "noop"
Replaces(r) == KindOf(r) = "replace"
Keyed(r) == KindOf(r) \in {"upsert", "delete"}
Erases(r) == KindOf(r) = "delete"
RowsOf(r) == IF Stageful(r) THEN {r} ELSE {}

Kind(f) == Plan[f].kinds[w[f].round]
Me(f) == 10 * f + w[f].round
HasStage(f) == Kind(f) # "noop"

Stage(r) == stg[r].v > 0

OwnsStage(f) == HasStage(f) \/ Stage(Me(f))

Latest ==
  IF \A v \in Versions : mk[v] = NoRun THEN 0
  ELSE CHOOSE v \in Versions : mk[v] # NoRun /\ \A u \in Versions : u > v => mk[u] = NoRun

Newest == IF Latest = 0 THEN NoRun ELSE mk[Latest]

Older == {v \in Versions : mk[v] # NoRun /\ v < Latest}

Unmoved(s) == s # NoRun /\ Stageful(s) /\ Stage(s) /\ (Replaces(s) \/ stg[s].full)

MayCreate(s, older) == Replaces(s) \/ older = {}

Applies(s, older) == Unmoved(s) /\ (tx \/ MayCreate(s, older))

Init ==
  /\ mk = [v \in Versions |-> NoRun]
  /\ stg = [r \in Runs |-> Absent]
  /\ tx = FALSE
  /\ tgt = [r \in Runs |-> 0]
  /\ rv = [r \in Runs |-> 0]
  /\ chain = [n \in Versions |-> NoRun]
  /\ limbo = {}
  /\ fl = [crash |-> Crashes, ambiguous |-> AmbiguousWrites, move |-> FailedMoves,
           drop |-> FailedDrops, reset |-> Resets, table |-> TableDrops]
  /\ res = [r \in Runs |-> "none"]
  /\ w = [f \in Writers |-> Blank]

Begin(f) == "stage"
AfterSettle(f, ds, dm) == IF ds = {} /\ dm = {} THEN Begin(f) ELSE "settle"

In(f, pc) == [Blank EXCEPT !.round = w[f].round, !.pc = pc]
Dead == [Blank EXCEPT !.pc = "dead", !.round = 0]
After(f) ==
  [Blank EXCEPT !.round = w[f].round + 1,
                !.pc = IF w[f].round < Rounds(f) THEN "claim" ELSE "done"]

Moves(f, rec) == /\ w' = [w EXCEPT ![f] = rec]
                 /\ UNCHANGED res

Ends(f, kind) == /\ w' = [w EXCEPT ![f] = After(f)]
                 /\ res' = [res EXCEPT ![Me(f)] = kind]

DropsStageThen(f, kind) == [In(f, "dropThen") EXCEPT !.thn = kind]

MarkerLands(v, run) == mk' = [mk EXCEPT ![v] = run]

ChainLen ==
  IF \A n \in Versions : chain[n] = NoRun THEN 0
  ELSE CHOOSE n \in Versions : chain[n] # NoRun /\ \A m \in Versions : m > n => chain[m] = NoRun

ChainGrows(v, run) == chain' = IF v > Latest THEN [chain EXCEPT ![ChainLen + 1] = run] ELSE chain

TopRv == LET keyed == {r \in Runs : tgt[r] > 0 /\ Keyed(r)} IN
         IF keyed = {} THEN 0 ELSE CHOOSE x \in {rv[r] : r \in keyed} : \A r \in keyed : rv[r] <= x

Crash(f) ==
  /\ fl.crash > 0
  /\ w[f].pc \notin {"done", "dead"}
  /\ fl' = [fl EXCEPT !.crash = @ - 1]
  /\ w' = [w EXCEPT ![f] = Dead]
  /\ UNCHANGED <<world, res>>

Settle(f, base) ==
  LET latest == Latest
      newest == IF latest = 0 THEN NoRun ELSE mk[latest]
      stages == IF latest = 0 THEN {}
                ELSE {r \in Runs : Stage(r)
                                   /\ (Is("settle-drops-stages-above-latest")
                                       \/ stg[r].v <= latest)}
      older == Older
      applies == IF Is("settle-applies-pending-regardless")
                   THEN newest # NoRun /\ Stageful(newest) /\ Stage(newest)
                 ELSE IF Is("settle-applies-emptied-stage")
                   THEN newest # NoRun /\ Stageful(newest) /\ Stage(newest)
                        /\ (tx \/ MayCreate(newest, older))
                 ELSE Applies(newest, older)
  IN Moves(f, [w[f] EXCEPT !.base = IF latest = 0 THEN base ELSE latest, !.ds = stages,
                           !.dm = older,
                           !.pc = IF applies THEN "apCreate" ELSE AfterSettle(f, stages, older),
                           !.ap = IF applies THEN newest ELSE NoRun,
                           !.ctx = IF applies THEN "settle" ELSE "none",
                           !.left = IF applies THEN Retries ELSE 0])

Claim(f) ==
  /\ w[f].pc = "claim"
  /\ IF Latest = 0 /\ ~Is("version-from-marker")
       THEN Moves(f, [w[f] EXCEPT !.pc = "floor"])
       ELSE Settle(f, 0)
  /\ UNCHANGED <<world, fl>>

ReadFloor(f) ==
  /\ w[f].pc = "floor"
  /\ Moves(f, [w[f] EXCEPT !.pc = "relist", !.base = TopRv])
  /\ UNCHANGED <<world, fl>>

Relist(f) ==
  /\ w[f].pc = "relist"
  /\ Settle(f, w[f].base)
  /\ UNCHANGED <<world, fl>>

Healed ==
  IF Applies(Newest, Older)
    THEN IF Replaces(Newest)
           THEN [r \in Runs |-> IF r = Newest /\ stg[Newest].full THEN 1 ELSE 0]
           ELSE [tgt EXCEPT ![Newest] = @ + (IF stg[Newest].full THEN 1 ELSE 0)]
    ELSE tgt

Dropped == fl.table < TableDrops

Reloads == Dropped /\ ~tx /\ ~Applies(Newest, Older)

Reset ==
  /\ fl.reset > 0
  /\ limbo = {}
  /\ \A f \in Writers : w[f].pc \in {"claim", "done", "dead"}
  /\ \A r \in Runs : Healed[r] = tgt[r]
  /\ fl' = [fl EXCEPT !.reset = @ - 1]
  /\ mk' = [v \in Versions |-> NoRun]
  /\ UNCHANGED <<stg, tx, tgt, rv, chain, limbo, res, w>>

Applying(f) == w[f].pc \in {"verify", "apCreate", "apEmpty", "apMove", "apErr", "apDrop"}

DropTable ==
  /\ fl.table > 0
  /\ tx
  /\ \A f \in Writers : ~Applying(f)
  /\ fl' = [fl EXCEPT !.table = @ - 1]
  /\ tx' = FALSE
  /\ tgt' = [r \in Runs |-> 0]
  /\ UNCHANGED <<mk, stg, rv, chain, limbo, res, w>>

DropListedStage(f) ==
  /\ w[f].pc = "settle"
  /\ \E r \in w[f].ds :
       LET rest == w[f].ds \ {r} IN
       /\ stg' = [stg EXCEPT ![r] = Absent]
       /\ Moves(f, [w[f] EXCEPT !.ds = rest, !.pc = AfterSettle(f, rest, w[f].dm)])
  /\ UNCHANGED <<mk, tx, tgt, rv, chain, limbo, fl>>

DropOlderMarker(f) ==
  /\ w[f].pc = "settle"
  /\ (w[f].ds = {} \/ Is("settle-drops-markers-first"))
  /\ \E v \in w[f].dm :
       LET rest == w[f].dm \ {v} IN
       /\ mk' = [mk EXCEPT ![v] = NoRun]
       /\ Moves(f, [w[f] EXCEPT !.dm = rest, !.pc = AfterSettle(f, w[f].ds, rest)])
  /\ UNCHANGED <<stg, tx, tgt, rv, chain, limbo, fl>>

CreateStage(f) ==
  /\ w[f].pc = "stage"
  /\ IF ~HasStage(f)
       THEN /\ stg' = IF tx THEN [stg EXCEPT ![Me(f)] = [v |-> w[f].base + 1, full |-> FALSE]]
                      ELSE stg
            /\ Moves(f, [w[f] EXCEPT !.pc = "cas"])
            /\ UNCHANGED rv
     ELSE IF w[f].base = 0 \/ tx
       THEN /\ stg' = [stg EXCEPT ![Me(f)] = [v |-> w[f].base + 1, full |-> FALSE]]
            /\ rv' = [rv EXCEPT ![Me(f)] = IF Keyed(Me(f)) THEN w[f].base + 1 ELSE 0]
            /\ Moves(f, [w[f] EXCEPT !.pc = IF Kind(f) = "replace" THEN "trunc" ELSE "ins"])
       ELSE /\ UNCHANGED <<stg, rv>>
            /\ Ends(f, "none")
  /\ UNCHANGED <<mk, tx, tgt, chain, limbo, fl>>

TruncateStage(f) ==
  /\ w[f].pc = "trunc"
  /\ Moves(f, [w[f] EXCEPT !.pc = IF Stage(Me(f)) THEN "ins" ELSE "rollback"])
  /\ UNCHANGED <<world, fl>>

RecreateStage(f) ==
  /\ w[f].pc = "trunc"
  /\ stg' = [stg EXCEPT ![Me(f)] = [v |-> w[f].base + 1, full |-> FALSE]]
  /\ Moves(f, [w[f] EXCEPT !.pc = "ins"])
  /\ UNCHANGED <<mk, tx, tgt, rv, chain, limbo, fl>>

InsertRow(f) ==
  /\ w[f].pc = "ins"
  /\ IF Stage(Me(f))
       THEN /\ IF Is("tombstone-not-staged") /\ Erases(Me(f))
                 THEN /\ UNCHANGED <<stg, tx, tgt>>
                 ELSE IF Is("tombstone-written-to-target") /\ Erases(Me(f))
                   THEN /\ tx' = TRUE
                        /\ tgt' = [tgt EXCEPT ![Me(f)] = 1]
                        /\ UNCHANGED stg
                   ELSE /\ stg' = [stg EXCEPT ![Me(f)].full = TRUE]
                        /\ UNCHANGED <<tx, tgt>>
            /\ Moves(f, IF Is("apply-before-cas")
                          THEN [w[f] EXCEPT !.pc = "apCreate", !.ap = Me(f), !.ctx = "early",
                                            !.left = Retries]
                          ELSE [w[f] EXCEPT !.pc = "cas"])
       ELSE /\ UNCHANGED <<stg, tx, tgt>>
            /\ Moves(f, [w[f] EXCEPT !.pc = "rollback"])
  /\ UNCHANGED <<mk, rv, chain, limbo, fl>>

DropOwnStage(f) ==
  /\ w[f].pc = "rollback"
  /\ stg' = [stg EXCEPT ![Me(f)] = Absent]
  /\ Ends(f, "none")
  /\ UNCHANGED <<mk, tx, tgt, rv, chain, limbo, fl>>

AmbiguousEnd(f) ==
  IF Is("ambiguous-reported-as-success") THEN Ends(f, "success")
  ELSE IF Is("drop-stage-after-ambiguous-cas") /\ HasStage(f)
    THEN Moves(f, DropsStageThen(f, "none"))
    ELSE Ends(f, "none")

CreateMarker(f) ==
  /\ w[f].pc = "cas"
  /\ LET v == w[f].base + 1 IN
     IF mk[v] = NoRun
       THEN /\ MarkerLands(v, Me(f))
            /\ ChainGrows(v, Me(f))
            /\ Moves(f, IF Is("skip-verify")
                          THEN IF HasStage(f)
                                 THEN [In(f, "apCreate") EXCEPT !.ap = Me(f), !.ctx = "commit",
                                                                !.left = Retries]
                                 ELSE In(f, "sweep")
                          ELSE [w[f] EXCEPT !.pc = "verify"])
       ELSE /\ UNCHANGED <<mk, chain>>
            /\ IF OwnsStage(f) THEN Moves(f, DropsStageThen(f, "conflict"))
               ELSE Ends(f, "conflict")
  /\ UNCHANGED <<stg, tx, tgt, rv, limbo, fl>>

AmbiguousMarkerLandsNow(f) ==
  /\ w[f].pc = "cas"
  /\ fl.ambiguous > 0
  /\ fl' = [fl EXCEPT !.ambiguous = @ - 1]
  /\ LET v == w[f].base + 1 IN
     IF mk[v] = NoRun
       THEN /\ MarkerLands(v, Me(f))
            /\ ChainGrows(v, Me(f))
       ELSE UNCHANGED <<mk, chain>>
  /\ AmbiguousEnd(f)
  /\ UNCHANGED <<stg, tx, tgt, rv, limbo>>

AmbiguousMarkerLandsLater(f) ==
  /\ w[f].pc = "cas"
  /\ fl.ambiguous > 0
  /\ fl' = [fl EXCEPT !.ambiguous = @ - 1]
  /\ limbo' = limbo \cup {[v |-> w[f].base + 1, run |-> Me(f)]}
  /\ AmbiguousEnd(f)
  /\ UNCHANGED <<mk, stg, tx, tgt, rv, chain>>

AmbiguousMarkerNeverLands(f) ==
  /\ w[f].pc = "cas"
  /\ fl.ambiguous > 0
  /\ fl' = [fl EXCEPT !.ambiguous = @ - 1]
  /\ AmbiguousEnd(f)
  /\ UNCHANGED world

Verify(f) ==
  /\ w[f].pc = "verify"
  /\ LET v == w[f].base + 1
         doomed == {r \in Runs : Stage(r) /\ (r # Me(f) \/ ~HasStage(f))
                                 /\ (Is("commit-sweeps-stages-above-own") \/ stg[r].v <= v)}
         kind == IF Is("verify-conflict-is-definite") THEN "conflict" ELSE "superseded"
     IN IF Latest > v
          THEN IF OwnsStage(f) THEN Moves(f, DropsStageThen(f, kind)) ELSE Ends(f, kind)
          ELSE IF ~HasStage(f)
            THEN Moves(f, [In(f, "sweep") EXCEPT !.sw = doomed])
            ELSE IF Is("apply-before-cas")
              THEN Moves(f, [In(f, "apDrop") EXCEPT !.ap = Me(f), !.ctx = "commit",
                                                    !.sw = doomed])
              ELSE Moves(f, [In(f, "apCreate") EXCEPT !.ap = Me(f), !.ctx = "commit",
                                                      !.left = Retries, !.sw = doomed])
  /\ UNCHANGED <<world, fl>>

SweepStage(f) ==
  /\ w[f].pc = "sweep"
  /\ \E r \in w[f].sw :
       /\ stg' = [stg EXCEPT ![r] = Absent]
       /\ Moves(f, [w[f] EXCEPT !.sw = @ \ {r}])
  /\ UNCHANGED <<mk, tx, tgt, rv, chain, limbo, fl>>

ReportsSuccess(f) ==
  /\ w[f].pc = "sweep"
  /\ w[f].sw = {}
  /\ Ends(f, "success")
  /\ UNCHANGED <<world, fl>>

DropOwnStageThen(f) ==
  /\ w[f].pc = "dropThen"
  /\ stg' = [stg EXCEPT ![Me(f)] = Absent]
  /\ Ends(f, w[f].thn)
  /\ UNCHANGED <<mk, tx, tgt, rv, chain, limbo, fl>>

Applied(f) ==
  IF w[f].ctx = "early"
    THEN [w[f] EXCEPT !.pc = "cas", !.ap = NoRun, !.ctx = "none", !.left = 0]
    ELSE [w[f] EXCEPT !.pc = "apDrop"]

MayCreateTarget(f) ==
  LET s == w[f].ap IN
  \/ tx
  \/ Replaces(s)
  \/ IF w[f].ctx = "settle" THEN w[f].dm = {} ELSE stg[s].v = 1
  \/ w[f].ctx = "settle" /\ Is("settle-applies-pending-regardless")
  \/ w[f].ctx # "settle" /\ Is("commit-creates-table-regardless")

CreateTarget(f) ==
  /\ w[f].pc = "apCreate"
  /\ IF Stage(w[f].ap) /\ MayCreateTarget(f)
       THEN /\ tx' = TRUE
            /\ Moves(f, [w[f] EXCEPT !.pc = IF Is("rebuild-empties-then-replaces")
                                                /\ Replaces(w[f].ap)
                                             THEN "apEmpty" ELSE "apMove"])
       ELSE /\ UNCHANGED tx
            /\ Moves(f, [w[f] EXCEPT !.pc = "apErr"])
  /\ UNCHANGED <<mk, stg, tgt, rv, chain, limbo, fl>>

EmptyTarget(f) ==
  /\ w[f].pc = "apEmpty"
  /\ IF Stage(w[f].ap)
       THEN /\ tgt' = [r \in Runs |-> 0]
            /\ Moves(f, [w[f] EXCEPT !.pc = "apMove"])
       ELSE /\ UNCHANGED tgt
            /\ Moves(f, [w[f] EXCEPT !.pc = "apErr"])
  /\ UNCHANGED <<mk, stg, tx, rv, chain, limbo, fl>>

MoveStage(f) ==
  /\ w[f].pc = "apMove"
  /\ LET s == w[f].ap IN
     IF Stage(s)
       THEN /\ IF Replaces(s)
                 THEN /\ tgt' = [r \in Runs |-> IF r = s /\ stg[s].full THEN 1 ELSE 0]
                      /\ UNCHANGED stg
                 ELSE /\ tgt' = [tgt EXCEPT ![s] = @ + (IF stg[s].full THEN 1 ELSE 0)]
                      /\ stg' = IF Is("copy-instead-of-move") THEN stg
                                ELSE [stg EXCEPT ![s].full = FALSE]
            /\ Moves(f, Applied(f))
       ELSE /\ UNCHANGED <<stg, tgt>>
            /\ Moves(f, [w[f] EXCEPT !.pc = "apErr"])
  /\ UNCHANGED <<mk, tx, rv, chain, limbo, fl>>

MoveStageFails(f) ==
  /\ w[f].pc = "apMove"
  /\ fl.move > 0
  /\ fl' = [fl EXCEPT !.move = @ - 1]
  /\ Moves(f, [w[f] EXCEPT !.pc = "apErr"])
  /\ UNCHANGED world

StillPending(f) ==
  LET s == w[f].ap IN Stage(s) /\ (Replaces(s) \/ stg[s].full)

CheckPending(f) ==
  /\ w[f].pc = "apErr"
  /\ IF ~StillPending(f)
       THEN Moves(f, Applied(f))
       ELSE IF w[f].left > 0
         THEN Moves(f, [w[f] EXCEPT !.pc = "apCreate", !.left = @ - 1])
         ELSE IF w[f].ctx = "commit"
           THEN IF Is("rollback-drops-stage-after-record")
                  THEN Moves(f, DropsStageThen(f, "none"))
                  ELSE Ends(f, "none")
           ELSE IF w[f].ctx = "early"
             THEN Moves(f, In(f, "rollback"))
             ELSE Ends(f, "none")
  /\ UNCHANGED <<world, fl>>

Finished(f) ==
  [w[f] EXCEPT !.ap = NoRun, !.ctx = "none", !.left = 0,
               !.pc = IF w[f].ctx = "settle" THEN AfterSettle(f, w[f].ds, w[f].dm) ELSE "sweep"]

DropAppliedStage(f) ==
  /\ w[f].pc = "apDrop"
  /\ stg' = [stg EXCEPT ![w[f].ap] = Absent]
  /\ Moves(f, Finished(f))
  /\ UNCHANGED <<mk, tx, tgt, rv, chain, limbo, fl>>

DropAppliedStageFails(f) ==
  /\ w[f].pc = "apDrop"
  /\ w[f].ctx = "commit"
  /\ fl.drop > 0
  /\ fl' = [fl EXCEPT !.drop = @ - 1]
  /\ Moves(f, Finished(f))
  /\ UNCHANGED world

LimboLands ==
  \E q \in limbo :
    /\ limbo' = limbo \ {q}
    /\ IF mk[q.v] = NoRun
         THEN /\ MarkerLands(q.v, q.run)
              /\ ChainGrows(q.v, q.run)
         ELSE UNCHANGED <<mk, chain>>
    /\ UNCHANGED <<stg, tx, tgt, rv, fl, res, w>>

LimboNeverLands ==
  \E q \in limbo :
    /\ limbo' = limbo \ {q}
    /\ UNCHANGED <<mk, stg, tx, tgt, rv, chain, fl, res, w>>

AllDone ==
  /\ \A f \in Writers : w[f].pc \in {"done", "dead"}
  /\ limbo = {}
  /\ UNCHANGED vars

Next ==
  \/ \E f \in Writers : Crash(f)
  \/ \E f \in Writers : Claim(f)
  \/ \E f \in Writers : ReadFloor(f)
  \/ \E f \in Writers : Relist(f)
  \/ Reset
  \/ DropTable
  \/ \E f \in Writers : DropListedStage(f)
  \/ \E f \in Writers : DropOlderMarker(f)
  \/ \E f \in Writers : CreateStage(f)
  \/ \E f \in Writers : TruncateStage(f)
  \/ \E f \in Writers : RecreateStage(f)
  \/ \E f \in Writers : InsertRow(f)
  \/ \E f \in Writers : DropOwnStage(f)
  \/ \E f \in Writers : CreateMarker(f)
  \/ \E f \in Writers : AmbiguousMarkerLandsNow(f)
  \/ \E f \in Writers : AmbiguousMarkerLandsLater(f)
  \/ \E f \in Writers : AmbiguousMarkerNeverLands(f)
  \/ \E f \in Writers : Verify(f)
  \/ \E f \in Writers : SweepStage(f)
  \/ \E f \in Writers : ReportsSuccess(f)
  \/ \E f \in Writers : DropOwnStageThen(f)
  \/ \E f \in Writers : CreateTarget(f)
  \/ \E f \in Writers : EmptyTarget(f)
  \/ \E f \in Writers : MoveStage(f)
  \/ \E f \in Writers : MoveStageFails(f)
  \/ \E f \in Writers : CheckPending(f)
  \/ \E f \in Writers : DropAppliedStage(f)
  \/ \E f \in Writers : DropAppliedStageFails(f)
  \/ LimboLands
  \/ LimboNeverLands
  \/ AllDone

Committed == {chain[n] : n \in {m \in Versions : chain[m] # NoRun}}

CommittedRows == UNION {RowsOf(r) : r \in Committed}

SinceReplace ==
  LET swaps == {n \in Versions : chain[n] # NoRun /\ Replaces(chain[n])} IN
  IF swaps = {} THEN 1 ELSE CHOOSE n \in swaps : \A m \in swaps : m <= n

Folded ==
  UNION {RowsOf(chain[n]) : n \in {m \in Versions : m >= SinceReplace /\ chain[m] # NoRun}}

PosOf(r) == IF \E n \in Versions : chain[n] = r THEN CHOOSE n \in Versions : chain[n] = r ELSE 0

Outranks(r, u) == rv[r] > rv[u] \/ (rv[r] = rv[u] /\ PosOf(r) >= PosOf(u))

LiveTop(keyed, Above(_, _)) ==
  LET top == CHOOSE r \in keyed : \A u \in keyed : Above(r, u)
  IN IF keyed = {} THEN {} ELSE IF Erases(top) THEN {} ELSE {top}

ChainNewer(r, u) == PosOf(r) >= PosOf(u)

KeyedLive(S) == LiveTop({r \in S : Keyed(r)}, ChainNewer)

TargetLive(S) == LiveTop({r \in S : Keyed(r)}, Outranks)

Quiescent == limbo = {} /\ \A f \in Writers : w[f].pc \in {"done", "dead"}

InSync == Quiescent /\ ~Reloads

NoUncommittedRowInTarget == \A r \in Runs : tgt[r] > 0 => r \in CommittedRows

NoDuplicateRow == \A r \in Runs : tgt[r] <= 1

SuccessImpliesCommitted == \A r \in Runs : res[r] = "success" => r \in Committed

ConflictImpliesNotCommitted == \A r \in Runs : res[r] = "conflict" => r \notin Committed

QuiescentTargetEqualsChain ==
  InSync => \A r \in Runs : ~Keyed(r) => Healed[r] = IF r \in Folded THEN 1 ELSE 0

QuiescentKeyEqualsChain ==
  InSync => TargetLive({r \in Runs : Healed[r] > 0}) = KeyedLive(Folded)

NoSupersededReportOfCommit == \A r \in Runs : res[r] = "superseded" => r \notin Committed

====
