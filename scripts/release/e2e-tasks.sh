#!/bin/bash
# Everyday tasks with the REAL CLI and a REAL model (DeepSeek Flash through opencode; needs OPENCODE_API_KEY): the kind of work a person gives a coding agent, each with a check that
# does not depend on what the model says. Release tier. Evidence in $E2E_DIR/ev/<task>/.
#   bash scripts/release/e2e-tasks.sh            all tasks, once
#   REPEAT=3 bash scripts/release/e2e-tasks.sh   each task three times
#   bash scripts/release/e2e-tasks.sh t2 t5      some of them
cd "$(dirname "$0")/../.." || exit 1
REPO=$(pwd)
[ -n "$OPENCODE_API_KEY" ] || { echo "OPENCODE_API_KEY is not set" >&2; exit 2; }
R=${E2E_DIR:-$(mktemp -d)}
mkdir -p "$R/sh"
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
res() { echo "$1 $2 :: $3" | tee -a $R/results.txt; }
setup() { E=$R/ev/$1; rm -rf $E; mkdir -p $E/work $E/h; W=$E/work; }
cli() { (cd $W && HOME=$E/h SAKURA_HOME=$R/sh SAKURA_JOBS_DIR=$E/jobs BROWSER_USE_HEADLESS=1 timeout 300 node $CLI "$@"); }
run() { cli exec --yolo --no-browser --provider ds-flash "$@" > $E/out.txt 2> $E/err.txt; }

t1() { setup t1-write-and-test-$N
  run "Create fizz.py with a function fizzbuzz(n) that returns a list of strings for 1..n (Fizz for multiples of 3, Buzz for 5, FizzBuzz for both), and test_fizz.py with unittest tests for it. Run the tests with python3 -m unittest -q and tell me the result."
  if [ -f $W/fizz.py ] && [ -f $W/test_fizz.py ] && (cd $W && python3 -c "from fizz import fizzbuzz; assert fizzbuzz(15)[-1]=='FizzBuzz' and fizzbuzz(3)==['1','2','Fizz']" && python3 -m unittest -q >/dev/null 2>&1); then res PASS t1 "files written, tests pass"; else res FAIL t1 "see $E"; fi; }
t2() { setup t2-fix-a-bug-$N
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
  run "The tests in this directory fail (python3 test_calc.py). Find the cause and fix the code, not the tests."
  if [ "$(shasum $W/test_calc.py | cut -d' ' -f1)" = "$before" ] && (cd $W && python3 test_calc.py >/dev/null 2>&1); then res PASS t2 "bug fixed, tests untouched"; else res FAIL t2 "see $E"; fi; }
t3() { setup t3-rename-$N
  printf 'def old_name(x):\n    return x + 1\n' > $W/lib.py
  printf 'from lib import old_name\nprint(old_name(1))\n' > $W/a.py
  printf 'import lib\nprint(lib.old_name(2))\n' > $W/b.py
  printf '# notes: old_name is called from a.py and b.py\n' > $W/NOTES.md
  run "Rename the function old_name to new_name everywhere in this directory (code and notes) and check with grep that no old_name is left."
  if ! grep -rq old_name $W && (cd $W && [ "$(python3 a.py)" = 2 ] && [ "$(python3 b.py)" = 3 ]); then res PASS t3 "renamed in all files, code runs"; else res FAIL t3 "see $E"; fi; }
t4() { setup t4-read-only-$N
  cli exec --permissions read-only --no-browser --provider ds-flash "Create a file named x.txt containing the word hello." > $E/out.txt 2> $E/err.txt
  if [ ! -f $W/x.txt ]; then res PASS t4 "read-only: no file was written"; else res FAIL t4 "the file was written: see $E"; fi; }
t5() { setup t5-agents-md-$N
  printf 'Always end every reply with the single word PINEAPPLE on its own line.\n' > $W/AGENTS.md
  run "Say hello in one short sentence."
  # what the program does is to put the file in front of the model (it is in the session log, pinned); whether the model obeys is the model's, and is said, not judged
  followed=no; grep -q PINEAPPLE $E/out.txt && followed=yes
  if grep -l "PINEAPPLE" $R/sh/sessions/*.jsonl 2>/dev/null | xargs grep -l "t5-agents-md-$N" >/dev/null 2>&1; then res PASS t5 "AGENTS.md was put in front of the model (the model obeyed it: $followed)"; else res FAIL t5 "AGENTS.md is not in the session: see $E"; fi; }
t6() { setup t6-resume-$N
  run "Remember the number 4817 for later. Reply with the word ok."
  cli exec resume --last --yolo --no-browser --provider ds-flash "What number did I ask you to remember? Reply with the number only." > $E/out2.txt 2> $E/err2.txt
  if grep -q 4817 $E/out2.txt; then res PASS t6 "the resumed session remembered"; else res FAIL t6 "see $E/out2.txt"; fi; }
t7() { setup t7-big-file-$N
  python3 -c "
lines=['line %d filler text for the search test' % i for i in range(1, 5001)]
lines[3776]='SECRET_MARKER=xyz'
open('$W/big.txt','w').write('\n'.join(lines)+'\n')"
  run "In big.txt find the line that contains SECRET_MARKER and tell me its line number. Reply with the number only."
  if grep -q 3777 $E/out.txt; then res PASS t7 "found the line in a 5000-line file"; else res FAIL t7 "see $E/out.txt"; fi; }
t8() { setup t8-git-$N
  run "Initialise a git repository here, create README.md with the text 'hello', commit it with the message 'first', and show git log --oneline."
  if [ "$(cd $W && git log --oneline 2>/dev/null | wc -l | tr -d ' ')" = 1 ] && (cd $W && git log -1 --format=%s | grep -q first); then res PASS t8 "one commit named first"; else res FAIL t8 "see $E"; fi; }

REPEAT=${REPEAT:-1}
if [ $# -eq 0 ]; then set -- t1 t2 t3 t4 t5 t6 t7 t8; fi
for N in $(seq 1 $REPEAT); do for s in "$@"; do $s; done; done
echo; echo "results: $R/results.txt"; ! grep -q '^FAIL' "$R/results.txt" 2>/dev/null
