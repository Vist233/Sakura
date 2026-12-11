#!/bin/bash
# End to end with the REAL CLI, a REAL model (DeepSeek Flash through the opencode provider: needs OPENCODE_API_KEY), real bash, real processes, a real
# container (--docker) and a real pseudo-terminal. Part of the release tier (scripts/tiers.mjs release). Evidence stays in $E2E_DIR/ev/<scenario>/.
#   sh scripts/release/e2e-real.sh            all scenarios
#   sh scripts/release/e2e-real.sh s1 s5 s9   some of them
# Scenarios: s1 state between commands; s2 the model's own timeout; s3 big output and an exit code; s4 the end of a background command is told; s5/s6/s10/s11
# TERM/KILL/INT/HUP to the CLI (the foreground command stops, the background one stays); s7 the time left for the run; s8 --docker; s12 --docker background;
# s13 pictures (a model that reads pictures, the real browser: one picture on the wire); s9 the terminal screen (status bar, /tasks, stop, the question on leaving, a later session finds the tasks).
cd "$(dirname "$0")/../.." || exit 1
REPO=$(pwd)
[ -n "$OPENCODE_API_KEY" ] || { echo "OPENCODE_API_KEY is not set: the real model cannot be reached" >&2; exit 2; }
R=${E2E_DIR:-$(mktemp -d)}
mkdir -p "$R/sh"
# a run-only configuration: the provider is named here, the key is read from the environment
cat > "$R/sh/config.toml" <<'T'
provider = "ds-flash"

[providers.ds-flash]
base_url = "https://opencode.ai/zen/go/v1"
model = "deepseek-v4.1-flash"
key_env = "OPENCODE_API_KEY"
context_window = 1000000
compat = "deepseek-flash"
images = false
session_header = "x-opencode-session"
T
CLI="$REPO/code/bin/sakuracode.mjs"
DRIVER="$REPO/code/test/pty/drive.py"
res() { echo "$1 $2 :: $3" | tee -a $R/results.txt; }
setup() { N=$1; E=$R/ev/$N; rm -rf $E; mkdir -p $E/work $E/jobs $E/h; W=$E/work; J=$E/jobs; }
cli() { # extra args... -- prompt
  (cd $W && HOME=$E/h SAKURA_HOME=$R/sh SAKURA_JOBS_DIR=$J BROWSER_USE_HEADLESS=1 node $CLI "$@")
}
tool_ends() { grep '"type":"tool_end"' $E/events.jsonl; }
alive() { pgrep -fx "$1" > /dev/null; }

# S1: what carries from one command to the next, as the agent sees it
s1() { setup s1-state
  cli exec --yolo --no-browser --provider ds-flash --json "Make exactly four separate calls of your bash tool, one after the other, and do not combine them. Call 1: mkdir -p sub && cd sub && export KEPT=hello && greet() { echo hi-\$1; } . Call 2: pwd && echo \$KEPT && greet bob . Call 3: plain=1; echo three . Call 4: echo \"[\$plain]\" . Then reply with the word done." > $E/events.jsonl 2> $E/err.txt
  t=$(tool_ends)
  if echo "$t" | grep -q '/sub' && echo "$t" | grep -q 'hello' && echo "$t" | grep -q 'hi-bob' && echo "$t" | grep -q '\[\]'; then res PASS s1 "directory, export and function carried; the unexported variable did not"; else res FAIL s1 "see $E/events.jsonl"; fi; }
# S2: a limit the model chose stops the command
s2() { setup s2-timeout
  cli exec --yolo --no-browser --provider ds-flash --json "Call your bash tool once with command 'sleep 31' and the timeout parameter set to 2 (seconds). Then reply with the word done." > $E/events.jsonl 2> $E/err.txt; sleep 2
  if tool_ends | grep -q 'timed out after 2' && ! alive "sleep 31"; then res PASS s2 "stopped at its own timeout, no process left"; else res FAIL s2 "see $E/events.jsonl"; fi; pkill -f "sleep 31" 2>/dev/null; }
# S3: exit code and big output
s3() { setup s3-output
  cli exec --yolo --no-browser --provider ds-flash --json "Make two separate bash calls. Call 1: seq 1 100000 . Call 2: echo oops; exit 7 . Then reply done." > $E/events.jsonl 2> $E/err.txt
  t=$(tool_ends)
  if echo "$t" | grep -q 'Output truncated' && echo "$t" | grep -q 'Command exited with code 7'; then res PASS s3 "big output cut with a file, exit code reported"; else res FAIL s3 "see $E/events.jsonl"; fi; }
