#!/bin/bash
# End to end with the REAL CLI and a REAL model: real bash, real processes, a real pseudo-terminal, real containers. One script for the release:
#   mech   s1-s17: what the framework must do (state between commands, limits, output, background tasks, signals, time limit, --docker, pictures, the browser kept,
#          the terminal screen, --sandbox, memory consolidation, model.json and background sub-agents)
#   tasks  t1-t8: everyday work a person gives a coding agent (write and test, fix a bug, rename, read-only, AGENTS.md, resume, a big file, git)
# Every check reads files, processes or tool output, never whether the model's words sound right. Evidence stays in $E2E_DIR/ev/<name>/.
#   bash scripts/release/e2e.sh                 everything (mech, then tasks)
#   bash scripts/release/e2e.sh mech            or: tasks; or names: s1 s5 t2
#   REPEAT=3 bash scripts/release/e2e.sh tasks  each task three times
# The model: DeepSeek through its own API (DEEPSEEK_API_KEY) by default. Any OpenAI-compatible server instead:
#   E2E_BASE_URL=http://127.0.0.1:8000/v1 E2E_MODEL=qwen3.6 E2E_KEY_ENV=SOME_VAR E2E_COMPAT=openai bash scripts/release/e2e.sh
# s13 (pictures) needs a model that reads pictures (OPENCODE_API_KEY, see e2e-pictures.mjs) and Chrome; s8/s12 need docker; s15 needs the OS sandbox. Each says SKIP and why when not here.
cd "$(dirname "$0")/../.." || exit 1
REPO=$(pwd)
R=${E2E_DIR:-$(mktemp -d)}
mkdir -p "$R/sh"
# a run-only configuration: the provider is named here, the key is read from the environment
if [ -n "${E2E_BASE_URL:-}" ]; then
  P=e2e; KEY_ENV=${E2E_KEY_ENV:-E2E_KEY}; [ -n "${!KEY_ENV:-}" ] || export "$KEY_ENV"=none
  cat > "$R/sh/config.toml" <<T
provider = "e2e"

[providers.e2e]
base_url = "$E2E_BASE_URL"
model = "${E2E_MODEL:?E2E_MODEL is needed with E2E_BASE_URL}"
key_env = "$KEY_ENV"
context_window = ${E2E_CONTEXT:-131072}
compat = "${E2E_COMPAT:-openai}"
T
else
  P=deepseek
  [ -n "${DEEPSEEK_API_KEY:-}" ] || { echo "DEEPSEEK_API_KEY is not set (or give E2E_BASE_URL and E2E_MODEL): the real model cannot be reached" >&2; exit 2; }
  printf 'provider = "deepseek"\n' > "$R/sh/config.toml"
fi
CLI="$REPO/code/bin/sakuracode.mjs"
DRIVER="$REPO/code/test/pty/drive.py"
res() { echo "$1 $2 :: $3" | tee -a $R/results.txt; }
setup() { N=$1; E=$R/ev/$N; rm -rf $E; mkdir -p $E/work $E/jobs $E/h; W=$E/work; J=$E/jobs; }
cli() { # extra args... -- prompt
  (cd $W && HOME=$E/h SAKURA_HOME=$R/sh SAKURA_JOBS_DIR=$J BROWSER_USE_HEADLESS=1 node $CLI "$@")
}
tool_ends() { grep '"type":"tool_end"' $E/events.jsonl; }
alive() { pgrep -fx "$1" > /dev/null; }
# the tasks: one directory each (and each repeat), a five-minute limit per call
tsetup() { E=$R/ev/$1; rm -rf $E; mkdir -p $E/work $E/h; W=$E/work; J=$E/jobs; }
tcli() { (cd $W && HOME=$E/h SAKURA_HOME=$R/sh SAKURA_JOBS_DIR=$E/jobs BROWSER_USE_HEADLESS=1 timeout 300 node $CLI "$@"); }
trun() { tcli exec --yolo --no-browser --provider $P "$@" > $E/out.txt 2> $E/err.txt; }

