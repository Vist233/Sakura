// A machine over a runner: a way to run one shell command somewhere else (a container, an ssh host) and get its output back. Everything the shell module needs of
// a machine is done with plain POSIX tools there (base64, tail, kill, stat, setsid) through that one function, so docker, ssh and any runner someone writes use
// the same module. A runner that cannot reach the other side rejects with a RemoteConnectionError, and that error goes to whoever asked, with what is known.
import { RemoteConnectionError } from "../remote-types.ts";
import type { RemoteRunner } from "../remote-types.ts";
import type { Machine, MachineStart, Started } from "./contract.ts";

/** Stand-ins for the pid and the start time in the text of the record: the other machine puts the real ones in. */
const PID_MARK = 1234567890123;
const START_MARK = "@@START@@";
const SEPARATOR = "__SK_SEP_7f3a9c__";
const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;
const encode = (text: string): string => Buffer.from(text, "utf8").toString("base64");
const CHUNK = 48_000; // characters of base64 in one call: command lines have limits
/** A new session for what is started: `setsid` where there is one (Linux), else python3 or perl (macOS has no `setsid`), else none. `exec` keeps the pid that `$!` gives. */
const NEW_SESSION =
  'new_session() { if command -v setsid >/dev/null 2>&1; then exec setsid "$@"; elif command -v python3 >/dev/null 2>&1; then exec python3 -c \'import os,sys;os.setsid();os.execvp(sys.argv[1],sys.argv[1:])\' "$@"; elif command -v perl >/dev/null 2>&1; then exec perl -MPOSIX -e \'POSIX::setsid();exec @ARGV\' "$@"; else exec "$@"; fi; }';
/** How often the end of a command is looked for: quickly at first, then once a second. */
const pollDelay = (attempt: number): number => (attempt < 8 ? 250 : 1000);