# S4: a background command with wake: the agent is told when it ends, in the same run
s4() { setup s4-notice
  cli exec --yolo --no-browser --provider ds-flash --json "Call your bash tool with background true and wake true for the command: sleep 6; echo ended-ok . Then call your bash tool in the foreground with: sleep 14 . Then say in one sentence whether you were told that the background command ended." > $E/events.jsonl 2> $E/err.txt
  if grep -q 'finished with exit code 0' $E/events.jsonl; then res PASS s4 "the agent was told the background command finished"; else res FAIL s4 "see $E/events.jsonl"; fi; }
# S5: SIGTERM to the CLI while a command is in the foreground and one in the background
s5() { setup s5-sigterm
  (cd $W && HOME=$E/h SAKURA_HOME=$R/sh SAKURA_JOBS_DIR=$J BROWSER_USE_HEADLESS=1 node $CLI exec --yolo --no-browser --provider ds-flash --json "Call your bash tool with background true for: sleep 91 . Then call your bash tool in the foreground (no background flag) for: sleep 62 . Do not do anything else." > $E/events.jsonl 2> $E/err.txt) &
  cp=$!; for i in $(seq 1 60); do alive "sleep 62" && break; sleep 1; done; sleep 1
  pkill -TERM -f "sakuracode.mjs exec .*sleep 91" ; wait $cp 2>/dev/null; sleep 3
  if ! alive "sleep 62" && alive "sleep 91"; then res PASS s5 "SIGTERM: the foreground command was stopped, the background one is still running"; else res FAIL s5 "fg62=$(alive 'sleep 62' && echo alive || echo gone) bg91=$(alive 'sleep 91' && echo alive || echo gone)"; fi; pkill -f "sleep 91"; pkill -f "sleep 62"; }
# S6: SIGKILL to the CLI: the background command survives (the foreground one cannot be handled)
s6() { setup s6-sigkill
  (cd $W && HOME=$E/h SAKURA_HOME=$R/sh SAKURA_JOBS_DIR=$J BROWSER_USE_HEADLESS=1 node $CLI exec --yolo --no-browser --provider ds-flash --json "Call your bash tool with background true for: sleep 92 . Then reply the word started." > $E/events.jsonl 2> $E/err.txt) &
  cp=$!; for i in $(seq 1 60); do alive "sleep 92" && break; sleep 1; done; sleep 1; pkill -KILL -f "sakuracode.mjs exec.*sleep 92"; wait $cp 2>/dev/null; sleep 2
  if alive "sleep 92"; then res PASS s6 "SIGKILL of the CLI: the background command is still running"; else res FAIL s6 "the background command is gone"; fi; pkill -f "sleep 92"; }
# S7: the time left for the run caps the limit: the command is interrupted, as said
s7() { setup s7-timelimit
  cli exec --yolo --no-browser --provider ds-flash --time-limit 25 --json "Call your bash tool once with this command and no timeout parameter: python3 -c 'import time; time.sleep(120)' . Then say what happened." > $E/events.jsonl 2> $E/err.txt; sleep 1
  if tool_ends | grep -q 'time left' && ! alive "time.sleep(120)"; then res PASS s7 "capped by the time left: interrupted, said so, no process left"; else res FAIL s7 "see $E/events.jsonl"; fi; pkill -f "time.sleep(120)" 2>/dev/null; }
# S8: --docker with the real model: the commands run in the container and the default-on browser is quiet
s8() { docker info >/dev/null 2>&1 || { res SKIP s8 "docker is not running on this machine (real container not run)"; return; }; setup s8-docker
  docker rm -f sk-e2e >/dev/null 2>&1; docker run -d --name sk-e2e node:22-slim sleep 600 >/dev/null 2>&1
  cli exec --yolo --provider ds-flash --docker sk-e2e --cwd /tmp --json "Make two separate bash calls. Call 1: cd /usr && export X=in-container && cat /etc/os-release | head -1 . Call 2: pwd && echo \$X && hostname . Then reply done." > $E/events.jsonl 2> $E/err.txt
  t=$(tool_ends); cid=$(docker ps -q -f name=sk-e2e | head -c 12)
  if echo "$t" | grep -q 'Debian' && echo "$t" | grep -q '/usr' && echo "$t" | grep -q 'in-container' && echo "$t" | grep -q "$cid" && ! grep -qi 'browser' $E/err.txt; then res PASS s8 "real container: commands ran there, state carried, no browser error"; else res FAIL s8 "see $E/events.jsonl"; fi; docker rm -f sk-e2e >/dev/null 2>&1; }