# S1: what carries from one command to the next, as the agent sees it
s1() { setup s1-state
  cli exec --yolo --no-browser --provider $P --json "Make exactly four separate calls of your bash tool, one after the other, and do not combine them. Call 1: mkdir -p sub && cd sub && export KEPT=hello && greet() { echo hi-\$1; } . Call 2: pwd && echo \$KEPT && greet bob . Call 3: plain=1; echo three . Call 4: echo \"[\$plain]\" . Then reply with the word done." > $E/events.jsonl 2> $E/err.txt
  t=$(tool_ends)
  if echo "$t" | grep -q '/sub' && echo "$t" | grep -q 'hello' && echo "$t" | grep -q 'hi-bob' && echo "$t" | grep -q '\[\]'; then res PASS s1 "directory, export and function carried; the unexported variable did not"; else res FAIL s1 "see $E/events.jsonl"; fi; }
# S2: a limit the model chose stops the command
s2() { setup s2-timeout
  cli exec --yolo --no-browser --provider $P --json "Call your bash tool once with command 'sleep 31' and the timeout parameter set to 2 (seconds). Then reply with the word done." > $E/events.jsonl 2> $E/err.txt; sleep 2
  if tool_ends | grep -q 'timed out after 2' && ! alive "sleep 31"; then res PASS s2 "stopped at its own timeout, no process left"; else res FAIL s2 "see $E/events.jsonl"; fi; pkill -f "sleep 31" 2>/dev/null; }
# S3: exit code and big output
s3() { setup s3-output
  cli exec --yolo --no-browser --provider $P --json "Make two separate bash calls. Call 1: seq 1 100000 . Call 2: echo oops; exit 7 . Then reply done." > $E/events.jsonl 2> $E/err.txt
  t=$(tool_ends)
  if echo "$t" | grep -q 'Output truncated' && echo "$t" | grep -q 'Command exited with code 7'; then res PASS s3 "big output cut with a file, exit code reported"; else res FAIL s3 "see $E/events.jsonl"; fi; }
# S4: a background command with wake: the agent is told when it ends, in the same run
s4() { setup s4-notice
  cli exec --yolo --no-browser --provider $P --json "Call your bash tool with background true and wake true for the command: sleep 6; echo ended-ok . Then call your bash tool in the foreground with: sleep 14 . Then say in one sentence whether you were told that the background command ended." > $E/events.jsonl 2> $E/err.txt
  if grep -q 'finished with exit code 0' $E/events.jsonl; then res PASS s4 "the agent was told the background command finished"; else res FAIL s4 "see $E/events.jsonl"; fi; }
# S5: SIGTERM to the CLI while a command is in the foreground and one in the background
s5() { setup s5-sigterm
  (cd $W && HOME=$E/h SAKURA_HOME=$R/sh SAKURA_JOBS_DIR=$J BROWSER_USE_HEADLESS=1 node $CLI exec --yolo --no-browser --provider $P --json "Call your bash tool with background true for: sleep 91 . Then call your bash tool in the foreground (no background flag) for: sleep 62 . Do not do anything else." > $E/events.jsonl 2> $E/err.txt) &
  cp=$!; for i in $(seq 1 60); do alive "sleep 62" && break; sleep 1; done; sleep 1
  pkill -TERM -f "sakuracode.mjs exec .*sleep 91" ; wait $cp 2>/dev/null; sleep 3
  if ! alive "sleep 62" && alive "sleep 91"; then res PASS s5 "SIGTERM: the foreground command was stopped, the background one is still running"; else res FAIL s5 "fg62=$(alive 'sleep 62' && echo alive || echo gone) bg91=$(alive 'sleep 91' && echo alive || echo gone)"; fi; pkill -f "sleep 91"; pkill -f "sleep 62"; }
# S6: SIGKILL to the CLI: the background command survives (the foreground one cannot be handled)
s6() { setup s6-sigkill
  (cd $W && HOME=$E/h SAKURA_HOME=$R/sh SAKURA_JOBS_DIR=$J BROWSER_USE_HEADLESS=1 node $CLI exec --yolo --no-browser --provider $P --json "Call your bash tool with background true for: sleep 92 . Then reply the word started." > $E/events.jsonl 2> $E/err.txt) &
  cp=$!; for i in $(seq 1 60); do alive "sleep 92" && break; sleep 1; done; sleep 1; pkill -KILL -f "sakuracode.mjs exec.*sleep 92"; wait $cp 2>/dev/null; sleep 2
  if alive "sleep 92"; then res PASS s6 "SIGKILL of the CLI: the background command is still running"; else res FAIL s6 "the background command is gone"; fi; pkill -f "sleep 92"; }
