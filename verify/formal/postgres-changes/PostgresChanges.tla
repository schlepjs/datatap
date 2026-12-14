---- MODULE PostgresChanges ----
EXTENDS Naturals

CONSTANTS Runs, MaxLog, Variant

VARIABLES end, lastRow, slot, copy, cursor, owner, pc, stamp, seen, upto, foreignDropped, quietLeftBehind

vars == <<end, lastRow, slot, copy, cursor, owner, pc, stamp, seen, upto, foreignDropped, quietLeftBehind>>

Is(variant) == Variant = variant

None == "none"
NoCursor == 99
NoSlot == [database |-> None, flushed |-> 0]

\* "follower" and "second" are two runs of the app that follows the table into its own destination.
\* "stray" is a first run into another destination: a manual run, or a second instance with its own database.
\* "neighbor" is a first run of another app, on another database of the same server, with the same slot name.
DestinationOf(run) == IF run = "stray" THEN "elsewhere" ELSE IF run = "neighbor" THEN "theirs" ELSE "ours"
DatabaseOf(run) == IF run = "neighbor" THEN "crm" ELSE "shop"
AlwaysFirstRun(run) == run \in {"stray", "neighbor"}
Destinations == {"ours", "elsewhere", "theirs"}

Max(a, b) == IF a > b THEN a ELSE b
\* end is the position of the last change in the log. The table holds one row, and its value is lastRow,
\* the position of its last change. A change of another table moves end and leaves lastRow.
Init ==
  /\ end = 0
  /\ lastRow = 0
  /\ slot = NoSlot
  /\ copy = [d \in Destinations |-> 0]
  /\ cursor = [d \in Destinations |-> NoCursor]
  /\ owner = [d \in Destinations |-> None]
  /\ pc = [r \in Runs |-> "idle"]
  /\ stamp = [r \in Runs |-> 0]
  /\ seen = [r \in Runs |-> 0]
  /\ upto = [r \in Runs |-> 0]
  /\ foreignDropped = FALSE
  /\ quietLeftBehind = FALSE

Write(kind) ==
  /\ end < MaxLog
  /\ end' = end + 1
  /\ lastRow' = IF kind = "row" THEN end + 1 ELSE lastRow
  /\ UNCHANGED <<slot, copy, cursor, owner, pc, stamp, seen, upto, foreignDropped, quietLeftBehind>>

\* The engine claims the destination table. A later claim fences the earlier run's commits, not its slot calls.
Start(r) ==
  /\ pc[r] = "idle"
  /\ owner' = [owner EXCEPT ![DestinationOf(r)] = r]
  /\ \/ /\ pc' = [pc EXCEPT ![r] = "ensure"]
     \/ /\ ~AlwaysFirstRun(r)
        /\ cursor[DestinationOf(r)] # NoCursor
        /\ pc' = [pc EXCEPT ![r] = "advance"]
  /\ UNCHANGED <<end, lastRow, slot, copy, cursor, stamp, seen, upto, foreignDropped, quietLeftBehind>>

Fail(r) == pc' = [pc EXCEPT ![r] = "idle"]
Forget(r, notes) == [notes EXCEPT ![r] = 0]

\* First run: make sure the slot exists, and take the position the copy is stamped with.
EnsureSlot(r) ==
  /\ pc[r] = "ensure"
  /\ IF slot = NoSlot \/ (slot.database = DatabaseOf(r) /\ Is("recreate-slot"))
       THEN /\ slot' = [database |-> DatabaseOf(r), flushed |-> end]
            /\ stamp' = [stamp EXCEPT ![r] = end]
            /\ pc' = [pc EXCEPT ![r] = "read"]
            /\ UNCHANGED foreignDropped
       ELSE IF slot.database = DatabaseOf(r)
         THEN /\ stamp' = [stamp EXCEPT ![r] = end]
              /\ pc' = [pc EXCEPT ![r] = "read"]
              /\ UNCHANGED <<slot, foreignDropped>>
         ELSE IF Is("drop-foreign-slot")
           THEN /\ slot' = [database |-> DatabaseOf(r), flushed |-> end]
                /\ stamp' = [stamp EXCEPT ![r] = end]
                /\ pc' = [pc EXCEPT ![r] = "read"]
                /\ foreignDropped' = TRUE
           ELSE /\ Fail(r)
                /\ UNCHANGED <<slot, stamp, foreignDropped>>
  /\ UNCHANGED <<end, lastRow, copy, cursor, owner, seen, upto, quietLeftBehind>>