# S10/S11: SIGINT and SIGHUP to the CLI (Ctrl-C, a closed terminal): the foreground command is stopped, the background one stays
sig() { name=$1; sg=$2; n1=$3; n2=$4; setup $name
  (cd $W && HOME=$E/h SAKURA_HOME=$R/sh SAKURA_JOBS_DIR=$J BROWSER_USE_HEADLESS=1 node $CLI exec --yolo --no-browser --provider ds-flash --json "Call your bash tool with background true for: sleep $n1 . Then call your bash tool in the foreground (no background flag) for: sleep $n2 . Do not do anything else." > $E/events.jsonl 2> $E/err.txt) &
  cp=$!; for i in $(seq 1 60); do alive "sleep $n2" && break; sleep 1; done; sleep 1
  pkill -$sg -f "sakuracode.mjs exec .*sleep $n1" ; wait $cp 2>/dev/null; sleep 3
  if ! alive "sleep $n2" && alive "sleep $n1"; then res PASS $name "$sg: the foreground command was stopped, the background one is still running"; else res FAIL $name "fg=$(alive "sleep $n2" && echo alive || echo gone) bg=$(alive "sleep $n1" && echo alive || echo gone)"; fi; pkill -f "sleep $n1"; pkill -f "sleep $n2"; }
s10() { sig s10-sigint INT 95 63; }
s11() { sig s11-sighup HUP 96 64; }
# S12: --docker, a command in the background is left running in the container when the CLI ends, and its output goes on into its file there
s12() { docker info >/dev/null 2>&1 || { res SKIP s12 "docker is not running on this machine (docker background not run)"; return; }; setup s12-docker-bg
  docker rm -f sk-e2e >/dev/null 2>&1; docker run -d --name sk-e2e node:22-slim sleep 600 >/dev/null 2>&1
  cli exec --yolo --provider ds-flash --docker sk-e2e --cwd /tmp --json "Call your bash tool with background true for exactly this command: sleep 6; echo finished-in-container > /tmp/bg-done.txt . Then reply the word started and stop." > $E/events.jsonl 2> $E/err.txt
  gone=$(docker exec sk-e2e bash -c 'test -f /tmp/bg-done.txt && echo yes || echo no')
  sleep 9
  later=$(docker exec sk-e2e bash -c 'cat /tmp/bg-done.txt 2>/dev/null || echo none')
  if [ "$gone" = no ] && [ "$later" = finished-in-container ]; then res PASS s12 "docker: the background command was left running in the container when the CLI ended and finished by itself"; else res FAIL s12 "at exit: $gone; later: $later; see $E/events.jsonl"; fi; docker rm -f sk-e2e >/dev/null 2>&1; }


