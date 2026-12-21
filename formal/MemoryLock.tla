------------------------------ MODULE MemoryLock ------------------------------
(* Memory consolidation of one project's MEMORY.md by several sakuracode
   sessions (processes) at once, behind the lock file .consolidate.lock.
   Code: packages/plugins/memory/src/index.ts (I), consolidator.ts (C),
   code/src/agent-session.ts (S).
     Start      S:318-319   run_end; not attempted, not running, not aborted
     Begin      S:320-326   the job: store reads, abort check at 325, then
                I:299-306   consolidate's status gate (not due / locked:
                            returns without the lock; cooldown and the
                            isLockActive look are abstracted into this
                            nondeterministic choice), then the run's token and
                            its lock content `mine` (time + token: unique)
     AOpen      I:182, 146-148  acquireLock's createExclusive(lock, mine):
                            open(lock, "wx") creates an EMPTY file, or EEXIST
     AWrite     I:152       handle.writeFile(mine) (into the file opened, also
                            when it was removed meanwhile), return true
     ALook      I:183-186   readLock(lock): fresh -> return false (locked);
                            stale -> breakStale(lock, raw); gone -> try again
                            (Takeover = "old", before 2026-12-21: anything
                            not active, also a missing lock, went to ORm)
     ORm        (old code)  rm(lock, {force}) by path after the look
     NextAttempt I:181, 188 the next of 3 attempts (old code: 2), then false
     BOpen      I:166-167   breakStale(path, seen): createExclusive of the
                            claim path + ".break-" + hash(seen), content
                            `${nowMs} ${token}` (= the run's own `mine`)
     BWrite     I:152       writeFile of the claim's content
     BLook      I:168-170   the claim exists: readLock(claim); a stale claim
                            is broken the same way (tail call), then return
     BRead      I:173       readLock(path)?.raw === seen (Reread = FALSE: no
                            look, the winner removes whatever is there)
     BRm        I:173       rm(path, {force})
     BRmClaim   I:175       finally rm(claim, {force}) by path; return
     Run        C:107-122   read MEMORY.md and the sources, abort check at 122
     AbortWait  C:135, 158-176  untilAborted ends the wait on the stream
     Respond    C:136-143   the model's events end with done(stop); not fair
                            (the model may never answer and ignore the abort)
                            unless Retry
     After      C:146-149   abort check, refusal to write on stop != "stop"
     WriteTmp   C:86        writeFile(tmp) (InPlace: writeFile(MEMORY.md)
                            starts, the file is partly written)
     Rename     C:87        rename(tmp, MEMORY.md) (InPlace: the write ends)
     Release    I:314-315, 193  finally releaseLock: readLock(lock)?.raw ===
                            mine (ReleaseMine = FALSE, before 2026-12-21: no
                            look); I:313, the state file, is abstracted;
                            S:327-332 sets attempted (ran, or failed)
     RelRm      I:193       rm(lock, {force}) by path
     Close      S:185       consolidationAbort.abort()
     CloseEnd   S:187-188   await inFlightConsolidation, then agent.close()
     Crash      a process dies at any step (Crash), also between a create and
                its write (CrashMidCreate); a write that throws (ENOSPC) after
                the create leaves the same empty file behind
     Age        time passes: a file whose writer is dead becomes stale (fair);
                with Slow, also one of a live process (it took longer than
                lockTimeoutMs; not fair)
   Abstractions: each file operation is one atomic step; readLock's stat and
   readFile are one read; a file's age is a boolean "stale" (an empty file's
   age is its mtime, the same boolean). A file is a record: c, what it says
   (the process whose `mine` it holds: lock and claim content of one run are
   the same string; "e" for empty; "dead" for the time-only lock of an old
   version), o, the process that created it (a ghost: which inode it is, and
   who can still write or remove it), st, stale. Paths are sequences: <<>> is
   the lock, Append(x, c) is x + ".break-" + hash(c). A process takes the
   lock at most once (attempted), so a run's content is unique per process.
   A stream error is like a reply with stop != "stop". Manual /consolidate is
   not modelled.
   Today's code: Takeover = "claim", Reread, BreakDeadClaims, ReleaseMine,
   Finally, UntilAborted, RefuseUnclean TRUE; InPlace FALSE.                 *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Procs, InitStale, Slow, Crash, CrashMidCreate, Retry,
          HardLinks, MtimeIdentity, RunBound,
          Takeover, Reread, BreakDeadClaims, ReleaseMine,
          Finally, InPlace, UntilAborted, RefuseUnclean