ReadTable(r) ==
  /\ pc[r] = "read"
  /\ seen' = [seen EXCEPT ![r] = lastRow]
  /\ pc' = [pc EXCEPT ![r] = "commitCopy"]
  /\ UNCHANGED <<end, lastRow, slot, copy, cursor, owner, stamp, upto, foreignDropped, quietLeftBehind>>

Commit(r, position) ==
  LET d == DestinationOf(r) IN
  /\ IF owner[d] = r
       THEN /\ copy' = [copy EXCEPT ![d] = seen[r]]
            /\ cursor' = [cursor EXCEPT ![d] = position]
       ELSE UNCHANGED <<copy, cursor>>
  /\ pc' = [pc EXCEPT ![r] = "idle"]
  /\ stamp' = Forget(r, stamp)
  /\ seen' = Forget(r, seen)
  /\ upto' = Forget(r, upto)
  /\ UNCHANGED <<end, lastRow, slot, owner, foreignDropped, quietLeftBehind>>

CommitCopy(r) == pc[r] = "commitCopy" /\ Commit(r, stamp[r])

Mine(r) == slot # NoSlot /\ slot.database = DatabaseOf(r)

\* Later run: move the slot up to the stored cursor, and note the end of the log before the peek.
AdvanceToCursor(r) ==
  /\ pc[r] = "advance"
  /\ IF Mine(r)
       THEN /\ slot' = [slot EXCEPT !.flushed = Max(@, cursor[DestinationOf(r)])]
            /\ upto' = [upto EXCEPT ![r] = end]
            /\ pc' = [pc EXCEPT ![r] = "peek"]
       ELSE Fail(r) /\ UNCHANGED <<slot, upto>>
  /\ UNCHANGED <<end, lastRow, copy, cursor, owner, stamp, seen, foreignDropped, quietLeftBehind>>

\* The peek returns the row's changes after the slot. Changes of other tables are not sent.
Peek(r) ==
  /\ pc[r] = "peek"
  /\ IF ~Mine(r)
       THEN Fail(r) /\ UNCHANGED <<slot, seen, quietLeftBehind>>
       ELSE IF lastRow > slot.flushed
         THEN /\ seen' = [seen EXCEPT ![r] = lastRow]
              /\ pc' = [pc EXCEPT ![r] = "commitChanges"]
              /\ UNCHANGED <<slot, quietLeftBehind>>
         ELSE /\ slot' = IF Is("no-quiet-advance") THEN slot ELSE [slot EXCEPT !.flushed = Max(@, upto[r])]
              /\ quietLeftBehind' = (quietLeftBehind \/ slot'.flushed < upto[r])
              /\ pc' = [pc EXCEPT ![r] = "idle"]
              /\ UNCHANGED seen
  /\ UNCHANGED <<end, lastRow, copy, cursor, owner, stamp, upto, foreignDropped>>

CommitChanges(r) == pc[r] = "commitChanges" /\ Commit(r, seen[r])

Next ==
  \/ Write("row")
  \/ Write("other")
  \/ \E r \in Runs :
       \/ Start(r)
       \/ EnsureSlot(r)
       \/ ReadTable(r)
       \/ CommitCopy(r)
       \/ AdvanceToCursor(r)
       \/ Peek(r)
       \/ CommitChanges(r)

Spec == Init /\ [][Next]_vars

\* The copy of the app that follows the table has the row's last change, or a later run still gets it from the slot.
\* A missing slot or another database's slot fails the next run with an error, which is not a silent gap.
NoSilentGap ==
  cursor["ours"] # NoCursor =>
    \/ slot = NoSlot
    \/ slot.database # "shop"
    \/ copy["ours"] = lastRow
    \/ lastRow > Max(slot.flushed, cursor["ours"])

\* A run that found nothing for the table leaves the slot at or past the end of the log it started from.
QuietSlotMoves == ~quietLeftBehind

\* No run removes a slot that belongs to another database.
NoForeignDrop == ~foreignDropped
====
