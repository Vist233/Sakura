---------------------------- MODULE BackgroundJobs ----------------------------
(* The shell module's commands (packages/env/src/shell) as the bash tool uses
   them (packages/plugins/tools/src/builtin/bash.ts), with the session's end,
   the host's exit, a cancel, stopping a task by name, and pid reuse.
   Commands run one at a time (a tool call at a time, exec's queue).
     Begin        execute up to options.foreground.started (run.ts 263-282),
                  or bash startInBackground -> shell.spawn (bash.ts 110-113,
                  run.ts 366-375); a closed shell or an aborted signal
                  returns at once (run.ts 264-265, 367)
     ProcEnd      the process ends by itself; the script saves the state
                  unless the "moved" file is there (script.ts 25)
     Outcome      execute's race: end, limit, or abort (run.ts 291-315)
     Decide       after the look (333): move it (335-337) or kill it (346)
     MoveDone     write "moved", release, ended(), record, follow, return
                  the background handle (338-344)
     FgFinish     finish + ended for an end or a kill (324-326, 347-348):
                  the state becomes the shell's unless closed (161-167)
     BgFinish     follow -> finish of a moved or spawned command (248-261):
                  its state is removed when moved or closed (162-163)
     GraceOver    bash.ts 126-127: the grace passed, the abort listener is
                  removed, the command is reported as running in the
                  background
     Abort        the run's signal: execute's onAbort (294) and
                  startInBackground's stopWithRun (111-113)
     Dispose      run.ts 377-380: closed, the foreground set is killed
     Exit         local.ts 25-27, 37-49: SIGKILL to every tracked group
                  (tracked from foreground.started to ended)
     DeliverTerm  Running.kill's guard and TERM (run.ts 177-180)
     DeliverKill  the KILL after the grace (run.ts 181-189)
     StopTerm/    jobs.ts stopJobOn: identity checks, TERM (61-65), then
     StopKill     KILL if still the recorded group (69)
     OtherStart/  a process that is not ours takes a free pid, or ends
     OtherEnd
   Abstractions: a process group is its leader (no "&" children); the
   local machine is modeled: its start answers at once, and a TERM that
   kill() decides is sent before any other process can start (pendTerm
   blocks pid allocation: the guard and process.kill run in the next
   microtasks); stopJobOn's checks and its signal are one step (the TOCTOU
   between ps and kill is not modeled); the output cap, the hard timeout of
   a background command and the state file removals are left out.
   A stop is recorded when it is aimed (kill() is called, or the exit hook
   runs): "aimed" for every command, "aimedBg" for one reported as in the
   background then (moved, or spawned and past the grace), "aimedMoving" for
   one being moved (running.moved set, exec not returned yet). A signal
   that reaches a process other than the one aimed at is "wrong".
   Constants switch today's rules (TRUE) to old or bad ones (FALSE):
     MovedGuard             finish removes the state a moved command saved
     DisposeSparesBackground dispose kills only the foreground set
     PidCheck               stopJobOn checks the recorded start time
     ListenerRemoved        bash removes stopWithRun after the grace
     DefaultMoves           the default limit moves the command            *)
EXTENDS Naturals, FiniteSets

CONSTANTS N, NPids, MovedGuard, DisposeSparesBackground, PidCheck, ListenerRemoved, DefaultMoves

Order == <<"c1", "c2", "c3">>
Cmds == {Order[i] : i \in 1..N}
Idx(c) == CHOOSE i \in 1..N : Order[i] = c
Pids == 1..NPids
Kinds == {"default", "chosen", "spawn"}   \* default limit (moves), a limit the model chose (stops), background: true

VARIABLES ph, kind, pid, reason, saved, movedFile, done, pendTerm, killTimer, aimed, aimedBg, aimedMoving,
          proc, state, lastFg, closed, aborted, halted, stopTask, wrong
vars == <<ph, kind, pid, reason, saved, movedFile, done, pendTerm, killTimer, aimed, aimedBg, aimedMoving,
          proc, state, lastFg, closed, aborted, halted, stopTask, wrong>>

Init == /\ ph = [c \in Cmds |-> "idle"] /\ kind = [c \in Cmds |-> "none"] /\ pid = [c \in Cmds |-> 0]
        /\ reason = [c \in Cmds |-> "none"] /\ saved = [c \in Cmds |-> FALSE]
        /\ movedFile = [c \in Cmds |-> FALSE] /\ done = [c \in Cmds |-> FALSE]
        /\ pendTerm = [c \in Cmds |-> {}] /\ killTimer = [c \in Cmds |-> {}]
        /\ aimed = [c \in Cmds |-> {}] /\ aimedBg = [c \in Cmds |-> {}] /\ aimedMoving = [c \in Cmds |-> {}]
        /\ proc = [p \in Pids |-> "free"] /\ state = "none" /\ lastFg = "none"
        /\ closed = FALSE /\ aborted = FALSE /\ halted = FALSE
        /\ stopTask = [c \in Cmds |-> "none"] /\ wrong = {}

