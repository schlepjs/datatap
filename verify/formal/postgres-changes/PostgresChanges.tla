---- MODULE PostgresChanges ----
EXTENDS Naturals

CONSTANTS Runs, Rows, MaxLog, Variant

VARIABLES end, last, slot, copy, cursor, pc, from, stamp, seen, upto, foreignDropped, quietLeftBehind, refused, dropped

vars == <<end, last, slot, copy, cursor, pc, from, stamp, seen, upto, foreignDropped, quietLeftBehind, refused, dropped>>

Is(variant) == Variant = variant

None == "none"
NoCursor == 99
NoSlot == [database |-> None, flushed |-> 0]

\* "follower" and "second" are two runs of the app that follows the table into its own destination.
\* "stray" is a run into another destination through the same slot: a staging copy, or a cache next to the database.
\* "neighbor" is a first run of another app, on another database of the same server, with the same slot name.
DestinationOf(run) == IF run = "stray" THEN "elsewhere" ELSE IF run = "neighbor" THEN "theirs" ELSE "ours"
DatabaseOf(run) == IF run = "neighbor" THEN "crm" ELSE "shop"
Destinations == {"ours", "elsewhere", "theirs"}
\* The user drops the slot by hand only where one run follows the table, so that config shows the path alone.
Alone == Runs = {"follower"}
Unchecked == Is("shared-slot-unchecked") \/ Is("recreated-slot-unchecked")

Max(a, b) == IF a > b THEN a ELSE b

Nothing == [row \in Rows |-> 0]
Newest(positions) == CHOOSE p \in {positions[row] : row \in Rows} : \A row \in Rows : positions[row] <= p

\* end is the position of the last change in the log. last holds, for each row of the table, the position of
\* its last change, which stands for the row's value. A change of another table moves end and leaves last.
Init ==
  /\ end = 0
  /\ last = Nothing
  /\ slot = NoSlot
  /\ copy = [d \in Destinations |-> Nothing]
  /\ cursor = [d \in Destinations |-> NoCursor]
  /\ pc = [r \in Runs |-> "idle"]
  /\ from = [r \in Runs |-> 0]
  /\ stamp = [r \in Runs |-> 0]
  /\ seen = [r \in Runs |-> Nothing]
  /\ upto = [r \in Runs |-> 0]
  /\ foreignDropped = FALSE
  /\ quietLeftBehind = FALSE
  /\ refused = FALSE
  /\ dropped = FALSE

Write(changed) ==
  /\ end < MaxLog
  /\ end' = end + 1
  /\ last' = [row \in Rows |-> IF row \in changed THEN end + 1 ELSE last[row]]
  /\ UNCHANGED <<slot, copy, cursor, pc, from, stamp, seen, upto, foreignDropped, quietLeftBehind, refused, dropped>>

DropSlot ==
  /\ Alone
  /\ ~dropped
  /\ slot # NoSlot
  /\ slot' = NoSlot
  /\ dropped' = TRUE
  /\ UNCHANGED <<end, last, copy, cursor, pc, from, stamp, seen, upto, foreignDropped, quietLeftBehind, refused>>

Forget(r, notes) == [notes EXCEPT ![r] = 0]

Stop(r) ==
  /\ pc' = [pc EXCEPT ![r] = "idle"]
  /\ from' = Forget(r, from)
  /\ stamp' = Forget(r, stamp)
  /\ seen' = [seen EXCEPT ![r] = Nothing]
  /\ upto' = Forget(r, upto)

\* A run reads the stored cursor. With none, or on a full refresh, it copies the table. Otherwise it follows the slot.
Start(r) ==
  /\ pc[r] = "idle"
  /\ \/ /\ pc' = [pc EXCEPT ![r] = "ensure"]
        /\ UNCHANGED from
     \/ /\ r # "neighbor"
        /\ cursor[DestinationOf(r)] # NoCursor
        /\ from' = [from EXCEPT ![r] = cursor[DestinationOf(r)]]
        /\ pc' = [pc EXCEPT ![r] = "advance"]
  /\ UNCHANGED <<end, last, slot, copy, cursor, stamp, seen, upto, foreignDropped, quietLeftBehind, refused, dropped>>

