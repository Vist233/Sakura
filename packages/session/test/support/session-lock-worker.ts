// One process of the session lock stress test (file-lock.test.ts): until the deadline it opens one session file, appends to it while it
// holds it, and closes it; now and then it plays a process that died with the session open (a lock with a pid that is not alive) or died
// while breaking such a lock (its claim left). Every break of a rule is a stdout line starting with "VIOLATION"; totals go last, as JSON.
import { open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { claimPath } from "../../src/file-lock.ts";
import { openFileLog } from "../../src/index.ts";

const [dir, idText, untilText] = process.argv.slice(2) as [string, string, string];
const id = Number(idText);
const until = Number(untilText);
const session = join(dir, "session.jsonl");
const inside = join(dir, "inside");
const DEAD_PID = 2_147_483_646; // no process has it
const totals = { opens: 0, refused: 0, deadLocks: 0, deadClaims: 0, violations: 0 };

async function dieWithTheSessionOpen(always = false): Promise<boolean> {
  const body = `${DEAD_PID} ${id}-${Math.random()}`; // the second field never matches a start time: not alive in any case
  try {
    const handle = await open(`${session}.lock`, "wx");
    await handle.writeFile(body);
    await handle.close();
    totals.deadLocks++;
    if (always || Math.random() < 0.5) {
      const claim = await open(claimPath(`${session}.lock`, body), "wx");
      await claim.writeFile(`${DEAD_PID} claim-${id}`);
      await claim.close();
      totals.deadClaims++;
    }
    return true;
  } catch {
    return false;
  }
}

if (id === 0) while (!(await dieWithTheSessionOpen(true)) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 1)); // at least once in every run, however short
while (Date.now() < until) {
  if (Math.random() < 0.02) {
    await dieWithTheSessionOpen();
    continue;
  }
  let log: Awaited<ReturnType<typeof openFileLog>>;
  try {
    log = await openFileLog(session, { cwd: dir });
  } catch (error) {
    if (!String(error).includes("already open")) throw error;
    totals.refused++;
    continue;
  }
  totals.opens++;
  let mark: Awaited<ReturnType<typeof open>> | undefined;
  try {
    mark = await open(inside, "wx");
  } catch {
    totals.violations++;
    console.log(`VIOLATION ${id}: two processes held the session open at once`);
  }
  try {
    await log.append({ type: "custom", customType: "stress", data: { id } });
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 2));
  } finally {
    if (mark) {
      await mark.close();
      await rm(inside, { force: true });
    }
    await log.close();
  }
}
await writeFile(join(dir, `done-${id}`), "");
console.log(JSON.stringify(totals));