Alive(c) == pid[c] # 0 /\ proc[pid[c]] = c
InFg(c) == ph[c] \in {"running", "ending", "look", "killing"}   \* in run.ts's foreground set (ended() runs before writeText("moved"))
ToolBusy == \E c \in Cmds : InFg(c) \/ ph[c] = "starting"
NoPend == \A c \in Cmds : pendTerm[c] = {}
Carry(c) == kind[c] \in {"default", "chosen"}
Bg(c) == ph[c] \in {"moved", "spawned"}   \* reported as a command in the background (moved, or started and past the grace)

\* A stop aimed at the commands in S (Running.kill: the TERM follows in DeliverTerm).
Aim(S, why) ==
  /\ aimed' = [c \in Cmds |-> IF c \in S THEN aimed[c] \cup {why} ELSE aimed[c]]
  /\ aimedBg' = [c \in Cmds |-> IF c \in S /\ Bg(c) THEN aimedBg[c] \cup {why} ELSE aimedBg[c]]
  /\ aimedMoving' = [c \in Cmds |-> IF c \in S /\ ph[c] = "moving" THEN aimedMoving[c] \cup {why} ELSE aimedMoving[c]]
Kill(S, why) ==
  /\ Aim(S, why)
  /\ pendTerm' = [c \in Cmds |-> IF c \in S THEN pendTerm[c] \cup {why} ELSE pendTerm[c]]

\* A signal for command c to the group p; the process there ends (a TERM may be ignored).
Signal(p, c, src, sig) ==
  LET h == proc[p] IN
  /\ wrong' = IF h \notin {"free", c} THEN wrong \cup {src} ELSE wrong
  /\ \/ /\ h # "free"
        /\ proc' = [proc EXCEPT ![p] = "free"]
        /\ saved' = IF h \in Cmds THEN [saved EXCEPT ![h] = (sig = "TERM" /\ Carry(h) /\ ~movedFile[h])] ELSE saved
     \/ /\ (sig = "TERM" \/ h = "free")
        /\ UNCHANGED <<proc, saved>>

