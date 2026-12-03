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
exit $failed