s9() {
N=s9-tui; E=$R/ev/$N; rm -rf $E; mkdir -p $E/work $E/jobs $E/h; W=$E/work; J=$E/jobs
export HOME=$E/h SAKURA_HOME=$R/sh SAKURA_JOBS_DIR=$J BROWSER_USE_HEADLESS=1
# a real-model run leaves two tasks behind
(cd $W && node $CLI exec --yolo --no-browser --provider ds-flash --json "Make two separate bash calls, each with background true. Call 1: sleep 93 . Call 2: sleep 94 . Then reply done." > $E/events.jsonl 2> $E/err.txt)
grep -q "2 background tasks are still running" $E/err.txt && res PASS s9a "exec said two tasks stay running" || res FAIL s9a "$(tail -2 $E/err.txt)"
# the terminal screen: status bar, /tasks, stop one, leave with one still running (asked once, then leaves, the task stays)
cat > $E/steps1.json <<'J'
[{"expect":"sakuracode","timeout":15},{"expect":"2 background","timeout":10},{"sleep":0.5},
 {"send":"/tasks\r"},{"expect":"Background tasks \\(they keep running when you leave\\)","timeout":10},{"expect":"sleep 93","timeout":5},{"expect":"sleep 94","timeout":5},
 {"send":"/tasks stop 1\r"},{"expect":"Stopped 1 background task","timeout":10},{"sleep":1.5},
 {"send":"/exit\r"},{"expect":"Leave again to keep them running","timeout":10},{"sleep":0.5},
 {"send":"/exit\r"},{"sleep":1.5}]
J
# a NEW conversation does not see them (the tasks belong to the conversation that started them) and `/tasks all` does
cat > $E/steps0.json <<'J'
[{"expect":"sakuracode","timeout":15},{"sleep":1},{"send":"/tasks\r"},{"expect":"No background tasks are running","timeout":10},
 {"send":"/tasks all\r"},{"expect":"sleep 93","timeout":10},{"expect":"conversation","timeout":5},{"sleep":0.5},{"send":"/exit\r"},{"sleep":1.5}]
J
python3 -I $DRIVER $E/steps0.json $E/screen0.bin 110 30 $W -- node $CLI --no-browser --provider ds-flash > $E/drive0.txt 2>&1; code0=$?
if [ $code0 = 0 ] && alive "sleep 93" && alive "sleep 94"; then res PASS s9n "a new conversation sees no tasks of the other one, /tasks all lists them, nothing was stopped"; else res FAIL s9n "drive exit $code0; see $E/screen0.bin"; fi
python3 -I $DRIVER $E/steps1.json $E/screen1.bin 110 30 $W -- node $CLI --no-browser --provider ds-flash --resume last > $E/drive1.txt 2>&1; code=$?
sleep 1
if [ $code = 0 ] && ! alive "sleep 93" && alive "sleep 94"; then res PASS s9b "screen (the conversation resumed): status bar showed 2 background, /tasks listed both, stop 1 stopped it, leaving asked once then left, the other task stayed"; else res FAIL s9b "drive exit $code; sleep93=$(alive 'sleep 93' && echo alive || echo gone) sleep94=$(alive 'sleep 94' && echo alive || echo gone); see $E/screen1.bin"; fi
# a later session finds what the earlier one left, and stops all
cat > $E/steps2.json <<'J'
[{"expect":"sakuracode","timeout":15},{"expect":"1 background","timeout":10},{"send":"/tasks stop all\r"},{"expect":"Stopped 1 background task","timeout":10},{"sleep":1},{"send":"/tasks\r"},{"expect":"No background tasks are running","timeout":10},{"sleep":0.5},{"send":"/exit\r"},{"sleep":1.5}]
J
python3 -I $DRIVER $E/steps2.json $E/screen2.bin 110 30 $W -- node $CLI --no-browser --provider ds-flash --resume last > $E/drive2.txt 2>&1; code=$?
sleep 1
if [ $code = 0 ] && ! alive "sleep 94"; then res PASS s9c "the conversation resumed again found its task, stopped all, and left without a question"; else res FAIL s9c "drive exit $code; see $E/screen2.bin"; fi
pkill -f "sleep 93"; pkill -f "sleep 94"

}
# S13: pictures: a model that reads pictures and the real browser; on the wire only the newest picture of a tool result is a picture (scripts/release/e2e-pictures.mjs)
s13() { setup s13-pictures
  if E2E_DIR=$E node scripts/release/e2e-pictures.mjs > $E/out.txt 2>&1; then res PASS s13 "$(tail -1 $E/out.txt | cut -c1-200)"; else res FAIL s13 "$(tail -1 $E/out.txt | cut -c1-200)"; fi; }
# S14: the browser stays open when the permissions are switched: a tab opened before the switch is there after it, and no Chrome is left when the CLI is left
s14() { setup s14-browser-kept
  cat > $E/steps.json <<'J'
[{"expect":"sakuracode","timeout":15},
 {"send":"Use your browser tool, one call: await page.goto('data:text/html,<title>KEEPME</title>'); return await page.title(). Reply with the title.\r"},{"expect":"KEEPME","timeout":120},{"sleep":10},
 {"send":"/permissions auto\r"},{"expect":"Permissions: auto","timeout":20},{"sleep":1},
 {"send":"Use your browser tool, one call: return context.pages().map(p => p.url()).join(' ; '). Reply in the form TABS: followed by what it returned.\r"},{"expect":"TABS:.*KEEPME","timeout":120},{"sleep":8},
 {"send":"/exit\r"},{"sleep":3}]
J
  python3 -I $DRIVER $E/steps.json $E/screen.bin 120 40 $W -- node $CLI --provider ds-flash --yolo > $E/drive.txt 2>&1; code=$?
  sleep 2
  if [ $code = 0 ] && ! pgrep -f "$R/sh/browser" > /dev/null; then res PASS s14 "the tab opened before /permissions was there after it; no Chrome left after leaving"; else res FAIL s14 "drive exit $code, chrome=$(pgrep -f "$R/sh/browser" | head -1); see $E/screen.bin"; fi; pkill -f "$R/sh/browser" 2>/dev/null; }
if [ $# -eq 0 ]; then set -- s1 s2 s3 s4 s5 s6 s7 s8 s10 s11 s12 s13 s14 s9; fi
for s in "$@"; do $s; done
echo; echo "results: $R/results.txt"; ! grep -q '^FAIL' "$R/results.txt" 2>/dev/null
