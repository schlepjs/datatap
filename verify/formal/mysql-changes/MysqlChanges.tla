---- MODULE MysqlChanges ----
EXTENDS Naturals

CONSTANTS Runs, MaxLog, Writes, Owner, Variant

\* Owner is what the owner may do: "purge", "reset" or "lose" part of the log, "restart" an unfinished copy with
\* restart: true, or start from a table that another load filled ("loaded").
VARIABLES era, log, engine, executed, purged, lost, table, copy, cursor, progress, run, broken

server == <<era, log, engine, executed, purged, lost, table>>
destination == <<copy, cursor, progress>>
vars == <<era, log, engine, executed, purged, lost, table, copy, cursor, progress, run, broken>>

Is(variant) == Variant = variant

Rows == {"a", "b"}
Gnos == 1..MaxLog
Empty == "empty"

Max(numbers) == CHOOSE n \in numbers : \A other \in numbers : other <= n
Min(numbers) == CHOOSE n \in numbers : \A other \in numbers : n <= other

\* log[g] is the transaction with GTID number g. A server numbers transactions as it writes them to the log, so
\* the number is also the place in the log. RESET BINARY LOGS AND GTIDS starts a new era, which uses the numbers again.
Flushed == {g \in Gnos : log[g] # Empty}
Present == {g \in Flushed : g > purged /\ g \notin lost}
Purged == 1..purged

\* An era and a number give the commit time of a transaction, which is also the value that it writes. No two transactions share one.
TimeOf(g) == era * 10 + g
EraOf(time) == time \div 10
GnoOf(time) == time % 10
\* The value a row has before the log starts. 0 is a row that does not exist.
Old == 9

Prepares == {"xa", "xa-other"}
Outcomes == {"commit", "rollback"}
Puts(write) == CASE write = "put-a" -> {"a"}
                 [] write = "put-b" -> {"b"}
                 [] write = "move" -> {"b"}
                 [] OTHER -> {}
Deletes(write) == CASE write = "delete-a" -> {"a"}
                    [] write = "move" -> {"a"}
                    [] write = "truncate" -> Rows
                    [] OTHER -> {}
PrepareOf(g) == LET before == {p \in 1..g : log[p] \in Prepares} IN IF before = {} THEN 0 ELSE Max(before)
\* The rows whose visible value a transaction changes when it commits.
Changes(g) == IF log[g] = "commit" /\ log[PrepareOf(g)] = "xa" THEN {"a"} ELSE Puts(log[g]) \cup Deletes(log[g])
\* An XA transaction that is prepared and not yet committed or rolled back, or 0.
OpenXa ==
  LET prepare == PrepareOf(MaxLog) IN
  IF prepare # 0 /\ \A g \in Gnos : g > prepare => log[g] \notin Outcomes THEN prepare ELSE 0
\* A transaction holds its rows until the engine commits it. A prepared XA transaction holds them until its outcome.
Held ==
  UNION {Changes(g) : g \in Flushed \ engine}
    \cup (IF OpenXa # 0 /\ log[OpenXa] = "xa" THEN {"a"} ELSE {})

\* A position is the set and the anchor, a transaction of the set with its commit time. The other two are for the
\* properties only: the prepared XA transactions that a copy counted, and whether a run could not compare the anchor.
NoPosition == [set |-> {}, anchor |-> 0, early |-> {}, blind |-> FALSE]
NoProgress == [position |-> NoPosition, by |-> "none"]
Unread == [row \in Rows |-> 0]
Idle ==
  [at |-> "idle", mode |-> "none", from |-> NoPosition, claim |-> NoProgress, until |-> {}, ask |-> 0,
   to |-> NoPosition, keys |-> {}, seen |-> Unread, calm |-> TRUE, capped |-> FALSE]

Init ==
  /\ era = 1
  /\ log = [g \in Gnos |-> Empty]
  /\ engine = {}
  /\ executed = {}
  /\ purged = 0
  /\ lost = {}
  /\ table = [row \in Rows |-> IF row = "a" THEN Old ELSE 0]
  /\ copy \in {Unread} \cup (IF "loaded" \in Owner THEN {[a |-> 0, b |-> Old]} ELSE {})
  /\ cursor = NoPosition
  /\ progress = NoProgress
  /\ run = [r \in Runs |-> Idle]
  /\ broken = {}

\* ---- Writers. One transaction is three steps, and other transactions run between them. ----

Possible(write) ==
  /\ \A row \in Puts(write) \cup Deletes(write) : row \notin Held
  /\ write \in {"delete-a", "move"} => table["a"] # 0
  /\ write \in Prepares => OpenXa = 0
  /\ write = "xa" => "a" \notin Held
  /\ write \in Outcomes => OpenXa # 0 /\ OpenXa \in executed

\* The transaction is in the log, and a dump shows it.
Flush(write) ==
  /\ Flushed # Gnos
  /\ Possible(write)
  /\ log' = [log EXCEPT ![Min(Gnos \ Flushed)] = write]
  /\ UNCHANGED <<era, engine, executed, purged, lost, table, destination, run, broken>>

\* The engine commits it, and a plain read shows its rows.
EngineCommit(g) ==
  /\ g \in Flushed \ engine
  /\ engine' = engine \cup {g}
  /\ table' = [row \in Rows |->
       IF row \in Deletes(log[g]) THEN 0 ELSE IF row \in Changes(g) THEN TimeOf(g) ELSE table[row]]
  /\ UNCHANGED <<era, log, executed, purged, lost, destination, run, broken>>

\* Its GTID joins gtid_executed.
Finish(g) ==
  /\ g \in engine \ executed
  /\ executed' = executed \cup {g}
  /\ UNCHANGED <<era, log, engine, purged, lost, table, destination, run, broken>>

\* ---- The owner of the server. ----

\* A run is calm while the owner leaves the log alone from its first statement on.
Disturb == run' = [r \in Runs |-> [run[r] EXCEPT !.calm = FALSE]]

Purge(upto) ==
  /\ "purge" \in Owner
  /\ upto > purged
  /\ 1..upto \subseteq executed
  /\ purged' = upto
  /\ Disturb
  /\ UNCHANGED <<era, log, engine, executed, lost, table, destination, broken>>

\* RESET BINARY LOGS AND GTIDS. The tables keep their rows, and the numbers start again.
Reset ==
  /\ "reset" \in Owner
  /\ era = 1
  /\ executed = Flushed
  /\ OpenXa = 0
  /\ era' = 2
  /\ log' = [g \in Gnos |-> Empty]
  /\ engine' = {}
  /\ executed' = {}
  /\ purged' = 0
  /\ lost' = {}
  /\ Disturb
  /\ UNCHANGED <<table, destination, broken>>

\* The log lacks a transaction that the server executed and did not purge: a file that someone removed.
Lose(g) ==
  /\ "lose" \in Owner
  /\ lost = {}
  /\ g \in executed
  /\ g > purged
  /\ lost' = {g}
  /\ Disturb
  /\ UNCHANGED <<era, log, engine, executed, purged, table, destination, broken>>

\* ---- A run. ----

Note(words) == broken' = broken \cup words
Set(r, fields) == run' = [run EXCEPT ![r] = fields]

\* A run reads the stored state. A full refresh is a copy that empties the table first and saves no position on its way.
\* With restart: true a run copies again instead of resuming.
Start(r) ==
  LET start(mode, from) ==
        LET fields == [Idle EXCEPT !.mode = mode, !.from = from, !.claim = progress] IN
        Set(r, [fields EXCEPT !.at =
          IF mode = "refresh" /\ Is("position-after-copy") THEN "page-a"
          ELSE IF mode = "follow" /\ Is("rows-before-position") THEN "rows"
          ELSE "check"])
  IN
  /\ run[r].at = "idle"
  /\ \/ start("refresh", NoPosition)
     \/ cursor # NoPosition /\ start("follow", cursor)
     \/ cursor = NoPosition /\ progress = NoProgress /\ start("copy", NoPosition)
     \/ progress # NoProgress /\ start("resume", progress.position)
     \/ "restart" \in Owner /\ progress # NoProgress /\ start("copy", NoPosition)
  /\ UNCHANGED <<server, destination, broken>>

\* A run stops anywhere: a crash, a cancel, a lost connection.
Crash(r) ==
  /\ run[r].at # "idle"
  /\ Set(r, Idle)
  /\ UNCHANGED <<server, destination, broken>>

\* The destination's state knows the table: a load wrote rows to it. Before the first cursor, rows are only added.
KnowsTable == copy # Unread

Begins(this) == this.mode \in {"copy", "refresh"}

\* What gives a run a right to fail: the owner changed the log, the log holds what cannot be followed or nothing to
\* start from, or the owner asked for a copy over the rows of another load.
Cause(r) ==
  LET this == run[r]
      from == this.from
      new == this.until \ from.set
  IN
  \/ ~this.calm
  \/ this.ask \in lost
  \/ Begins(this) /\ this.until \subseteq Purged
  \/ this.at = "checkpoint" /\ Owner \cap {"restart", "loaded"} # {}
  \/ ~Begins(this) /\ (from.blind \/ EraOf(from.anchor) # era \/ ~(Purged \subseteq from.set))
  \/ ~Begins(this) /\ era # 1 /\ ~(from.set \subseteq this.until)
  \/ /\ this.mode = "follow"
     /\ \/ lost \cap new # {}
        \/ \E g \in new \cap Flushed :
             \/ log[g] \in {"truncate", "xa"}
             \/ log[g] = "commit" /\ PrepareOf(g) \in from.early

Fail(r) ==
  /\ Set(r, Idle)
  /\ Note(IF Cause(r) THEN {} ELSE {"needless-fault"})

OpenIn(set) == {g \in set : log[g] \in Prepares}

\* The known gap, listed in docs/cdc-loss-table.md: the numbers started again and cover the position, and MySQL had
\* purged the anchor, so the run has nothing to compare. NoSilentGap says nothing about a copy after such a run.
Blind(from, ask, until) == from.set # {} /\ EraOf(from.anchor) # era /\ from.set \subseteq until /\ ask = 0

\* The first statement of a run reads gtid_executed.
ReadExecuted(r) ==
  LET this == run[r] IN
  /\ this.at = "check"
  /\ Set(r, [this EXCEPT !.at = "purged", !.calm = TRUE, !.until = executed,
       !.to = IF Begins(this) THEN [NoPosition EXCEPT !.set = executed] ELSE this.from])
  /\ UNCHANGED <<server, destination, broken>>

\* The second one reads gtid_purged. The anchor is worth asking for only when the log can still hold it. A copy needs
\* one to start: the newest transaction in the log. One server numbers its transactions in log order.
CheckPurged(r) ==
  LET this == run[r]
      from == this.from
      begins == Begins(this)
      newest == IF ~begins THEN GnoOf(from.anchor) ELSE IF this.until = {} THEN 0 ELSE Max(this.until)
      ask == IF newest \in Purged /\ ~Is("purged-anchor-asked") THEN 0 ELSE newest
      gone == ~begins /\ ~(Purged \subseteq from.set) /\ ~Is("no-purged-check")
      unknown == ~begins /\ ~(from.set \subseteq this.until) /\ ~Is("no-known-check")
      anchorless == begins /\ ask = 0 /\ ~Is("copy-without-anchor")
  IN
  /\ this.at = "purged"
  /\ IF gone \/ unknown \/ anchorless
       THEN Fail(r)
       ELSE /\ Set(r, [this EXCEPT !.at = IF this.mode = "follow" THEN "dump" ELSE "anchor", !.ask = ask,
                 !.to.blind = @ \/ Blind(from, ask, this.until)])
            /\ UNCHANGED broken
  /\ UNCHANGED <<server, destination>>

\* Where a copy that starts goes once it has its position.
AfterPosition(this) == IF this.mode = "refresh" /\ Is("position-after-copy") THEN "commit" ELSE "page-a"

\* A copy that starts reads the commit time of its anchor from the log. A copy that resumes compares it.
FindAnchor(r) ==
  LET this == run[r]
      resumes == this.mode = "resume"
      unchecked == resumes /\ (Is("resume-skips-anchor") \/ Is("no-anchor-check"))
      found == IF resumes THEN this.from.anchor ELSE TimeOf(this.ask)
      next == IF resumes THEN "page-b" ELSE IF Is("no-second-look") THEN AfterPosition(this) ELSE "confirm"
  IN
  /\ this.at = "anchor"
  /\ IF this.ask # 0 /\ ~unchecked /\ (this.ask \notin Present \/ found # TimeOf(this.ask))
       THEN Fail(r)
       ELSE /\ Set(r, [this EXCEPT !.at = next, !.to.anchor = found, !.to.early = IF resumes THEN @ ELSE OpenIn(this.to.set)])
            /\ UNCHANGED broken
  /\ UNCHANGED <<server, destination>>

\* A copy that starts reads gtid_executed again: it must still hold the position, or the server was reset and the
\* anchor can be a transaction that the engine has not committed yet.
Confirm(r) ==
  LET this == run[r] IN
  /\ this.at = "confirm"
  /\ IF this.to.set \subseteq executed /\ Purged \subseteq this.to.set
       THEN Set(r, [this EXCEPT !.at = AfterPosition(this)]) /\ UNCHANGED broken
       ELSE Fail(r)
  /\ UNCHANGED <<server, destination>>

\* A page holds one row, and each page is a statement of its own.
ReadPage(r) ==
  LET this == run[r]
      row == IF this.at = "page-a" THEN "a" ELSE "b"
      next == IF this.at = "page-a" THEN IF this.mode = "copy" THEN "checkpoint" ELSE "page-b"
              ELSE IF this.mode = "refresh" /\ Is("position-after-copy") THEN "check"
              ELSE "commit"
  IN
  /\ this.at \in {"page-a", "page-b"}
  /\ Set(r, [this EXCEPT !.at = next, !.seen[row] = table[row], !.keys = @ \cup {row}])
  /\ UNCHANGED <<server, destination, broken>>

\* A page adds and replaces rows. A row that the source no longer has is not in the page.
Upserted(this) ==
  [row \in Rows |-> IF row \in this.keys /\ this.seen[row] # 0 THEN this.seen[row] ELSE copy[row]]

\* The first page commits with the position to resume from. The engine writes nothing when the stored progress or
\* the stored cursor is not the one the run started from. It fails a copy that starts over the rows of another load,
\* because a copy only adds and replaces.
Checkpoint(r) ==
  LET this == run[r]
      saved == [position |-> this.to, by |-> r]
  IN
  /\ this.at = "checkpoint"
  /\ IF progress = this.claim /\ cursor = NoPosition
       THEN IF KnowsTable /\ ~Is("copy-over-rows")
         THEN Fail(r) /\ UNCHANGED <<copy, progress>>
         ELSE /\ copy' = Upserted(this)
              /\ progress' = saved
              /\ Set(r, [this EXCEPT !.at = "page-b", !.claim = saved, !.keys = {}, !.seen = Unread])
              /\ UNCHANGED broken
       ELSE Set(r, Idle) /\ UNCHANGED <<copy, progress, broken>>
  /\ UNCHANGED <<server, cursor>>

\* The dump, from the stored set without the anchor. A run handles a transaction only when it is in the
\* gtid_executed that the run read, in log order. It stops at the end of `full`, the one that reaches maxChanges, or
\* reads to the end when that is 0. The anchor comes first: no stop counts before it was compared.
Dump(r, full) ==
  LET this == run[r]
      from == this.from
      until == IF Is("dump-end-as-position") THEN Flushed ELSE this.until
      wanted == Present \cap (until \ from.set)
      asked == this.ask # 0 /\ ~Is("no-anchor-check")
      changing == {g \in wanted : Changes(g) # {} \/ log[g] = "xa"}
      capped == full # 0
      stop == IF ~capped THEN MaxLog
              ELSE IF asked /\ full < this.ask /\ ~Is("stop-before-anchor") THEN this.ask
              ELSE full
      handled == {g \in wanted : g <= stop}
      compared == asked /\ ~(capped /\ stop < this.ask)
      reused == compared /\ (this.ask \notin Present \/ from.anchor # TimeOf(this.ask) \/ Is("anchor-not-requested"))
      open == {g \in handled : log[g] \in Prepares /\ \A later \in handled : log[later] \in Outcomes => PrepareOf(later) # g}
      reached == from.set \cup (IF Is("xa-prepare-counted") THEN handled ELSE handled \ open)
      ended == {g \in handled : log[g] \notin Prepares}
      anchor == IF ended = {} THEN from.anchor ELSE TimeOf(Max(ended))
      unreadable == \E g \in handled :
        \/ log[g] = "truncate" /\ ~Is("ddl-ignored")
        \/ log[g] = "xa" /\ ~Is("xa-rows-ignored")
        \/ log[g] = "commit" /\ PrepareOf(g) \notin handled /\ ~Is("xa-commit-ignored")
      incomplete == ~capped /\ ~(until \subseteq reached \cup open) /\ ~Is("no-completeness-check")
      keys == IF Is("ddl-ignored") \/ Is("xa-commit-ignored")
                THEN UNION {Changes(g) : g \in {h \in handled : log[h] \notin {"truncate", "commit"}}}
                ELSE UNION {Changes(g) : g \in handled}
      done == [this EXCEPT
                !.to = [@ EXCEPT !.blind = @ \/ Blind(from, this.ask, this.until), !.set = reached, !.anchor = anchor],
                !.keys = keys, !.capped = capped,
                !.at = IF keys = {} \/ Is("rows-before-position") THEN "commit" ELSE "rows"]
  IN
  /\ this.at = "dump"
  /\ full \in changing \cup {0}
  /\ IF Is("equal-set-skips-dump") /\ from.set = until
       THEN Set(r, [this EXCEPT !.at = "commit"]) /\ UNCHANGED broken
       ELSE IF reused \/ unreadable \/ incomplete
         THEN Fail(r)
         ELSE Set(r, done) /\ UNCHANGED broken
  /\ UNCHANGED <<server, destination>>

\* The current rows of the changed keys, in a statement after the dump.
ReadRows(r) ==
  LET this == run[r] IN
  /\ this.at = "rows"
  /\ Set(r, [this EXCEPT
       !.at = IF Is("rows-before-position") THEN "check" ELSE "commit",
       !.seen = [row \in Rows |-> IF row \in this.keys \/ Is("rows-before-position") THEN table[row] ELSE 0]])
  /\ UNCHANGED <<server, destination, broken>>

SamePosition(left, right) == left.set = right.set /\ left.anchor = right.anchor

\* The last commit of a run: rows and cursor in one transaction. A copy and a full refresh commit only while the
\* stored progress is the one they saw. A later run commits only from the cursor it started at.
Commit(r) ==
  LET this == run[r]
      to == this.to
      follows == this.mode = "follow"
      current == /\ progress = this.claim
                 /\ \/ this.mode = "refresh"
                    \/ follows /\ (SamePosition(cursor, this.from) \/ Is("no-cursor-compare"))
                    \/ ~follows /\ cursor = NoPosition
      rows == CASE this.mode = "refresh" -> this.seen
                [] follows -> [row \in Rows |-> IF row \in this.keys THEN this.seen[row] ELSE copy[row]]
                [] OTHER -> Upserted(this)
      \* A later run gets the row's change. A copy, and a run that stopped at maxChanges, read the log up to a
      \* point only, so they leave it to that run to find a file that someone removed after it.
      toEnd == follows /\ ~this.capped
      follow(row) == \E g \in Flushed \ to.set : row \in Changes(g) /\ g > purged /\ (toEnd => g \notin lost)
      gap == ~to.blind /\ \E row \in Rows : rows[row] # table[row] /\ ~follow(row)
      stuck == follows /\ to.set = this.from.set /\ \E g \in this.until \ to.set : g \notin lost /\ log[g] \notin Prepares
  IN
  /\ this.at = "commit"
  /\ IF current
       THEN /\ copy' = rows
            /\ cursor' = to
            /\ progress' = NoProgress
            /\ Note(IF this.calm THEN (IF gap THEN {"gap"} ELSE {}) \cup (IF stuck THEN {"stuck"} ELSE {}) ELSE {})
       ELSE UNCHANGED <<destination, broken>>
  /\ Set(r, Idle)
  /\ UNCHANGED server

Next ==
  \/ \E write \in Writes : Flush(write)
  \/ \E g \in Gnos : EngineCommit(g) \/ Finish(g) \/ Purge(g) \/ Lose(g)
  \/ Reset
  \/ \E r \in Runs :
       \/ Start(r)
       \/ Crash(r)
       \/ ReadExecuted(r)
       \/ CheckPurged(r)
       \/ FindAnchor(r)
       \/ Confirm(r)
       \/ ReadPage(r)
       \/ Checkpoint(r)
       \/ \E full \in 0..MaxLog : Dump(r, full)
       \/ ReadRows(r)
       \/ Commit(r)

Spec == Init /\ [][Next]_vars

\* A run that ends without a fault, while the owner left the log alone, leaves each row equal to the source, or
\* the log still holds the change for a later run. So once writes stop, a run that ends without a fault and
\* reaches the end leaves the copy equal to the source.
NoSilentGap == "gap" \notin broken

\* A run fails only when the owner changed the log or the log holds a change that cannot be followed.
NoNeedlessFault == "needless-fault" \notin broken

\* A run moves the cursor when the log holds a finished transaction after it.
RunsMakeProgress == "stuck" \notin broken
====