VARIABLES pc, attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, fs, mem, wrote, bad, badRm
vars == <<pc, attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, fs, mem, wrote, bad, badRm>>
proc == <<pc, attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, mem, wrote, bad>>

Lock == <<>>
Holding == {"run", "wait", "after", "tmp", "rename"}   \* from acquireLock's true to the end of the write
MaxAttempts == IF Takeover = "old" THEN 2 ELSE 3
Dead(o) == IF o \in Procs THEN pc[o] = "dead" ELSE TRUE         \* "ghost": the writer of the initial lock

Init == /\ pc = [p \in Procs |-> "idle"] /\ attempt = [p \in Procs |-> 0]
        /\ bpath = [p \in Procs |-> Lock] /\ bseen = [p \in Procs |-> "e"] /\ bowner = [p \in Procs |-> "ghost"]
        /\ failing = [p \in Procs |-> FALSE] /\ reply = [p \in Procs |-> "none"]
        /\ attempted = [p \in Procs |-> FALSE] /\ aborted = [p \in Procs |-> FALSE] /\ closed = [p \in Procs |-> FALSE]
        /\ fs \in (IF InitStale THEN {<<>>, [x \in {Lock} |-> [c |-> "dead", o |-> "ghost", st |-> FALSE]]} ELSE {<<>>})
        /\ mem = "old" /\ wrote = [p \in Procs |-> FALSE] /\ bad = [p \in Procs |-> FALSE] /\ badRm = FALSE

Has(x) == x \in DOMAIN fs
Create(x, p) == fs' = [y \in DOMAIN fs \cup {x} |-> IF y = x THEN [c |-> "e", o |-> p, st |-> FALSE] ELSE fs[y]]
CreateWithBody(x, p) == fs' = [y \in DOMAIN fs \cup {x} |-> IF y = x THEN [c |-> p, o |-> p, st |-> FALSE] ELSE fs[y]]
Remove(x) == fs' = [y \in DOMAIN fs \ {x} |-> fs[y]]
WriteMine(x, p) == fs' = IF Has(x) /\ fs[x].o = p /\ fs[x].c = "e"    \* still the file it created
                         THEN [fs EXCEPT ![x].c = p] ELSE fs     \* else it writes into a removed file

Goto(p, s) == pc' = [pc EXCEPT ![p] = s]
Fail(p) == /\ Goto(p, "release") /\ failing' = [failing EXCEPT ![p] = TRUE] /\ bad' = [bad EXCEPT ![p] = TRUE]
Idle(p) == Goto(p, "idle") /\ UNCHANGED attempt                    \* acquireLock returns false: "locked"
NextAttempt(p) == IF attempt[p] + 1 < MaxAttempts
                    THEN Goto(p, "aOpen") /\ attempt' = [attempt EXCEPT ![p] = @ + 1]
                    ELSE Idle(p)

Start(p) == /\ pc[p] = "idle" /\ ~attempted[p] /\ ~aborted[p] /\ Goto(p, "begin")
            /\ UNCHANGED <<attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, fs, mem, wrote, bad, badRm>>

Begin(p) == /\ pc[p] = "begin"
            /\ IF aborted[p] THEN Goto(p, "idle")
               ELSE IF Retry THEN Goto(p, "aOpen")
               ELSE \/ Goto(p, "idle")                                      \* status: not due, or locked
                    \/ Goto(p, "aOpen")
            /\ attempt' = [attempt EXCEPT ![p] = 0]
            /\ UNCHANGED <<bpath, bseen, bowner, failing, reply, attempted, aborted, closed, fs, mem, wrote, bad, badRm>>