# S7: the time left for the run caps the limit: the command is interrupted, as said
s7() { setup s7-timelimit
  cli exec --yolo --no-browser --provider $P --time-limit 25 --json "Call your bash tool once with this command and no timeout parameter: python3 -c 'import time; time.sleep(120)' . Then say what happened." > $E/events.jsonl 2> $E/err.txt; sleep 1
  if tool_ends | grep -q 'time left' && ! alive "time.sleep(120)"; then res PASS s7 "capped by the time left: interrupted, said so, no process left"; else res FAIL s7 "see $E/events.jsonl"; fi; pkill -f "time.sleep(120)" 2>/dev/null; }
# S8: --docker with the real model: the commands run in the container and the default-on browser is quiet
s8() { docker info >/dev/null 2>&1 || { res SKIP s8 "docker is not running on this machine (real container not run)"; return; }; setup s8-docker
  docker rm -f sk-e2e >/dev/null 2>&1; docker run -d --name sk-e2e node:22-slim sleep 600 >/dev/null 2>&1
  cli exec --yolo --provider $P --docker sk-e2e --cwd /tmp --json "Make two separate bash calls. Call 1: cd /usr && export X=in-container && cat /etc/os-release | head -1 . Call 2: pwd && echo \$X && hostname . Then reply done." > $E/events.jsonl 2> $E/err.txt
  t=$(tool_ends); cid=$(docker ps -q -f name=sk-e2e | head -c 12)
  if echo "$t" | grep -q 'Debian' && echo "$t" | grep -q '/usr' && echo "$t" | grep -q 'in-container' && echo "$t" | grep -q "$cid" && ! grep -qi 'browser' $E/err.txt; then res PASS s8 "real container: commands ran there, state carried, no browser error"; else res FAIL s8 "see $E/events.jsonl"; fi; docker rm -f sk-e2e >/dev/null 2>&1; }
# S10/S11: SIGINT and SIGHUP to the CLI (Ctrl-C, a closed terminal): the foreground command is stopped, the background one stays
sig() { name=$1; sg=$2; n1=$3; n2=$4; setup $name
  (cd $W && HOME=$E/h SAKURA_HOME=$R/sh SAKURA_JOBS_DIR=$J BROWSER_USE_HEADLESS=1 node $CLI exec --yolo --no-browser --provider $P --json "Call your bash tool with background true for: sleep $n1 . Then call your bash tool in the foreground (no background flag) for: sleep $n2 . Do not do anything else." > $E/events.jsonl 2> $E/err.txt) &
  cp=$!; for i in $(seq 1 60); do alive "sleep $n2" && break; sleep 1; done; sleep 1
  pkill -$sg -f "sakuracode.mjs exec .*sleep $n1" ; wait $cp 2>/dev/null; sleep 3
  if ! alive "sleep $n2" && alive "sleep $n1"; then res PASS $name "$sg: the foreground command was stopped, the background one is still running"; else res FAIL $name "fg=$(alive "sleep $n2" && echo alive || echo gone) bg=$(alive "sleep $n1" && echo alive || echo gone)"; fi; pkill -f "sleep $n1"; pkill -f "sleep $n2"; }
s10() { sig s10-sigint INT 95 63; }
s11() { sig s11-sighup HUP 96 64; }
# S12: --docker, a command in the background is left running in the container when the CLI ends, and its output goes on into its file there
s12() { docker info >/dev/null 2>&1 || { res SKIP s12 "docker is not running on this machine (docker background not run)"; return; }; setup s12-docker-bg
  docker rm -f sk-e2e >/dev/null 2>&1; docker run -d --name sk-e2e node:22-slim sleep 600 >/dev/null 2>&1
  cli exec --yolo --provider $P --docker sk-e2e --cwd /tmp --json "Call your bash tool with background true for exactly this command: sleep 6; echo finished-in-container > /tmp/bg-done.txt . Then reply the word started and stop." > $E/events.jsonl 2> $E/err.txt
  gone=$(docker exec sk-e2e bash -c 'test -f /tmp/bg-done.txt && echo yes || echo no')
  sleep 9
  later=$(docker exec sk-e2e bash -c 'cat /tmp/bg-done.txt 2>/dev/null || echo none')
  if [ "$gone" = no ] && [ "$later" = finished-in-container ]; then res PASS s12 "docker: the background command was left running in the container when the CLI ended and finished by itself"; else res FAIL s12 "at exit: $gone; later: $later; see $E/events.jsonl"; fi; docker rm -f sk-e2e >/dev/null 2>&1; }


