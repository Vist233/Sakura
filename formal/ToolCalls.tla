------------------------------ MODULE ToolCalls ------------------------------
(* The tool calls of one assistant message, run one at a time, with a cancel
   and a crash (then resume) possible at any step. Maps to
   packages/kernel/src/loop.ts:
     Begin       executeCall up to toolBefore; tool_started appended first
                 for a replay "never" effectful tool
     Start       the base function passes its aborted check, tool.execute runs
     Effect      the tool's effect happens (twice if next is not memoized)
     Finish      finishCall appends the result
     AbortReturn untilAborted returns ABORTED: "cancelled" before the tool
                 started, "interrupted" after; a running tool may still
                 finish (Orphan)
     Crash       the process dies: the log stays, running tools die
     Recover     recover: a replay "never" call that was started gets the
                 "interrupted" result, the others run again
   c1 is replay "never" and effectful; c2 may be replayed.
   Constants: StartedFirst (tool_started before the effect, code today),
   Memoized (a wrapper's second next does not run the tool again),
   StartedWording (a cancel that ends the wait for a started tool logs
   "interrupted", the crash wording, since the tool may still finish).    *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS StartedFirst, Memoized, StartedWording

Calls == {"c1", "c2"}
Order == <<"c1", "c2">>
Never(c) == c = "c1"

VARIABLES log, pc, eff, late, aborted, phase, crashed
vars == <<log, pc, eff, late, aborted, phase, crashed>>

Results(c) == {i \in 1..Len(log) : log[i].k = "result" /\ log[i].id = c}
Answered(c) == Results(c) # {}
Started(c) == \E i \in 1..Len(log) : log[i].k = "started" /\ log[i].id = c
Open == {c \in Calls : ~Answered(c)}
Busy == \E c \in Calls : pc[c] \in {"begun", "running", "ran", "unlogged"}
Cur == IF Open = {} THEN "none"
       ELSE Order[CHOOSE i \in 1..2 : Order[i] \in Open /\ \A j \in 1..(i-1) : Order[j] \notin Open]
Res(c, why) == [k |-> "result", id |-> c, why |-> why]

Init == /\ log = <<>> /\ pc = [c \in Calls |-> "idle"] /\ eff = [c \in Calls |-> 0]
        /\ late = [c \in Calls |-> FALSE] /\ aborted = FALSE /\ phase = "running" /\ crashed = FALSE

Begin == LET c == Cur IN
  /\ phase = "running" /\ c # "none" /\ pc[c] = "idle" /\ ~Busy
  /\ IF aborted
       THEN log' = Append(log, Res(c, "cancelled")) /\ UNCHANGED pc
       ELSE /\ pc' = [pc EXCEPT ![c] = "begun"]
            /\ log' = IF Never(c) /\ StartedFirst THEN Append(log, [k |-> "started", id |-> c]) ELSE log
  /\ UNCHANGED <<eff, late, aborted, phase, crashed>>

Start(c) ==
  /\ phase = "running" /\ pc[c] = "begun" /\ ~aborted
  /\ pc' = [pc EXCEPT ![c] = "running"]
  /\ UNCHANGED <<log, eff, late, aborted, phase, crashed>>

Effect(c) ==
  /\ phase = "running" /\ pc[c] \in {"running", "orphan"}
  /\ \E n \in (IF Memoized THEN {1} ELSE {1, 2}) : eff' = [eff EXCEPT ![c] = @ + n]
  /\ late' = [late EXCEPT ![c] = (pc[c] = "orphan")]
  /\ pc' = [pc EXCEPT ![c] = IF pc[c] = "orphan" THEN "done"
                              ELSE IF Never(c) /\ ~StartedFirst THEN "unlogged" ELSE "ran"]
  /\ UNCHANGED <<log, aborted, phase, crashed>>

LogStarted(c) ==
  /\ phase = "running" /\ pc[c] = "unlogged"
  /\ log' = Append(log, [k |-> "started", id |-> c]) /\ pc' = [pc EXCEPT ![c] = "ran"]
  /\ UNCHANGED <<eff, late, aborted, phase, crashed>>

Finish(c) ==
  /\ phase = "running" /\ pc[c] = "ran"
  /\ log' = Append(log, Res(c, "ok")) /\ pc' = [pc EXCEPT ![c] = "done"]
  /\ UNCHANGED <<eff, late, aborted, phase, crashed>>

AbortReturn(c) ==
  /\ phase = "running" /\ aborted /\ pc[c] \in {"begun", "running"}
  /\ log' = Append(log, Res(c, IF pc[c] = "running" /\ StartedWording THEN "interrupted" ELSE "cancelled"))
  /\ pc' = [pc EXCEPT ![c] = IF pc[c] = "running" THEN "orphan" ELSE "done"]
  /\ UNCHANGED <<eff, late, aborted, phase, crashed>>

Abort ==
  /\ phase = "running" /\ ~aborted /\ Open # {}
  /\ aborted' = TRUE
  /\ UNCHANGED <<log, pc, eff, late, phase, crashed>>

Crash ==
  /\ phase = "running" /\ ~crashed /\ Open # {}
  /\ phase' = "crashed" /\ crashed' = TRUE /\ aborted' = FALSE
  /\ pc' = [c \in Calls |-> "idle"]
  /\ UNCHANGED <<log, eff, late>>

Recover ==
  /\ phase = "crashed" /\ phase' = "running"
  /\ LET gone == {c \in Open : Never(c) /\ Started(c)} IN
       log' = IF gone = {} THEN log ELSE Append(log, Res(CHOOSE c \in gone : TRUE, "interrupted"))
  /\ UNCHANGED <<pc, eff, late, aborted, crashed>>

Next == \/ Begin \/ Abort \/ Crash \/ Recover
        \/ \E c \in Calls : Start(c) \/ Effect(c) \/ LogStarted(c) \/ Finish(c) \/ AbortReturn(c)
        \/ (Open = {} /\ (~\E c \in Calls : pc[c] = "orphan") /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

\* A tool that must not run twice runs at most once, across cancels and crashes.
EffectOnce == eff["c1"] <= 1
\* Every call gets at most one result.
OneResult == \A c \in Calls : Cardinality(Results(c)) <= 1
\* No tool's effect happens after the log already says it was cancelled (before it started).
NoEffectAfterCancelled == \A c \in Calls : late[c] => \A i \in Results(c) : log[i].why # "cancelled"
=============================================================================