AOpen(p) == /\ pc[p] = "aOpen"
            /\ IF Has(Lock) THEN Goto(p, "aLook") /\ UNCHANGED fs
               ELSE IF HardLinks THEN Goto(p, "run") /\ CreateWithBody(Lock, p)
               ELSE Goto(p, "aWrite") /\ Create(Lock, p)
            /\ UNCHANGED <<attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, mem, wrote, bad, badRm>>

AWrite(p) == /\ pc[p] = "aWrite" /\ Goto(p, "run") /\ WriteMine(Lock, p)
             /\ UNCHANGED <<attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, mem, wrote, bad, badRm>>

ALook(p) == /\ pc[p] = "aLook"
            /\ CASE Has(Lock) /\ ~fs[Lock].st -> Idle(p) /\ UNCHANGED <<bpath, bseen, bowner>>          \* active
                 [] Takeover = "old" -> Goto(p, "oRm") /\ UNCHANGED <<attempt, bpath, bseen, bowner>>
                 [] ~Has(Lock) -> NextAttempt(p) /\ UNCHANGED <<bpath, bseen, bowner>>
                 [] OTHER -> /\ Goto(p, "bOpen") /\ UNCHANGED attempt
                             /\ bpath' = [bpath EXCEPT ![p] = Lock] /\ bseen' = [bseen EXCEPT ![p] = fs[Lock].c]
                             /\ bowner' = [bowner EXCEPT ![p] = fs[Lock].o]
            /\ UNCHANGED <<failing, reply, attempted, aborted, closed, fs, mem, wrote, bad, badRm>>

ORm(p) == /\ pc[p] = "oRm" /\ Remove(Lock) /\ NextAttempt(p)
          /\ UNCHANGED <<bpath, bseen, bowner, failing, reply, attempted, aborted, closed, mem, wrote, bad, badRm>>

Claim(p) == Append(bpath[p], bseen[p])

BOpen(p) == /\ pc[p] = "bOpen"
            /\ IF Has(Claim(p)) THEN Goto(p, "bLook") /\ UNCHANGED fs
               ELSE IF HardLinks THEN Goto(p, "bRead") /\ CreateWithBody(Claim(p), p)
               ELSE Goto(p, "bWrite") /\ Create(Claim(p), p)
            /\ UNCHANGED <<attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, mem, wrote, bad, badRm>>

BWrite(p) == /\ pc[p] = "bWrite" /\ Goto(p, "bRead") /\ WriteMine(Claim(p), p)
             /\ UNCHANGED <<attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, mem, wrote, bad, badRm>>

BLook(p) == /\ pc[p] = "bLook"
            /\ IF BreakDeadClaims /\ Has(Claim(p)) /\ fs[Claim(p)].st
                 THEN /\ Goto(p, "bOpen") /\ UNCHANGED attempt                     \* break the dead claim
                      /\ bpath' = [bpath EXCEPT ![p] = Claim(p)] /\ bseen' = [bseen EXCEPT ![p] = fs[Claim(p)].c]
                      /\ bowner' = [bowner EXCEPT ![p] = fs[Claim(p)].o]
                 ELSE NextAttempt(p) /\ UNCHANGED <<bpath, bseen, bowner>>
            /\ UNCHANGED <<failing, reply, attempted, aborted, closed, fs, mem, wrote, bad, badRm>>

BRead(p) == /\ pc[p] = "bRead"
            /\ IF ~Reread \/ (Has(bpath[p]) /\ fs[bpath[p]].c = bseen[p] /\ (~MtimeIdentity \/ fs[bpath[p]].o = bowner[p]))
                 THEN Goto(p, "bRm") ELSE Goto(p, "bRmClaim")
            /\ UNCHANGED <<attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, fs, mem, wrote, bad, badRm>>