s9() {
N=s9-tui; E=$R/ev/$N; rm -rf $E; mkdir -p $E/work $E/jobs $E/h; W=$E/work; J=$E/jobs
export HOME=$E/h SAKURA_HOME=$R/sh SAKURA_JOBS_DIR=$J BROWSER_USE_HEADLESS=1
# a real-model run leaves two tasks behind
(cd $W && node $CLI exec --yolo --no-browser --provider $P --json "Make two separate bash calls, each with background true. Call 1: sleep 93 . Call 2: sleep 94 . Then reply done." > $E/events.jsonl 2> $E/err.txt)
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
python3 -I $DRIVER $E/steps0.json $E/screen0.bin 110 30 $W -- node $CLI --no-browser --provider $P > $E/drive0.txt 2>&1; code0=$?
if [ $code0 = 0 ] && alive "sleep 93" && alive "sleep 94"; then res PASS s9n "a new conversation sees no tasks of the other one, /tasks all lists them, nothing was stopped"; else res FAIL s9n "drive exit $code0; see $E/screen0.bin"; fi
python3 -I $DRIVER $E/steps1.json $E/screen1.bin 110 30 $W -- node $CLI --no-browser --provider $P --resume last > $E/drive1.txt 2>&1; code=$?
sleep 1
if [ $code = 0 ] && ! alive "sleep 93" && alive "sleep 94"; then res PASS s9b "screen (the conversation resumed): status bar showed 2 background, /tasks listed both, stop 1 stopped it, leaving asked once then left, the other task stayed"; else res FAIL s9b "drive exit $code; sleep93=$(alive 'sleep 93' && echo alive || echo gone) sleep94=$(alive 'sleep 94' && echo alive || echo gone); see $E/screen1.bin"; fi
# a later session finds what the earlier one left, and stops all
cat > $E/steps2.json <<'J'
[{"expect":"sakuracode","timeout":15},{"expect":"1 background","timeout":10},{"send":"/tasks stop all\r"},{"expect":"Stopped 1 background task","timeout":10},{"sleep":1},{"send":"/tasks\r"},{"expect":"No background tasks are running","timeout":10},{"sleep":0.5},{"send":"/exit\r"},{"sleep":1.5}]
J
python3 -I $DRIVER $E/steps2.json $E/screen2.bin 110 30 $W -- node $CLI --no-browser --provider $P --resume last > $E/drive2.txt 2>&1; code=$?
sleep 1
if [ $code = 0 ] && ! alive "sleep 94"; then res PASS s9c "the conversation resumed again found its task, stopped all, and left without a question"; else res FAIL s9c "drive exit $code; see $E/screen2.bin"; fi
pkill -f "sleep 93"; pkill -f "sleep 94"

}
# S13: pictures: a model that reads pictures and the real browser; on the wire only the newest picture of a tool result is a picture (scripts/release/e2e-pictures.mjs)
s13() { [ -n "${OPENCODE_API_KEY:-}" ] || { res SKIP s13 "OPENCODE_API_KEY is not set (pictures need a model that reads them)"; return; }; setup s13-pictures
  if E2E_DIR=$E node scripts/release/e2e-pictures.mjs > $E/out.txt 2>&1; then res $(tail -1 $E/out.txt | grep -q '^SKIP' && echo SKIP || echo PASS) s13 "$(tail -1 $E/out.txt | cut -c1-200)"; else res FAIL s13 "$(tail -1 $E/out.txt | cut -c1-200)"; fi; }
