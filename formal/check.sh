#!/bin/sh
# Checks the TLA+ models with TLC: today's rules pass, each old rule must be violated (which proves the model
# sees the bug it guards against). Needs Java 11+; tla2tools.jar is downloaded once, pinned by SHA-256.
# Without Java it skips, except in CI (CI set), where a skip fails.
set -u
cd "$(dirname "$0")"
ver=v1.7.4
sum=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
cache=${TLA_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/tla}
jar=$cache/tla2tools-$ver.jar
if ! command -v java >/dev/null 2>&1; then echo "formal: skipped, no java"; [ -z "${CI:-}" ] || exit 1; exit 0; fi
mkdir -p "$cache"
if [ ! -f "$jar" ]; then
  curl -fsSL -o "$jar.part" "https://github.com/tlaplus/tlaplus/releases/download/$ver/tla2tools.jar" && mv "$jar.part" "$jar"
fi
[ "$(shasum -a 256 "$jar" | cut -d' ' -f1)" = "$sum" ] || { echo "formal: tla2tools.jar checksum mismatch" >&2; exit 2; }
failed=0
check() { # config expect(pass|violates:<name>); the spec is the config's name up to the first "-" or "."
  spec=$(echo "$1" | sed 's/[-.].*//').tla
  meta=$(mktemp -d)
  out=$(java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -metadir "$meta" -config "$1" "$spec" 2>&1)
  rm -rf "$meta"
  case $2 in
  pass) echo "$out" | grep -q "No error has been found" && echo "ok    $1" || { echo "FAIL  $1"; failed=1; } ;;
  temporal:*) echo "$out" | grep -q "Temporal properties were violated" && echo "ok    $1: ${2#temporal:} (a temporal property) violated as expected" || { echo "FAIL  $1"; failed=1; } ;;
  *) echo "$out" | grep -q "${2#violates:} is violated" && echo "ok    $1: ${2#violates:} violated as expected" || { echo "FAIL  $1"; failed=1; } ;;
  esac
}
check ToolCalls.cfg pass                                   # today: effect once, one result per call, no effect after a 'cancelled' result
check ToolCalls-next-twice.cfg violates:EffectOnce         # before the memoized next: a wrapper calling next twice ran the tool twice
check ToolCalls-started-after.cfg violates:EffectOnce      # if tool_started were written after the effect
check ToolCalls-cancel-orphan.cfg violates:NoEffectAfterCancelled  # before 2026-12-03: a started tool that finished after the cancel was logged 'cancelled'
check Session.cfg pass                                     # today: a run only on the live session
check Session-no-tail-guard.cfg violates:RunOnLiveSession  # before 2026-12-01: a prompt in the run's tail
check Session-no-recheck.cfg violates:RunOnLiveSession     # idle compaction without the check after its await
check MemoryLock.cfg pass                                   # today (link creation + mtime identity + run bound): 3 runs that may die at any step
check MemoryLock-fallback.cfg pass                          # today without hard links (open wx + write + mtime identity): safe even on mid-create crash
check MemoryLock-run-bound.cfg pass                         # today with Slow = TRUE and RunBound = TRUE: half-lock timeout aborts before lock ages
check MemoryLock-live.cfg pass                              # today, 2 runs that may die anywhere: no dead lock or dead claim blocks for good (GetsLock)
check MemoryLock-close.cfg pass                             # a session close finishes, also when the model never answers
check MemoryLock-empty.cfg violates:OneWriter               # without hard links AND without mtime identity: a crash between open(wx) and write lets a second breaker remove the next empty lock
check MemoryLock-race.cfg violates:OneWriter                # before 2026-12-21: two runs break the same stale lock; the second rm deleted the first's new lock
check MemoryLock-race3.cfg violates:OneWriter               # before 2026-12-21: the lock released between EEXIST and the look; rm deleted a third run's new lock (no crash needed)
check MemoryLock-no-reread.cfg violates:OneWriter           # if the claim's winner removed the lock without reading it again
check MemoryLock-release-any.cfg violates:ReleaseOnlyMine   # before 2026-12-21: release removed the lock by path, also another run's after this slow run lost it
check MemoryLock-slow-release.cfg violates:ReleaseOnlyMine  # by design too: a slow run's release (look, then rm) can still remove a new lock taken between the two
check MemoryLock-fix-slow.cfg violates:OneWriter            # by design: a run slower than the lock's time loses the lock (a time lease without a fencing token)
check MemoryLock-dead-claim.cfg temporal:GetsLock           # if a dead claim were never broken, the lock would be stuck for good
check MemoryLock-in-place.cfg violates:NoPartialRead        # writing MEMORY.md in place instead of temp file + rename
check MemoryLock-no-finally.cfg violates:LockReleased       # no release in finally: a failed or aborted run leaves its lock
check MemoryLock-no-refuse.cfg violates:NoWriteWhenBad      # writing a reply whose stop is not "stop"
check MemoryLock-no-until-aborted.cfg temporal:CloseFinishes  # before 2026-12-21: close waited on a model that ignores the abort
check BackgroundJobs.cfg pass                                # today: all 7 shell/background/pid-reuse invariants (N=2, NPids=2)
check BackgroundJobs-cancel-background.cfg violates:CancelSparesBackground  # abort listener not removed after spawn grace
check BackgroundJobs-dispose-all.cfg violates:BackgroundSurvivesSessionEnd  # dispose killing background tasks too
check BackgroundJobs-limit-stops.cfg violates:DefaultLimitMoves             # default limit stopping instead of moving
check BackgroundJobs-moved-state.cfg violates:StateIsLastForeground         # moved command overwriting shell state
check BackgroundJobs-no-pid-check.cfg violates:TaskStopOnlyRecorded         # stopJobOn without startTime check
check BackgroundJobs-session-pid-no-check.cfg violates:SessionStopOnlyOwn   # exit hook / Running.kill without startTime check
check SubAgents.cfg pass                                     # today: maxRegistered, maxRunning, and no orphan foreground child on abort across openLog
check SubAgents-no-recheck.cfg violates:WithinMaxRunning     # before 2026-12-21: concurrent delegates passing checks before await openLog exceeded maxRunning
check SubAgents-no-abort-check.cfg violates:NoOrphanFgOnAbort # before 2026-12-21: parent abort during openLog left a foreground child running
exit $failed