export function createRemoteMachine(run: RemoteRunner, root: string): Machine {
  let closed = false;
  /** Calls made in the same turn of the event loop are one call to the runner (each costs a `docker exec` or a round trip): their outputs are told apart by a line. */
  let queue: Array<{ command: string; resolve(output: string): void; reject(error: unknown): void }> = [];
  const flush = async (): Promise<void> => {
    const batch = queue;
    queue = [];
    try {
      if (batch.length === 1) {
        batch[0]!.resolve((await run(batch[0]!.command, { cwd: root })).output);
        return;
      }
      const script = batch.map((item) => `(\n${item.command}\n) 2>&1`).join(`\nprintf '\\n%s\\n' ${SEPARATOR}\n`);
      const parts = (await run(script, { cwd: root })).output.split(`\n${SEPARATOR}\n`);
      batch.forEach((item, index) => item.resolve(parts[index] ?? ""));
    } catch (error) {
      for (const item of batch) item.reject(error);
    }
  };
  const here = (command: string): Promise<string> =>
    new Promise((resolve, reject) => {
      queue.push({ command, resolve, reject });
      if (queue.length === 1) setImmediate(() => void flush());
    });
  const yes = async (command: string): Promise<boolean> => (await here(`${command} 2>/dev/null && echo y || echo n`)).trim().endsWith("y");
  /** A lost connection is said with what is known: where the output of the command is, and that it may or may not be running. */
  const lost = (error: unknown, what: string, path: string): unknown =>
    error instanceof RemoteConnectionError
      ? new RemoteConnectionError(`${what} (${error.message}). The command may or may not be running; its output is being written to ${path} on the other machine.`)
      : error;

  async function write(path: string, text: string): Promise<void> {
    const encoded = encode(text);
    const temp = `${path}.${Math.random().toString(36).slice(2)}.tmp`;
    await here(`mkdir -p "$(dirname ${quote(path)})" && : > ${quote(temp)}`);
    for (let at = 0; at < encoded.length; at += CHUNK) await here(`printf %s ${quote(encoded.slice(at, at + CHUNK))} >> ${quote(temp)}`);
    await here(`base64 -d < ${quote(temp)} > ${quote(path)} && rm -f ${quote(temp)}`);
  }

  async function startTime(pid: number): Promise<string | undefined> {
    if (!(pid > 1)) return undefined;
    // /proc where there is one (no program, no locale); `ps` with a fixed time zone and language elsewhere
    const text = await here(`if [ -r /proc/${pid}/stat ]; then sed 's/^.*) //' /proc/${pid}/stat | cut -d' ' -f20; else TZ=UTC LC_ALL=C ps -o lstart= -p ${pid} 2>/dev/null; fi`);
    return text.trim() || undefined;
  }

  async function launch({ jobDir, script, command, cwd, clean, meta }: MachineStart): Promise<Started> {
    const scriptText = encode(script);
    const commandText = encode(command);
    const small = scriptText.length + commandText.length <= CHUNK;
    // a large command is written in pieces first; a small one goes up with the start (one call)
    if (!small) {
      await here(`mkdir -p ${quote(jobDir)} && chmod 700 ${quote(jobDir)}`);
      await write(`${jobDir}/script.sh`, script);
      await write(`${jobDir}/cmd.sh`, command);
    }
    // the record is written on the other side too, once the pid and the start time are known there: its text is cut at the two places
    const [beforePid = "", afterPid = ""] = meta(PID_MARK, START_MARK).split(String(PID_MARK));
    const [beforeStart = "", afterStart = ""] = afterPid.split(START_MARK);
    const files = small
      ? `mkdir -p ${quote(jobDir)} && chmod 700 ${quote(jobDir)} && printf %s ${quote(scriptText)} | base64 -d > ${quote(`${jobDir}/script.sh`)} && printf %s ${quote(commandText)} | base64 -d > ${quote(`${jobDir}/cmd.sh`)} && `
      : "";
    const end = quote(`${jobDir}/end`);
    // its own session (so the group is the command and what it started), input from nowhere, output appended to a file: it needs nobody to go on. The call waits a moment
    // for a short command to end, so that one call tells the start and the end of it.
    const launched = (
      await run(
        `${files}: > ${quote(`${jobDir}/out`)} && chmod 600 ${quote(`${jobDir}/out`)} && ${NEW_SESSION}; cd ${quote(cwd)} && { new_session ${clean ? 'env -i "$(command -v bash)"' : "bash"} ${quote(`${jobDir}/script.sh`)} >> ${quote(`${jobDir}/out`)} 2>&1 < /dev/null & pid=$!; } ; ` +
          `echo "PID $pid"; i=0; while [ "$i" -lt 6 ] && [ ! -f ${end} ]; do sleep 0.05 2>/dev/null || sleep 1; i=$((i + 1)); done; ` +
          `if [ -r /proc/$pid/stat ]; then st=$(sed 's/^.*) //' /proc/$pid/stat 2>/dev/null | cut -d' ' -f20); else st=$(TZ=UTC LC_ALL=C ps -o lstart= -p $pid 2>/dev/null); fi; ` +
          `echo "START $st"; [ -f ${end} ] && echo ENDED; printf '%s%s%s%s%s' ${quote(beforePid)} "$pid" ${quote(beforeStart)} "$st" ${quote(afterStart)} > ${quote(`${jobDir}/meta.json`)}`,
        { cwd: root },
      )
    ).output;
    const pid = Number.parseInt(/^PID (\d+)/m.exec(launched)?.[1] ?? "", 10);
    if (!(pid > 1)) throw Object.assign(new Error(`the command could not be started on the other machine${launched.trim() ? `: ${launched.trim().slice(-300)}` : ""}`), { name: "StartFailed" });
    const started = /^START (.*)$/m.exec(launched)?.[1]?.trim() || undefined;
    const endedAlready = /^ENDED$/m.test(launched);
    let released = false;
    let timer: NodeJS.Timeout | undefined;
    const exited = endedAlready
      ? Promise.resolve({ code: null as number | null })
      : new Promise<{ code: number | null }>((resolve, reject) => {
          let attempt = 0;
          const look = () => {
            if (closed) return resolve({ code: null }); // the session is over: nobody is waiting, and nothing is asked of the other machine any more
            // the end file says it is over; a command that was killed has none, and its group is gone
            run(`if [ -f ${end} ]; then echo ended; elif kill -0 ${pid} 2>/dev/null; then echo running; else echo gone; fi`, { cwd: root }).then(
              (result) => {
                if (result.output.trim().endsWith("running")) {
                  timer = setTimeout(look, pollDelay(attempt++));
                  if (released) timer.unref();
                } else resolve({ code: null });
              },
              (error: unknown) => reject(lost(error, "The connection to the other machine was lost while waiting for the command", `${jobDir}/out`)),
            );
          };
          timer = setTimeout(look, pollDelay(0));
        });
    return {
      pid,
      startTime: started,
      exited,
      release() {
        released = true;
        timer?.unref();
      },
    };
  }

  return {
    dispose() {
      closed = true;
    },
    async start(options) {
      try {
        return await launch(options);
      } catch (error) {
        throw lost(error, "The connection failed while the command was being started", `${options.jobDir}/out`);
      }
    },
    async signalGroup(pid, signal) {
      if (!(pid > 1)) return;
      await here(`kill -${signal} -- -${pid} 2>/dev/null; true`);
    },
    isAlive: async (pid) => (pid > 1 ? yes(`kill -0 ${pid}`) : false),
    groupAlive: async (pid) => (pid > 1 ? yes(`kill -0 -- -${pid}`) : false),
    startTime,
    async readFrom(path, offset, maxBytes) {
      const f = quote(path);
      // the size is taken once and the bytes are cut to it, so that a file that grows meanwhile is not read twice (the next read starts where this one ended)
      const output = await here(
        `s=$(wc -c < ${f} 2>/dev/null | tr -d ' '); [ -n "$s" ] || s=0; from=${offset}; if [ $((s - from)) -gt ${maxBytes} ]; then from=$((s - ${maxBytes})); fi; echo "SIZE $s"; echo "FROM $from"; if [ "$s" -gt "$from" ]; then tail -c +$((from + 1)) ${f} | head -c $((s - from)) | base64 | tr -d '\\n'; fi`,
      ).catch((error: unknown) => {
        throw lost(error, "The connection to the other machine was lost while reading the output of the command", path);
      });
      const [first = "", second = "", ...rest] = output.split("\n");
      const size = Number(first.replace("SIZE ", "").trim()) || 0;
      const from = Number(second.replace("FROM ", "").trim()) || 0;
      const bytes = size > from ? Buffer.from(rest.join("").trim(), "base64") : Buffer.alloc(0);
      return { bytes, size, skipped: from > offset };
    },
    async readText(path) {
      const output = (
        await here(`if [ -f ${quote(path)} ]; then echo found; base64 < ${quote(path)} | tr -d '\\n'; else echo missing; fi`).catch((error: unknown) => {
          throw lost(error, "The connection to the other machine was lost while reading the output of the command", path.replace(/\/[^/]+$/, "/out"));
        })
      ).split("\n");
      return output[0]?.trim() === "found" ? Buffer.from(output.slice(1).join("").trim(), "base64").toString("utf8") : undefined;
    },
    writeText: async (path, text) => write(path, text),
    exists: async (path) => yes(`[ -e ${quote(path)} ]`),
    async remove(path) {
      await here(`rm -rf ${quote(path)}`);
    },
    async listDirectories(dir) {
      return (await here(`for d in ${quote(dir)}/*/; do [ -d "$d" ] && basename "$d"; done 2>/dev/null; true`)).split("\n").filter(Boolean);
    },
    async listFiles(dir) {
      return (await here(`for f in ${quote(dir)}/*; do [ -f "$f" ] && basename "$f"; done 2>/dev/null; true`)).split("\n").filter(Boolean);
    },
    async ageSeconds(path) {
      const text = await here(`echo $(( $(date +%s) - $(stat -c %Y ${quote(path)} 2>/dev/null || stat -f %m ${quote(path)} 2>/dev/null || date +%s) ))`);
      return Number(text.trim()) || 0;
    },
  };
}