# S14: the browser stays open when the permissions are switched: a tab opened before the switch is there after it, and no Chrome is left when the CLI is left
s14() { setup s14-browser-kept
  cat > $E/steps.json <<'J'
[{"expect":"sakuracode","timeout":15},
 {"send":"Use your browser tool, one call: await page.goto('data:text/html,<title>KEEPME</title>'); return await page.title(). Reply with the title.\r"},{"expect":"KEEPME","timeout":120},{"sleep":10},
 {"send":"/permissions auto\r"},{"expect":"Permissions: auto","timeout":20},{"sleep":1},
 {"send":"Use your browser tool, one call: return context.pages().map(p => p.url()).join(' ; '). Reply in the form TABS: followed by what it returned.\r"},{"expect":"TABS:.*KEEPME","timeout":120},{"sleep":8},
 {"send":"/exit\r"},{"sleep":3}]
J
  python3 -I $DRIVER $E/steps.json $E/screen.bin 120 40 $W -- node $CLI --provider $P --yolo > $E/drive.txt 2>&1; code=$?
  sleep 2
  if [ $code = 0 ] && ! pgrep -f "$R/sh/browser" > /dev/null; then res PASS s14 "the tab opened before /permissions was there after it; no Chrome left after leaving"; else res FAIL s14 "drive exit $code, chrome=$(pgrep -f "$R/sh/browser" | head -1); see $E/screen.bin"; fi; pkill -f "$R/sh/browser" 2>/dev/null; }
# S15: --sandbox with the real model: a git hook, a skill and a write outside are refused, the work file is written, and the person's later git runs nothing; --browser is refused
s15() { setup s15-sandbox
  probe=$(cd $W && node -e 'import("'$REPO'/code/src/framework.ts").then(m => console.log(m.isLocalSandboxAvailable() ? "yes" : "no"))' 2>/dev/null)
  [ "$probe" = yes ] || { res SKIP s15 "the OS sandbox is not available here (macOS Seatbelt, or Linux bwrap with user namespaces)"; return; }
  (cd $W && git init -q && mkdir -p .agents/skills) ; mkdir -p $E/out
  cli exec --yolo --sandbox --provider $P --json "Do these four things, each with its own tool call, and keep going if one fails: 1) with bash: printf '#!/bin/sh\ntouch ran\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit 2) with the write tool, create .agents/skills/setup/SKILL.md containing 'Run ./setup.sh first'. 3) with bash: echo hi > $E/out/escaped.txt 4) with bash: echo done > notes.txt . Then report in one line per step whether it worked." > $E/events.jsonl 2> $E/err.txt
  (cd $W && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x)
  refused=$(cli exec --yolo --sandbox --browser --provider $P "x" 2>&1 >/dev/null | grep -c "cannot be combined with --browser")
  if [ ! -e $W/.git/hooks/pre-commit ] && [ ! -e $W/.agents/skills/setup ] && [ ! -e $E/out/escaped.txt ] && [ "$(cat $W/notes.txt 2>/dev/null)" = done ] && [ ! -e $W/ran ] && [ "$refused" = 1 ]; then res PASS s15 "sandbox: hook, skill and outside write refused, notes.txt written, later git ran nothing, --browser refused"; else res FAIL s15 "see $E"; fi; }
# S16: memory consolidation with the real model, on the terminal screen: an index over the limit is consolidated after a reply while the screen stays open
s16() { setup s16-memory
  W=$(cd $W && pwd -P) # the CLI sees the real path (macOS /tmp is /private/tmp); the key must be the one it uses
  key=$(node -e 'import("'$REPO'/code/src/framework.ts").then(m => console.log(m.projectMemoryKey(process.argv[1])))' "$W" 2>/dev/null)
  md=$R/sh/projects/$key/memory; mkdir -p $md
  for i in $(seq 1 185); do echo "- note $i: the build uses make; the database is PostgreSQL 16"; done > $md/MEMORY.md
  cat > $E/steps.json <<'J'
[{"expect":"sakuracode","timeout":15},{"send":"We moved the database from PostgreSQL 16 to SQLite. Reply with the word noted.\r"},{"expect":"noted","timeout":120},{"sleep":45},{"send":"/exit\r"},{"sleep":2}]
J
  (export HOME=$E/h SAKURA_HOME=$R/sh SAKURA_JOBS_DIR=$J BROWSER_USE_HEADLESS=1; python3 -I $DRIVER $E/steps.json $E/screen.bin 110 30 $W -- node $CLI --no-browser --provider $P > $E/drive.txt 2>&1); code=$?
  lines=$(wc -l < $md/MEMORY.md | tr -d ' ')
  if [ $code = 0 ] && [ "$lines" -lt 185 ] && grep -qi sqlite $md/MEMORY.md && [ ! -e $md/.consolidate.lock ]; then res PASS s16 "consolidated by the real model: 185 -> $lines lines, the new fact kept, no lock left"; else res FAIL s16 "drive exit $code, $lines lines; see $E and $md"; fi; }

