------------------------------ MODULE SubAgents ------------------------------
(* Concurrent sub-agent delegate calls in one session, across async openLog
   and parent abort.
   Code: packages/plugins/agents/src/index.ts (the line numbers are those of 0.2.12;
   steering and close came later and are tested on the code, not modelled):
     Begin       142-147  initial maxRegistered / maxRunning / abort checks,
                          then await openLog(id)
     OpenDone    148-156  re-check abort and limits after openLog, then
                          registry.set(id, child) and start(child, message)
     ChildFinish 100-104  handle.result resolves -> status leaves "running"
     ParentAbort 169-171  signal aborts -> cancels waiting foreground children
     FgReturn    172      foreground delegate returns after child.done
     StopChild   236-237  agent_stop cancels a running child
   Constants switch today's rules (TRUE) to pre-fix bugs (FALSE):
     RecheckAfterOpen   re-check maxRegistered / maxRunning after openLog
     CheckAbortOnStart  check signal.aborted after openLog and before wait    *)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Calls, MaxRegistered, MaxRunning, RecheckAfterOpen, CheckAbortOnStart

VARIABLES pc, mode, reg, childState, aborted
vars == <<pc, mode, reg, childState, aborted>>

RunningCount == Cardinality({c \in reg : childState[c] = "running"})

Init == /\ pc = [c \in Calls |-> "idle"]
        /\ mode = [c \in Calls |-> "none"]
        /\ reg = {}
        /\ childState = [c \in Calls |-> "none"]
        /\ aborted = FALSE

Begin(c) ==
  /\ pc[c] = "idle"
  /\ \E m \in {"fg", "bg"} :
       /\ mode' = [mode EXCEPT ![c] = m]
       /\ IF (CheckAbortOnStart /\ m = "fg" /\ aborted)
             \/ Cardinality(reg) >= MaxRegistered
             \/ RunningCount >= MaxRunning
            THEN pc' = [pc EXCEPT ![c] = "rejected"]
            ELSE pc' = [pc EXCEPT ![c] = "opening"]
  /\ UNCHANGED <<reg, childState, aborted>>

OpenDone(c) ==
  /\ pc[c] = "opening"
  /\ IF CheckAbortOnStart /\ mode[c] = "fg" /\ aborted
       THEN /\ pc' = [pc EXCEPT ![c] = "rejected"]
            /\ UNCHANGED <<reg, childState>>
       ELSE IF RecheckAfterOpen /\ (Cardinality(reg) >= MaxRegistered \/ RunningCount >= MaxRunning)
         THEN /\ pc' = [pc EXCEPT ![c] = "rejected"]
              /\ UNCHANGED <<reg, childState>>
         ELSE /\ reg' = reg \cup {c}
              /\ childState' = [childState EXCEPT ![c] = IF CheckAbortOnStart /\ mode[c] = "fg" /\ aborted THEN "stopped" ELSE "running"]
              /\ pc' = [pc EXCEPT ![c] = IF mode[c] = "bg" THEN "done" ELSE "waiting"]
  /\ UNCHANGED <<mode, aborted>>

ChildFinish(c) ==
  /\ c \in reg /\ childState[c] = "running"
  /\ childState' = [childState EXCEPT ![c] = "idle"]
  /\ UNCHANGED <<pc, mode, reg, aborted>>

StopChild(c) ==
  /\ c \in reg /\ childState[c] = "running"
  /\ childState' = [childState EXCEPT ![c] = "stopped"]
  /\ UNCHANGED <<pc, mode, reg, aborted>>

ParentAbort ==
  /\ ~aborted
  /\ aborted' = TRUE
  /\ childState' = [c \in Calls |-> IF pc[c] = "waiting" /\ childState[c] = "running" THEN "stopped" ELSE childState[c]]
  /\ UNCHANGED <<pc, mode, reg>>

FgReturn(c) ==
  /\ pc[c] = "waiting" /\ childState[c] # "running"
  /\ pc' = [pc EXCEPT ![c] = "done"]
  /\ UNCHANGED <<mode, reg, childState, aborted>>

Next == \/ ParentAbort
        \/ \E c \in Calls : Begin(c) \/ OpenDone(c) \/ ChildFinish(c) \/ StopChild(c) \/ FgReturn(c)
        \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

WithinMaxRegistered == Cardinality(reg) <= MaxRegistered
WithinMaxRunning == RunningCount <= MaxRunning
NoOrphanFgOnAbort == aborted => \A c \in Calls : (mode[c] = "fg" /\ pc[c] = "waiting") => childState[c] # "running"

Sym == Permutations(Calls)
=============================================================================