BRm(p) == /\ pc[p] = "bRm" /\ Goto(p, "bRmClaim") /\ Remove(bpath[p])
          /\ UNCHANGED <<attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, mem, wrote, bad, badRm>>

BRmClaim(p) == /\ pc[p] = "bRmClaim" /\ Remove(Claim(p)) /\ NextAttempt(p)
               /\ UNCHANGED <<bpath, bseen, bowner, failing, reply, attempted, aborted, closed, mem, wrote, bad, badRm>>

Run(p) == /\ pc[p] = "run"
          /\ IF aborted[p] THEN Fail(p) ELSE Goto(p, "wait") /\ UNCHANGED <<failing, bad>>
          /\ UNCHANGED <<attempt, bpath, bseen, bowner, reply, attempted, aborted, closed, fs, mem, wrote, badRm>>

AbortWait(p) == /\ pc[p] = "wait" /\ UntilAborted /\ (aborted[p] \/ (Slow /\ RunBound)) /\ Fail(p)
                /\ UNCHANGED <<attempt, bpath, bseen, bowner, reply, attempted, aborted, closed, fs, mem, wrote, badRm>>

Respond(p) == /\ pc[p] = "wait" /\ Goto(p, "after") /\ \E r \in {"stop", "length"} : reply' = [reply EXCEPT ![p] = r]
              /\ UNCHANGED <<attempt, bpath, bseen, bowner, failing, attempted, aborted, closed, fs, mem, wrote, bad, badRm>>

After(p) == /\ pc[p] = "after"
            /\ CASE aborted[p] -> Fail(p)
                 [] reply[p] # "stop" /\ RefuseUnclean -> Fail(p)
                 [] reply[p] # "stop" -> Goto(p, "tmp") /\ bad' = [bad EXCEPT ![p] = TRUE] /\ UNCHANGED failing
                 [] OTHER -> Goto(p, "tmp") /\ UNCHANGED <<failing, bad>>
            /\ UNCHANGED <<attempt, bpath, bseen, bowner, reply, attempted, aborted, closed, fs, mem, wrote, badRm>>

WriteTmp(p) == /\ pc[p] = "tmp" /\ Goto(p, "rename") /\ mem' = IF InPlace THEN "partial" ELSE mem
               /\ UNCHANGED <<attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, fs, wrote, bad, badRm>>

Rename(p) == /\ pc[p] = "rename" /\ Goto(p, "release") /\ mem' = "new" /\ wrote' = [wrote EXCEPT ![p] = TRUE]
             /\ UNCHANGED <<attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, fs, bad, badRm>>

Done(p) == Goto(p, "idle") /\ attempted' = [attempted EXCEPT ![p] = TRUE]

Release(p) == /\ pc[p] = "release"
              /\ CASE ~Finally /\ failing[p] -> Done(p)                          \* no finally: the lock stays
                   [] ReleaseMine /\ ~(Has(Lock) /\ fs[Lock].c = p) -> Done(p)   \* not mine any more
                   [] OTHER -> Goto(p, "relRm") /\ UNCHANGED attempted
              /\ UNCHANGED <<attempt, bpath, bseen, bowner, failing, reply, aborted, closed, fs, mem, wrote, bad, badRm>>

RelRm(p) == /\ pc[p] = "relRm" /\ Done(p) /\ Remove(Lock)
            /\ badRm' = (badRm \/ (Has(Lock) /\ fs[Lock].c # p))
            /\ UNCHANGED <<attempt, bpath, bseen, bowner, failing, reply, aborted, closed, mem, wrote, bad>>

AgeDead == \E x \in DOMAIN fs : /\ ~fs[x].st /\ Dead(fs[x].o) /\ fs' = [fs EXCEPT ![x].st = TRUE]
           /\ UNCHANGED <<pc, attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, mem, wrote, bad, badRm>>
