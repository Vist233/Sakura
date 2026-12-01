------------------------------- MODULE Session -------------------------------
(* sakuracode's session controller (code/src/session-controller.ts): prompts,
   idle compaction and a permission change that reopens the session.
     Submit/Launched  submit -> startPrompt: launching is set before its
                      first await; driver.run marks working before its own
     RunEnd           driver.run resolves: working ends, runInput's tail
                      (refreshContext, applyPendingPermissions) still runs
     ReopenBegin/End  reopen: the old session is closed, a new one replaces it
     Measure/Compact  compactIdle: checks, awaits the context size, checks again
                      (RecheckAfterAwait), then runs a compaction
     Toggle           Shift+Tab: pending while busy, else reopen at once
   TailGuard: a new run also waits while runInput's tail is running.     *)
EXTENDS Naturals

CONSTANTS RecheckAfterAwait, TailGuard, MaxGen

VARIABLES gen, closing, working, runGen, launching, tail, pending, cstate, cgen, prompts
vars == <<gen, closing, working, runGen, launching, tail, pending, cstate, cgen, prompts>>

Init == /\ gen = 1 /\ closing = FALSE /\ working = FALSE /\ runGen = 0 /\ launching = FALSE
        /\ tail = FALSE /\ pending = FALSE /\ cstate = "idle" /\ cgen = 0 /\ prompts = 0

Free == ~working /\ ~launching /\ (~TailGuard \/ ~tail) /\ ~closing

Submit == /\ prompts < 2 /\ Free /\ launching' = TRUE /\ prompts' = prompts + 1
          /\ UNCHANGED <<gen, closing, working, runGen, tail, pending, cstate, cgen>>
Launched == /\ launching /\ working' = TRUE /\ runGen' = gen /\ launching' = FALSE
            /\ UNCHANGED <<gen, closing, tail, pending, cstate, cgen, prompts>>
RunEnd == /\ working /\ working' = FALSE /\ tail' = TRUE
          /\ UNCHANGED <<gen, closing, runGen, launching, pending, cstate, cgen, prompts>>
TailDone == /\ tail /\ ~pending /\ ~closing /\ tail' = FALSE
            /\ UNCHANGED <<gen, closing, working, runGen, launching, pending, cstate, cgen, prompts>>
ReopenBegin == /\ ~closing /\ gen < MaxGen
               /\ \/ (tail /\ pending /\ pending' = FALSE)
                  \/ (~working /\ ~launching /\ ~tail /\ UNCHANGED pending)   \* Toggle while idle
               /\ closing' = TRUE
               /\ UNCHANGED <<gen, working, runGen, launching, tail, cstate, cgen, prompts>>
ReopenEnd == /\ closing /\ closing' = FALSE /\ gen' = gen + 1 /\ tail' = FALSE
             /\ UNCHANGED <<working, runGen, launching, pending, cstate, cgen, prompts>>
Toggle == /\ ~pending /\ (working \/ launching) /\ pending' = TRUE
          /\ UNCHANGED <<gen, closing, working, runGen, launching, tail, cstate, cgen, prompts>>
Measure == /\ cstate = "idle" /\ Free /\ cstate' = "measuring" /\ cgen' = gen
           /\ UNCHANGED <<gen, closing, working, runGen, launching, tail, pending, prompts>>
Compact == /\ cstate = "measuring"
           /\ IF RecheckAfterAwait /\ ~(Free /\ cgen = gen)
                THEN cstate' = "done" /\ UNCHANGED <<working, runGen>>
                ELSE cstate' = "done" /\ working' = TRUE /\ runGen' = cgen
           /\ UNCHANGED <<gen, closing, launching, tail, pending, cgen, prompts>>

Next == Submit \/ Launched \/ RunEnd \/ TailDone \/ ReopenBegin \/ ReopenEnd \/ Toggle \/ Measure \/ Compact
        \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

\* A run is only ever on the current session, and never on one being closed.
RunOnLiveSession == working => (runGen = gen /\ ~closing)
=============================================================================