\* A run stops anywhere before its commit: a crash, a failed destination, a cancel.
Crash(r) ==
  /\ pc[r] # "idle"
  /\ Stop(r)
  /\ UNCHANGED <<end, last, slot, copy, cursor, foreignDropped, quietLeftBehind, refused, dropped>>

\* Copy: make sure the slot exists, and take the position the copy is stamped with.
EnsureSlot(r) ==
  /\ pc[r] = "ensure"
  /\ IF slot = NoSlot
       THEN /\ slot' = [database |-> DatabaseOf(r), flushed |-> end]
            /\ stamp' = [stamp EXCEPT ![r] = end]
            /\ pc' = [pc EXCEPT ![r] = "read"]
            /\ UNCHANGED <<from, seen, upto, foreignDropped>>
       ELSE IF slot.database = DatabaseOf(r)
         THEN /\ stamp' = [stamp EXCEPT ![r] = end]
              /\ pc' = [pc EXCEPT ![r] = "read"]
              /\ UNCHANGED <<slot, from, seen, upto, foreignDropped>>
         ELSE IF Is("drop-foreign-slot")
           THEN /\ slot' = [database |-> DatabaseOf(r), flushed |-> end]
                /\ stamp' = [stamp EXCEPT ![r] = end]
                /\ pc' = [pc EXCEPT ![r] = "read"]
                /\ foreignDropped' = TRUE
                /\ UNCHANGED <<from, seen, upto>>
           ELSE /\ Stop(r)
                /\ UNCHANGED <<slot, foreignDropped>>
  /\ UNCHANGED <<end, last, copy, cursor, quietLeftBehind, refused, dropped>>

ReadTable(r) ==
  /\ pc[r] = "read"
  /\ seen' = [seen EXCEPT ![r] = last]
  /\ pc' = [pc EXCEPT ![r] = "commitCopy"]
  /\ UNCHANGED <<end, last, slot, copy, cursor, from, stamp, upto, foreignDropped, quietLeftBehind, refused, dropped>>

\* The copy replaces the table and the stored cursor, whatever they held.
CommitCopy(r) ==
  LET d == DestinationOf(r) IN
  /\ pc[r] = "commitCopy"
  /\ copy' = [copy EXCEPT ![d] = seen[r]]
  /\ cursor' = [cursor EXCEPT ![d] = stamp[r]]
  /\ Stop(r)
  /\ UNCHANGED <<end, last, slot, foreignDropped, quietLeftBehind, refused, dropped>>

Mine(r) == slot # NoSlot /\ slot.database = DatabaseOf(r)

Refuse(r) == Stop(r) /\ refused' = TRUE

\* Follow: the slot moves to the stored cursor when it is behind it, which is the only place a run moves a
\* slot to. A slot that is ahead stays where it is.
AdvanceToCursor(r) ==
  /\ pc[r] = "advance"
  /\ IF ~Mine(r)
       THEN Stop(r) /\ UNCHANGED slot
       ELSE /\ slot' = [slot EXCEPT !.flushed = Max(@, from[r])]
            /\ pc' = [pc EXCEPT ![r] = "end"]
            /\ UNCHANGED <<from, stamp, seen, upto>>
  /\ UNCHANGED <<end, last, copy, cursor, foreignDropped, quietLeftBehind, refused, dropped>>

\* The end of the log is read in a statement of its own, after the slot moved and before the peek.
ReadEnd(r) ==
  /\ pc[r] = "end"
  /\ upto' = [upto EXCEPT ![r] = end]
  /\ pc' = [pc EXCEPT ![r] = "peek"]
  /\ UNCHANGED <<end, last, slot, copy, cursor, from, stamp, seen, foreignDropped, quietLeftBehind, refused, dropped>>