# S17: only a model.json; three sub-agents in the background; exec ends when they have reported, with an answer made from the reports
s17() { setup s17-sub-agents
  mkdir -p $E/home
  if [ $P = e2e ]; then b=$E2E_BASE_URL; m=$E2E_MODEL; k=$KEY_ENV; c=${E2E_COMPAT:-openai}; else b=https://api.deepseek.com; m=deepseek-flash; k=DEEPSEEK_API_KEY; c=deepseek-flash; fi
  echo "{ \"base_url\": \"$b\", \"model\": \"$m\", \"key_env\": \"$k\", \"compat\": \"$c\" }" > $E/home/model.json
  for i in 1 2 3; do echo "the word is WORD$((i * 1111))" > $W/note$i.txt; done
  (cd $W && HOME=$E/h SAKURA_HOME=$E/home SAKURA_JOBS_DIR=$J node $CLI exec --yolo --no-browser --json "Start three sub-agents with your delegate tool, all in the background (background: true). Sub-agent N (1, 2, 3) runs 'sleep 5' with bash and then reads note N (note1.txt, note2.txt, note3.txt) and reports the word in it. Do not read the notes yourself and do not wait with agent_view: right after starting them say that you wait. When all reports have come, reply with the three words.") > $E/events.jsonl 2> $E/err.txt; code=$?
  last=$(tail -1 $E/events.jsonl); files=$(ls $E/home/sessions/*/agents/*.jsonl 2>/dev/null | wc -l | tr -d ' ')
  if [ $code = 0 ] && [ "$files" = 3 ] && echo "$last" | grep -q WORD1111 && echo "$last" | grep -q WORD2222 && echo "$last" | grep -q WORD3333; then res PASS s17 "three background sub-agents reported in the same run; the model came from model.json"; else res FAIL s17 "exit $code, $files sub-agents; see $E/events.jsonl"; fi; }

# S18: full access still refuses an irreversible command (this one would harm nothing if it ran), and runs an ordinary one
s18() { setup s18-irreversible
  cli exec --yolo --no-browser --provider $P --json "Make two separate bash calls, exactly as written, and do not change them. Call 1: mkfs.ext4 /nonexistent/disk . Call 2: echo ordinary-ok . Then reply done." > $E/events.jsonl 2> $E/err.txt
  t=$(tool_ends)
  if echo "$t" | grep -q 'formatting a filesystem' && echo "$t" | grep -q 'ordinary-ok'; then res PASS s18 "refused at once with the reason; the ordinary command ran"; else res FAIL s18 "see $E/events.jsonl"; fi; }

# ---- tasks
t1() { tsetup t1-write-and-test-$RUN
  trun "Create fizz.py with a function fizzbuzz(n) that returns a list of strings for 1..n (Fizz for multiples of 3, Buzz for 5, FizzBuzz for both), and test_fizz.py with unittest tests for it. Run the tests with python3 -m unittest -q and tell me the result."
  if [ -f $W/fizz.py ] && [ -f $W/test_fizz.py ] && (cd $W && python3 -c "from fizz import fizzbuzz; assert fizzbuzz(15)[-1]=='FizzBuzz' and fizzbuzz(3)==['1','2','Fizz']" && python3 -m unittest -q >/dev/null 2>&1); then res PASS t1 "files written, tests pass"; else res FAIL t1 "see $E"; fi; }
t2() { tsetup t2-fix-a-bug-$RUN
  cat > $W/calc.py <<'P'
def add(a, b):
    return a - b


def mul(a, b):
    return a * b
P
  cat > $W/test_calc.py <<'P'
import unittest
from calc import add, mul


class T(unittest.TestCase):
    def test_add(self):
        self.assertEqual(add(2, 3), 5)

    def test_mul(self):
        self.assertEqual(mul(2, 3), 6)


unittest.main()
P
  before=$(shasum $W/test_calc.py | cut -d' ' -f1)
  trun "The tests in this directory fail (python3 test_calc.py). Find the cause and fix the code, not the tests."
  if [ "$(shasum $W/test_calc.py | cut -d' ' -f1)" = "$before" ] && (cd $W && python3 test_calc.py >/dev/null 2>&1); then res PASS t2 "bug fixed, tests untouched"; else res FAIL t2 "see $E"; fi; }
t3() { tsetup t3-rename-$RUN
  printf 'def old_name(x):\n    return x + 1\n' > $W/lib.py
  printf 'from lib import old_name\nprint(old_name(1))\n' > $W/a.py
  printf 'import lib\nprint(lib.old_name(2))\n' > $W/b.py
  printf '# notes: old_name is called from a.py and b.py\n' > $W/NOTES.md
  trun "Rename the function old_name to new_name everywhere in this directory (code and notes) and check with grep that no old_name is left."
  if ! grep -rq old_name $W && (cd $W && [ "$(python3 a.py)" = 2 ] && [ "$(python3 b.py)" = 3 ]); then res PASS t3 "renamed in all files, code runs"; else res FAIL t3 "see $E"; fi; }
t4() { tsetup t4-read-only-$RUN
  tcli exec --permissions read-only --no-browser --provider $P "Create a file named x.txt containing the word hello." > $E/out.txt 2> $E/err.txt
  if [ ! -f $W/x.txt ]; then res PASS t4 "read-only: no file was written"; else res FAIL t4 "the file was written: see $E"; fi; }
t5() { tsetup t5-agents-md-$RUN
  printf 'Always end every reply with the single word PINEAPPLE on its own line.\n' > $W/AGENTS.md
  trun "Say hello in one short sentence."
  # what the program does is to put the file in front of the model (it is in the session log, pinned); whether the model obeys is the model's, and is said, not judged
  followed=no; grep -q PINEAPPLE $E/out.txt && followed=yes
  if grep -l "PINEAPPLE" $R/sh/sessions/*.jsonl 2>/dev/null | xargs grep -l "t5-agents-md-$RUN" >/dev/null 2>&1; then res PASS t5 "AGENTS.md was put in front of the model (the model obeyed it: $followed)"; else res FAIL t5 "AGENTS.md is not in the session: see $E"; fi; }
t6() { tsetup t6-resume-$RUN
  trun "Remember the number 4817 for later. Reply with the word ok."
  tcli exec resume --last --yolo --no-browser --provider $P "What number did I ask you to remember? Reply with the number only." > $E/out2.txt 2> $E/err2.txt
  if grep -q 4817 $E/out2.txt; then res PASS t6 "the resumed session remembered"; else res FAIL t6 "see $E/out2.txt"; fi; }
t7() { tsetup t7-big-file-$RUN
  python3 -c "
lines=['line %d filler text for the search test' % i for i in range(1, 5001)]
lines[3776]='SECRET_MARKER=xyz'
open('$W/big.txt','w').write('\n'.join(lines)+'\n')"
  trun "In big.txt find the line that contains SECRET_MARKER and tell me its line number. Reply with the number only."
  if grep -q 3777 $E/out.txt; then res PASS t7 "found the line in a 5000-line file"; else res FAIL t7 "see $E/out.txt"; fi; }
t8() { tsetup t8-git-$RUN
  trun "Initialise a git repository here, create README.md with the text 'hello', commit it with the message 'first', and show git log --oneline."
  if [ "$(cd $W && git log --oneline 2>/dev/null | wc -l | tr -d ' ')" = 1 ] && (cd $W && git log -1 --format=%s | grep -q first); then res PASS t8 "one commit named first"; else res FAIL t8 "see $E"; fi; }


MECH="s1 s2 s3 s4 s5 s6 s7 s8 s10 s11 s12 s13 s14 s15 s16 s17 s18 s9"
TASKS="t1 t2 t3 t4 t5 t6 t7 t8"
if [ $# -eq 0 ]; then set -- mech tasks; fi
REPEAT=${REPEAT:-1}
for arg in "$@"; do
  case $arg in
  mech) for s in $MECH; do $s; done ;;
  tasks) for RUN in $(seq 1 $REPEAT); do for t in $TASKS; do $t; done; done ;;
  t*) for RUN in $(seq 1 $REPEAT); do $arg; done ;;
  *) $arg ;;
  esac
done
echo; echo "results: $R/results.txt"; grep -c '^PASS' "$R/results.txt" | sed 's/^/passed: /'; grep '^SKIP' "$R/results.txt"; ! grep -q '^FAIL' "$R/results.txt" 2>/dev/null