Begin(c) ==
  /\ ~halted /\ ~ToolBusy /\ NoPend /\ ph[c] = "idle"
  /\ \A i \in 1..(Idx(c) - 1) : ph[Order[i]] # "idle"
  /\ \E k \in Kinds :
       /\ kind' = [kind EXCEPT ![c] = k]
       /\ IF closed \/ (aborted /\ k # "spawn")
            THEN /\ ph' = [ph EXCEPT ![c] = "skipped"]
                 /\ UNCHANGED <<pid, proc, pendTerm, aimed, aimedBg, aimedMoving>>
            ELSE \E p \in Pids :
                   /\ proc[p] = "free"
                   /\ proc' = [proc EXCEPT ![p] = c]
                   /\ pid' = [pid EXCEPT ![c] = p]
                   /\ ph' = [ph EXCEPT ![c] = IF k = "spawn" THEN "starting" ELSE "running"]
                   /\ IF k = "spawn" /\ aborted THEN Kill({c}, "abort") ELSE UNCHANGED <<pendTerm, aimed, aimedBg, aimedMoving>>
  /\ UNCHANGED <<reason, saved, movedFile, done, killTimer, state, lastFg, closed, aborted, halted, stopTask, wrong>>

ProcEnd(c) ==
  /\ Alive(c)
  /\ proc' = [proc EXCEPT ![pid[c]] = "free"]
  /\ saved' = [saved EXCEPT ![c] = Carry(c) /\ ~movedFile[c]]
  /\ UNCHANGED <<ph, kind, pid, reason, movedFile, done, pendTerm, killTimer, aimed, aimedBg, aimedMoving, state, lastFg, closed, aborted, halted, stopTask, wrong>>

Outcome(c) ==
  /\ ~halted /\ ph[c] = "running"
  /\ \/ /\ ~Alive(c)
        /\ ph' = [ph EXCEPT ![c] = "ending"] /\ reason' = [reason EXCEPT ![c] = "end"]
     \/ /\ ph' = [ph EXCEPT ![c] = "look"] /\ reason' = [reason EXCEPT ![c] = "timeout"]
     \/ /\ aborted
        /\ ph' = [ph EXCEPT ![c] = "look"] /\ reason' = [reason EXCEPT ![c] = "abort"]
  /\ UNCHANGED <<kind, pid, saved, movedFile, done, pendTerm, killTimer, aimed, aimedBg, aimedMoving, proc, state, lastFg, closed, aborted, halted, stopTask, wrong>>

KillWhy(c) == IF reason[c] = "abort" \/ aborted THEN "abort" ELSE IF closed THEN "dispose" ELSE "limit"

Decide(c) ==
  /\ ~halted /\ ph[c] = "look"
  /\ IF reason[c] = "timeout" /\ kind[c] = "default" /\ DefaultMoves /\ ~closed /\ ~aborted
       THEN /\ ph' = [ph EXCEPT ![c] = "moving"]
            /\ UNCHANGED <<pendTerm, aimed, aimedBg, aimedMoving>>
       ELSE /\ ph' = [ph EXCEPT ![c] = "killing"]
            /\ Kill({c}, KillWhy(c))
  /\ UNCHANGED <<kind, pid, reason, saved, movedFile, done, killTimer, proc, state, lastFg, closed, aborted, halted, stopTask, wrong>>

MoveDone(c) ==
  /\ ~halted /\ ph[c] = "moving"
  /\ movedFile' = [movedFile EXCEPT ![c] = TRUE]
  /\ ph' = [ph EXCEPT ![c] = "moved"]
  /\ UNCHANGED <<kind, pid, reason, saved, done, pendTerm, killTimer, aimed, aimedBg, aimedMoving, proc, state, lastFg, closed, aborted, halted, stopTask, wrong>>

FgFinish(c) ==
  /\ ~halted /\ ph[c] \in {"ending", "killing"} /\ ~Alive(c)
  /\ ph' = [ph EXCEPT ![c] = "fgdone"]
  /\ done' = [done EXCEPT ![c] = TRUE]
  /\ state' = IF saved[c] /\ ~closed THEN c ELSE state
  /\ lastFg' = IF saved[c] /\ ~closed THEN c ELSE lastFg   \* the oracle: the last foreground command that ended
  /\ UNCHANGED <<kind, pid, reason, saved, movedFile, pendTerm, killTimer, aimed, aimedBg, aimedMoving, proc, closed, aborted, halted, stopTask, wrong>>

BgFinish(c) ==
  /\ ~halted /\ ph[c] \in {"moved", "spawned", "starting"} /\ ~done[c] /\ ~Alive(c)
  /\ done' = [done EXCEPT ![c] = TRUE]
  /\ state' = IF saved[c] /\ ~((MovedGuard /\ ph[c] = "moved") \/ closed) THEN c ELSE state
  /\ ph' = IF ph[c] = "starting" THEN [ph EXCEPT ![c] = "quick"] ELSE ph
  /\ UNCHANGED <<kind, pid, reason, saved, movedFile, pendTerm, killTimer, aimed, aimedBg, aimedMoving, proc, lastFg, closed, aborted, halted, stopTask, wrong>>

GraceOver(c) ==
  /\ ~halted /\ ph[c] = "starting"
  /\ ph' = [ph EXCEPT ![c] = "spawned"]
  /\ UNCHANGED <<kind, pid, reason, saved, movedFile, done, pendTerm, killTimer, aimed, aimedBg, aimedMoving, proc, state, lastFg, closed, aborted, halted, stopTask, wrong>>

Abort ==
  /\ ~halted /\ ~aborted
  /\ aborted' = TRUE
  /\ Kill({c \in Cmds : ph[c] = "starting" \/ (~ListenerRemoved /\ ph[c] = "spawned")}, "abort")
  /\ UNCHANGED <<ph, kind, pid, reason, saved, movedFile, done, killTimer, proc, state, lastFg, closed, halted, stopTask, wrong>>

Dispose ==
  /\ ~halted /\ ~closed
  /\ closed' = TRUE
  /\ Kill({c \in Cmds : InFg(c) \/ (~DisposeSparesBackground /\ ph[c] \in {"moved", "spawned", "starting"} /\ ~done[c])}, "dispose")
  /\ UNCHANGED <<ph, kind, pid, reason, saved, movedFile, done, killTimer, proc, state, lastFg, aborted, halted, stopTask, wrong>>

\* The recorded process: still the one that was started (start time), as far as a check can tell.
Recorded(c) == IF PidCheck THEN proc[pid[c]] = c ELSE proc[pid[c]] # "free"

Exit ==
  /\ ~halted
  /\ halted' = TRUE
  /\ IF \E c \in Cmds : InFg(c) /\ Recorded(c)
       THEN LET c == CHOOSE c \in Cmds : InFg(c) /\ Recorded(c) IN Aim({c}, "exit") /\ Signal(pid[c], c, "session", "KILL")
       ELSE UNCHANGED <<proc, saved, wrong, aimed, aimedBg, aimedMoving>>
  /\ UNCHANGED <<ph, kind, pid, reason, movedFile, done, pendTerm, killTimer, state, lastFg, closed, aborted, stopTask>>

DeliverTerm(c) ==
  /\ ~halted /\ pendTerm[c] # {}
  /\ pendTerm' = [pendTerm EXCEPT ![c] = {}]
  /\ IF Recorded(c)
       THEN /\ Signal(pid[c], c, "session", "TERM")
            /\ killTimer' = [killTimer EXCEPT ![c] = @ \cup pendTerm[c]]
       ELSE UNCHANGED <<proc, saved, wrong, killTimer>>
  /\ UNCHANGED <<ph, kind, pid, reason, movedFile, done, state, lastFg, closed, aborted, halted, stopTask, aimed, aimedBg, aimedMoving>>

DeliverKill(c) ==
  /\ ~halted /\ killTimer[c] # {}
  /\ killTimer' = [killTimer EXCEPT ![c] = {}]
  /\ IF Recorded(c)
       THEN Signal(pid[c], c, "session", "KILL")
       ELSE UNCHANGED <<proc, saved, wrong>>
  /\ UNCHANGED <<ph, kind, pid, reason, movedFile, done, pendTerm, state, lastFg, closed, aborted, halted, stopTask, aimed, aimedBg, aimedMoving>>

StopTerm(c) ==
  /\ Bg(c) /\ stopTask[c] = "none"
  /\ IF Recorded(c)
       THEN Signal(pid[c], c, "task", "TERM") /\ stopTask' = [stopTask EXCEPT ![c] = "termed"]
       ELSE UNCHANGED <<proc, saved, wrong>> /\ stopTask' = [stopTask EXCEPT ![c] = "over"]
  /\ UNCHANGED <<ph, kind, pid, reason, movedFile, done, pendTerm, killTimer, state, lastFg, closed, aborted, halted, aimed, aimedBg, aimedMoving>>

StopKill(c) ==
  /\ stopTask[c] = "termed"
  /\ stopTask' = [stopTask EXCEPT ![c] = "over"]
  /\ IF Recorded(c)
       THEN Signal(pid[c], c, "task", "KILL")
       ELSE UNCHANGED <<proc, saved, wrong>>
  /\ UNCHANGED <<ph, kind, pid, reason, movedFile, done, pendTerm, killTimer, state, lastFg, closed, aborted, halted, aimed, aimedBg, aimedMoving>>

OtherStart(p) ==
  /\ NoPend /\ proc[p] = "free"
  /\ proc' = [proc EXCEPT ![p] = "other"]
  /\ UNCHANGED <<ph, kind, pid, reason, saved, movedFile, done, pendTerm, killTimer, aimed, aimedBg, aimedMoving, state, lastFg, closed, aborted, halted, stopTask, wrong>>

OtherEnd(p) ==
  /\ proc[p] = "other"
  /\ proc' = [proc EXCEPT ![p] = "free"]
  /\ UNCHANGED <<ph, kind, pid, reason, saved, movedFile, done, pendTerm, killTimer, aimed, aimedBg, aimedMoving, state, lastFg, closed, aborted, halted, stopTask, wrong>>

Next == \/ Abort \/ Dispose \/ Exit
        \/ \E c \in Cmds : \/ Begin(c) \/ ProcEnd(c) \/ Outcome(c) \/ Decide(c) \/ MoveDone(c)
                           \/ FgFinish(c) \/ BgFinish(c) \/ GraceOver(c)
                           \/ DeliverTerm(c) \/ DeliverKill(c) \/ StopTerm(c) \/ StopKill(c)
        \/ \E p \in Pids : OtherStart(p) \/ OtherEnd(p)
        \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

\* SHELL-1: the default limit never stops a command; a limit the model chose is never a move.
DefaultLimitMoves == \A c \in Cmds : kind[c] = "default" => "limit" \notin aimed[c]
ChosenLimitStops == \A c \in Cmds : ph[c] \in {"moving", "moved"} => kind[c] = "default"
\* SHELL-2: the shell's state is the one the last foreground command that ended saved.
StateIsLastForeground == ~closed => state = lastFg
\* SHELL-3: the end of the session (dispose, the host's exit) never aims at a command in the background.
BackgroundSurvivesSessionEnd == \A c \in Cmds : aimedBg[c] \cap {"dispose", "exit"} = {}
\* The same while a command is being moved: running.moved is set, and exec will report it moved and not stopped.
MovingSurvivesSessionEnd == \A c \in Cmds : aimedMoving[c] \cap {"dispose", "exit"} = {}
\* SHELL-5: a cancel never aims at a command in the background.
CancelSparesBackground == \A c \in Cmds : "abort" \notin aimedBg[c]
\* SHELL-4: stopping a task by name never signals a process other than the recorded one.
TaskStopOnlyRecorded == "task" \notin wrong
\* The same for the session's own signals (Running.kill, its KILL after the grace, the exit hook).
SessionStopOnlyOwn == "session" \notin wrong
=============================================================================