\* The peek returns the rows' changes after the slot. Changes of other tables are not sent. After the peek
\* the run reads the slot: a slot that is not at the stored cursor was moved by someone else, before this run
\* or during it, so the run stops.
Peek(r) ==
  /\ pc[r] = "peek"
  /\ IF ~Mine(r)
       THEN Stop(r) /\ UNCHANGED <<slot, refused>>
       ELSE IF slot.flushed # from[r] /\ ~Unchecked
         THEN Refuse(r) /\ UNCHANGED slot
         ELSE /\ seen' = [seen EXCEPT ![r] = [row \in Rows |-> IF last[row] > slot.flushed THEN last[row] ELSE 0]]
              /\ slot' = IF Is("quiet-slot-advance") /\ Newest(last) <= slot.flushed
                           THEN [slot EXCEPT !.flushed = Max(@, upto[r])]
                           ELSE slot
              /\ pc' = [pc EXCEPT ![r] = "commitChanges"]
              /\ UNCHANGED <<from, stamp, upto, refused>>
  /\ UNCHANGED <<end, last, copy, cursor, foreignDropped, quietLeftBehind, dropped>>

\* The engine moves the cursor only from the cursor this run started at: a commit that finds another cursor
\* writes nothing. A run reaches its last change and the end of the log it read.
CommitChanges(r) ==
  LET d == DestinationOf(r)
      unmarked == Is("no-cursor-mark") \/ Is("quiet-slot-advance")
      reached == IF unmarked THEN Newest(seen[r]) ELSE Max(Newest(seen[r]), upto[r])
      current == cursor[d] = from[r] \/ Is("no-cursor-compare")
  IN
  /\ pc[r] = "commitChanges"
  /\ copy' = [copy EXCEPT ![d] = [row \in Rows |-> IF current /\ seen[r][row] > cursor[d] THEN seen[r][row] ELSE @[row]]]
  /\ cursor' = [cursor EXCEPT ![d] = IF current THEN Max(@, reached) ELSE @]
  /\ quietLeftBehind' = (quietLeftBehind \/ (current /\ ~Is("quiet-slot-advance") /\ seen[r] = Nothing /\ cursor'[d] < upto[r]))
  /\ Stop(r)
  /\ UNCHANGED <<end, last, slot, foreignDropped, refused, dropped>>

Next ==
  \/ \E changed \in SUBSET Rows : Write(changed)
  \/ DropSlot
  \/ \E r \in Runs :
       \/ Start(r)
       \/ Crash(r)
       \/ EnsureSlot(r)
       \/ ReadTable(r)
       \/ CommitCopy(r)
       \/ AdvanceToCursor(r)
       \/ ReadEnd(r)
       \/ Peek(r)
       \/ CommitChanges(r)

Spec == Init /\ [][Next]_vars

\* Each copy that follows the table has every row's last change, or a later run still gets it from the slot,
\* or the next run fails: the slot is gone, belongs to another database, or is ahead of the stored cursor.
NoSilentGap ==
  \A d \in {"ours", "elsewhere"} :
    cursor[d] # NoCursor =>
      \/ slot = NoSlot
      \/ slot.database # "shop"
      \/ slot.flushed > cursor[d]
      \/ \A row \in Rows : copy[d][row] = last[row] \/ last[row] > cursor[d]

\* A run that found nothing for the table leaves the stored cursor at or past the end of the log it read,
\* so the next run moves the slot there and Postgres can remove the log before it.
QuietCursorMoves == ~quietLeftBehind

\* One run at a time, on a slot that nobody dropped, is never refused.
AloneNeverRefused == (Alone /\ ~dropped) => ~refused

\* No run removes a slot that belongs to another database.
NoForeignDrop == ~foreignDropped
====