AgeSlow == \E x \in DOMAIN fs : /\ Slow /\ ~fs[x].st /\ ~Dead(fs[x].o)
                                /\ (~(RunBound /\ UntilAborted) \/ fs[x].o \notin Procs \/ pc[fs[x].o] \notin Holding)
                                /\ fs' = [fs EXCEPT ![x].st = TRUE]
           /\ UNCHANGED <<pc, attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, mem, wrote, bad, badRm>>

Die(p) == /\ Crash /\ pc[p] \notin {"dead", "idle"} /\ (CrashMidCreate \/ pc[p] \notin {"aWrite", "bWrite"})
          /\ Goto(p, "dead")
          /\ UNCHANGED <<attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, closed, fs, mem, wrote, bad, badRm>>

Close(p) == /\ ~aborted[p] /\ pc[p] # "dead" /\ aborted' = [aborted EXCEPT ![p] = TRUE]
            /\ UNCHANGED <<pc, attempt, bpath, bseen, bowner, failing, reply, attempted, closed, fs, mem, wrote, bad, badRm>>

CloseEnd(p) == /\ aborted[p] /\ ~closed[p] /\ pc[p] = "idle" /\ closed' = [closed EXCEPT ![p] = TRUE]
               /\ UNCHANGED <<pc, attempt, bpath, bseen, bowner, failing, reply, attempted, aborted, fs, mem, wrote, bad, badRm>>

\* The steps of a process that always happen once enabled: file operations and awaits that finish.
Proc(p) == Begin(p) \/ AOpen(p) \/ AWrite(p) \/ ALook(p) \/ ORm(p) \/ BOpen(p) \/ BWrite(p) \/ BLook(p)
           \/ BRead(p) \/ BRm(p) \/ BRmClaim(p) \/ Run(p) \/ AbortWait(p) \/ After(p) \/ WriteTmp(p)
           \/ Rename(p) \/ Release(p) \/ RelRm(p) \/ CloseEnd(p)

Next == \/ AgeDead \/ AgeSlow
        \/ \E p \in Procs : Start(p) \/ Proc(p) \/ Respond(p) \/ Die(p) \/ Close(p)
        \/ UNCHANGED vars
\* Retry (the liveness configs): a live session keeps trying until it has run (a run_end comes again), and the model answers.
Spec == /\ Init /\ [][Next]_vars /\ WF_vars(AgeDead)
        /\ \A p \in Procs : WF_vars(Proc(p)) /\ (Retry => WF_vars(Start(p)) /\ WF_vars(Respond(p)))

\* 1. At most one process is between acquiring the lock and the end of its write (read, model, write).
OneWriter == Cardinality({p \in Procs : pc[p] \in Holding}) <= 1
\* 2. MEMORY.md is never partly written, so a reader at any moment sees a whole file.
NoPartialRead == mem # "partial"
\* 3. A live process that is no longer consolidating (ended, failed, aborted, locked) has left no lock or claim behind.
LockReleased == \A p \in Procs : pc[p] = "idle" => \A x \in DOMAIN fs : fs[x].o # p
\* 4. A cancelled or failed consolidation (abort seen, or a reply with stop != "stop") never wrote MEMORY.md.
NoWriteWhenBad == \A p \in Procs : bad[p] => ~wrote[p]
\* 5. A release removes only its own run's lock.
ReleaseOnlyMine == ~badRm
\* 6. A session's close finishes, also when the model never answers and ignores the abort.
CloseFinishes == \A p \in Procs : aborted[p] ~> (closed[p] \/ pc[p] = "dead")
\* 7. No dead lock or dead claim blocks for good: a live session that keeps trying gets the lock and runs.
GetsLock == \A p \in Procs : (~attempted[p] /\ pc[p] # "dead") ~> (attempted[p] \/ aborted[p] \/ pc[p] = "dead")
\* The processes are interchangeable (safety configs only: symmetry is unsound for liveness).
Sym == Permutations(Procs)
\* A state constraint for the lock configs: no session closes (an abort fails a run the same way as a reply with stop != "stop").
NoClose == \A p \in Procs : ~aborted[p]
=============================================================================
