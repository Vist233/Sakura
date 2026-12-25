#!/usr/bin/env node
// Mutation checks: put one fixed bug back at a time and require that the tests fail.
// A mutation that survives means the tests no longer guard that rule. Tests run with vitest, or node --test for code/.
//   node scripts/mutate.mjs            all mutations
//   MUTATION_FILTER=BUG-A node scripts/mutate.mjs   only ids containing the filter
// The source file is always restored, also when the run is interrupted.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";

const MUTATIONS = [
  {
    id: "INDEX-13 memory kept under a linked path's old key is not moved (lost on upgrade)",
    file: "code/src/agent-session.ts",
    from: "  await moveLinkedMemory(root, request.cwd);\n",
    to: "  void moveLinkedMemory;\n",
    runner: "node",
    tests: ["code/test/agent-session.test.ts"],
  },
  {
    id: "INDEX-14 a path not made yet keeps its links in the key (the key changes when it is made)",
    file: "packages/plugins/memory/src/index.ts",
    from: "return parent === path ? path : join(realPath(parent), basename(path));",
    to: "return path;",
    tests: ["packages/plugins/memory/test/memory.test.ts"],
  },
  {
    id: "LIMITS-1 a cost limit without prices is quietly not enforced",
    file: "packages/plugins/limits/src/index.ts",
    from: "  needsPrices(options);\n",
    to: "",
    tests: ["packages/plugins/limits/test/exact.test.ts", "packages/plugins/limits/test/limits.test.ts"],
  },
  {
    id: "CTX-1 AGENTS.md keeps its own pinned copy (old instructions sent beside the new)",
    file: "packages/plugins/context/src/index.ts",
    from: "    prepare: pinned.prepare,",
    to: '    async prepare({ log, env }) { if ((await log.branch()).some((e) => e.type === "custom_message" && e.customType === CUSTOM_TYPE)) return; const text = await load(env); if (text) await log.append({ type: "custom_message", customType: CUSTOM_TYPE, pinned: true, content: [{ type: "text", text }] }); },',
    tests: ["packages/plugins/context/test/context.test.ts"],
  },
  {
    id: "INDEX-12 the memory key from the linked path (two memories for one project)",
    file: "packages/plugins/memory/src/index.ts",
    from: 'const normalized = options.links === "kept" ? resolve(cwd) : realPath(resolve(cwd));',
    to: "const normalized = resolve(cwd);",
    tests: ["packages/plugins/memory/test/memory.test.ts"],
  },
  {
    id: "LOCK-1 a stale lock removed on a look alone (no claim)",
    file: "packages/session/src/file-lock.ts",
    from: "    await breakStale(path, held, mine, isStale);\n",
    to: "    await rm(path, { force: true });\n",
    tests: ["packages/plugins/memory/test/lock-race.test.ts"],
  },
  {
    id: "LOCK-2 the claim holder removes the lock without checking it is still the one seen",
    file: "packages/session/src/file-lock.ts",
    from: "if (sameLock(await readLock(path), seen)) await rm(path, { force: true });",
    to: "await rm(path, { force: true });",
    tests: ["packages/plugins/memory/test/lock-race.test.ts", "packages/session/test/file-lock.test.ts"],
  },
  {
    id: "LOCK-8 a breaker takes a newer lock with the same body for the one it judged (an empty lock of a run that died while creating it)",
    file: "packages/session/src/file-lock.ts",
    from: "now !== undefined && now.body === seen.body && now.mtimeMs === seen.mtimeMs && now.ino === seen.ino && now.dev === seen.dev;",
    to: "now !== undefined && now.body === seen.body;",
    tests: ["packages/session/test/file-lock.test.ts"],
  },
  {
    id: "LOCK-3 a dead claim is never broken",
    file: "packages/session/src/file-lock.ts",
    from: "if (other && (await isStale(other))) await breakStale(",
    to: "if (false) await breakStale(",
    tests: ["packages/plugins/memory/test/lock-race.test.ts"],
  },
  {
    id: "LOCK-4 release removes whatever lock is there",
    file: "packages/session/src/file-lock.ts",
    from: "if ((await readLock(path))?.body === mine) await rm(path, { force: true });",
    to: "await rm(path, { force: true });",
    tests: ["packages/plugins/memory/test/lock-race.test.ts", "packages/session/test/file-lock.test.ts"],
  },
  {
    id: "LOCK-5 a lock that is gone after a failed take is removed anyway (check, then act)",
    file: "packages/session/src/file-lock.ts",
    from: "    if (held === undefined) continue;",
    to: "    if (held === undefined) { await rm(path, { force: true }); continue; }",
    tests: ["packages/session/test/file-lock.test.ts"],
  },
  {
    id: "LOCK-6 the session takes over a stale lock by overwriting it (the old way)",
    file: "packages/session/src/file-log.ts",
    from: "const held = await takeLock(lockPath, mine, ({ body, mtimeMs }) => {",
    to: 'const held = await (async (p: string, m: string, s: (l: { body: string; mtimeMs: number }) => boolean) => { const { readFile, writeFile, open } = await import("node:fs/promises"); try { const h = await open(p, "wx"); await h.writeFile(m); await h.close(); return { taken: true as const }; } catch { const b = await readFile(p, "utf8").catch(() => ""); if (!s({ body: b, mtimeMs: 0 })) return { taken: false as const, holder: b }; await writeFile(p, m); return { taken: true as const }; } })(lockPath, mine, ({ body, mtimeMs }) => {',
    tests: ["packages/session/test/file-lock.test.ts"],
  },
  {
    id: "LOCK-7 a consolidation run is not bounded inside its lock's time",
    file: "packages/plugins/memory/src/index.ts",
    from: "signal: AbortSignal.timeout(Math.floor(lockTimeoutMs / 2))",
    to: "signal: new AbortController().signal",
    tests: ["packages/plugins/memory/test/lock-race.test.ts"],
  },
  {
    id: "INDEX-9 consolidation back to 1,200 tokens",
    file: "packages/plugins/memory/src/consolidator.ts",
    from: "options.maxOutputTokens ?? 8000;",
    to: "options.maxOutputTokens ?? 1200;",
    tests: ["packages/plugins/memory/test/consolidator.test.ts"],
  },
  {
    id: "INDEX-10 consolidation thinking unbounded",
    file: "packages/plugins/memory/src/consolidator.ts",
    from: 'options.thinking ?? "low";',
    to: 'options.thinking ?? "high";',
    tests: ["packages/plugins/memory/test/consolidator.test.ts"],
  },
  {
    id: "INDEX-11 a failed consolidation is swallowed",
    file: "code/src/agent-session.ts",
    from: "request.onNotice?.(`Memory consolidation failed",
    to: "void (`Memory consolidation failed",
    tests: ["code/test/memory-consolidation.test.ts"],
    runner: "node",
  },
  {
    id: "SANDBOX-6 Seatbelt leaves .git and .agents writable",
    file: "packages/env/src/sandbox.ts",
    from: "for (const path of policy.readOnlyPaths ?? []) {\n    const real = canonicalPath(path);\n    lines.push",
    to: "for (const path of [] as string[]) {\n    const real = canonicalPath(path);\n    lines.push",
    tests: ["packages/env/test/sandbox.test.ts"],
  },
  {
    id: "SANDBOX-7 file tools write into .git and .agents in the sandbox",
    needs: "sandbox",
    file: "packages/env/src/local.ts",
    from: "if (forWriting && sandbox?.isReadOnly(real))",
    to: "if (false)",
    tests: ["packages/env/test/sandbox.test.ts"],
  },
  {
    id: "SANDBOX-8 read-only also without the sandbox",
    needs: "sandbox",
    file: "packages/env/src/local.ts",
    from: "if (forWriting && sandbox?.isReadOnly(real))",
    to: "if (forWriting && /[.](git|agents)(\\/|$)/.test(real))",
    tests: ["packages/env/test/sandbox.test.ts"],
  },
  {
    id: "BRW-3 browser joins a sandboxed session",
    needs: "sandbox",
    file: "code/src/agent-session.ts",
    from: "if (settings.sandbox) {\n    if (!settings.browserAsked) return undefined;",
    to: "if (false) {\n    if (!settings.browserAsked) return undefined;",
    tests: ["code/test/browser.test.ts"],
    runner: "node",
  },
  {
    id: "INDEX-8 consolidation waits on a model that ignores the abort",
    file: "packages/plugins/memory/src/consolidator.ts",
    from: "for await (const event of untilAborted(stream, signal)) {",
    to: "for await (const event of stream) {",
    tests: ["code/test/memory-consolidation.test.ts"],
    runner: "node",
  },
  {
    id: "SANDBOX-5 no user namespace for private networking",
    file: "packages/env/src/sandbox.ts",
    from: '["--unshare-user", "--unshare-net"]',
    to: '["--unshare-net"]',
    tests: ["packages/env/test/sandbox-fuzz.test.ts"],
  },
  {
    id: "INDEX-6 omit consolidation redaction",
    file: "code/src/agent-session.ts",
    from: "defaultMemoryPlugin(request, guards.reviewClient,",
    to: "defaultMemoryPlugin(request, reviewClient,",
    tests: ["code/test/memory-consolidation.test.ts"],
    runner: "node",
  },
  {
    id: "INDEX-7 consolidate foreign session",
    file: "code/src/agent-session.ts",
    from: "if (owner && owner.cwd !== request.cwd) return;",
    to: "if (false) return;",
    tests: ["code/test/memory-consolidation.test.ts"],
    runner: "node",
  },
  {
    id: "INDEX-1 ignore memory opt-out",
    file: "code/src/agent-session.ts",
    from: "if (!request.settings.memory) return undefined;",
    to: "if (false) return undefined;",
    tests: ["code/test/agent-session.test.ts"],
    runner: "node",
  },
  {
    id: "INDEX-2 ignore skills opt-out",
    file: "code/src/agent-session.ts",
    from: "if (!request.settings.skills) return undefined;",
    to: "if (false) return undefined;",
    tests: ["code/test/agent-session.test.ts"],
    runner: "node",
  },
  {
    id: "INDEX-3 load global memory in the sandbox",
    needs: "sandbox",
    file: "code/src/agent-session.ts",
    from: "!request.settings.sandbox ? { globalDir",
    to: "true ? { globalDir",
    tests: ["code/test/agent-session.test.ts"],
    runner: "node",
  },
  {
    id: "INDEX-4 read project memory through confined tools",
    needs: "sandbox",
    file: "code/src/agent-session.ts",
    from: "hostFiles: true,",
    to: "hostFiles: false,",
    tests: ["code/test/agent-session.test.ts"],
    runner: "node",
  },
  {
    id: "INDEX-5 keep disabled indexes on resume",
    file: "code/src/agent-session.ts",
    from: "const entries = await log.branch();",
    to: "const entries = [];",
    tests: ["code/test/agent-session.test.ts"],
    runner: "node",
  },
  {
    id: "BUG-A3 stored text arguments go to the wire as they are",
    file: "packages/llm/src/chat/request.ts",
    from: 'return isObject(JSON.parse(args)) ? args : "{}";',
    to: "return args;",
    tests: ["packages/llm/test/bad-tool-args.test.ts", "packages/agent/test/bad-tool-args-replay.test.ts"],
  },
  {
    id: "BUG-A2 the kernel runs calls whose arguments are not an object",
    file: "packages/kernel/src/loop.ts",
    from: "if (isPlainObject(event.call.args)) calls.push(event.call);",
    to: "if (true) calls.push(event.call);",
    tests: ["packages/kernel/test/invalid-calls.test.ts"],
  },
  {
    id: "BUG-A2 only the last invalid call is answered",
    file: "packages/kernel/src/loop.ts",
    from: "for (const call of turn.invalid) {",
    to: "for (const call of turn.invalid.slice(-1)) {",
    tests: ["packages/kernel/test/invalid-calls.test.ts"],
  },
  {
    id: "REV-1 an action that reaches outside this machine is remembered as allowed",
    file: "packages/plugins/review/src/index.ts",
    from: 'const remembers = effect !== "network" && effect !== "irreversible";',
    to: "const remembers = true;",
    tests: ["packages/plugins/review/test/records.test.ts"],
  },
  {
    id: "REV-3 a person can be asked to approve an irreversible command",
    file: "packages/plugins/review/src/index.ts",
    from: "[irreversibleRules, options.manual]",
    to: "[options.manual]",
    tests: ["packages/plugins/review/test/irreversible-only.test.ts"],
  },
  {
    id: "REV-4 full access refuses nothing",
    file: "packages/plugins/review/src/index.ts",
    from: "[irreversibleRules, unreviewed]",
    to: "[unreviewed]",
    tests: ["packages/plugins/review/test/irreversible-only.test.ts"],
  },
  {
    id: "CTRL-1 a command typed right after a prompt takes its session away",
    file: "code/src/session-controller.ts",
    from: "if (!command.duringRun && !(await whenIdle())) return",
    to: "if (!command.duringRun && driver.working) return",
    tests: ["code/test/session-controller.test.ts"],
    runner: "node",
  },
  {
    id: "COMPACT-W the kept part does not follow a small window",
    file: "packages/kernel/src/loop.ts",
    from: "const defaults = defaultCompactionFor(config.llm.model.contextWindow);",
    to: "const defaults = defaultCompactionFor(1_000_000);",
    tests: ["packages/kernel/test/loop-exact.test.ts"],
  },
  {
    id: "MCP-1 a server that closed its input ends the whole program",
    file: "packages/plugins/toolset/src/mcp.ts",
    from: 'child.stdin.on("error", () => child.kill());',
    to: "",
    tests: ["packages/plugins/toolset/test/mcp.test.ts"],
  },
  {
    id: "CMD-1 Enter on a command typed in full runs a longer one",
    file: "code/src/slash-commands.ts",
    from: "return [...found.filter((command) => command.name === prefix), ...found.filter((command) => command.name !== prefix)];",
    to: "return found;",
    tests: ["code/test/slash-commands.test.ts"],
    runner: "node",
  },
  {
    id: "CMD-2 the row selected for other text stays selected",
    file: "code/src/tui/app.ts",
    from: "if (value !== popupFor) popupIndex = 0;",
    to: "",
    tests: ["code/test/tui/app.test.ts"],
    runner: "node",
  },
  {
    id: "CMD-4 Enter runs the first command of the popup, whatever was chosen",
    file: "code/src/tui/app.ts",
    from: "const selected = popupCommands()[popupIndex];",
    to: "const selected = popupCommands()[0];",
    tests: ["code/test/tui/usability.test.ts"],
    runner: "node",
  },
  {
    id: "TUI-1 a message sent as the run ends starts the working time again",
    file: "code/src/session-controller.ts",
    from: "outcome = await driver.run(active.agent,",
    to: "workBegan = performance.now();\n      outcome = await driver.run(active.agent,",
    tests: ["code/test/session-controller.test.ts"],
    runner: "node",
  },
  {
    id: "TUI-2 Command-Enter steers instead of queueing",
    file: "code/src/tui/line-editor.ts",
    from: 'if (key.super) return "queue";',
    to: "",
    tests: ["code/test/tui/app.test.ts"],
    runner: "node",
  },
  {
    id: "REV-ENV a credential file behind a wildcard is read without a review",
    file: "packages/plugins/review/src/hard-rules.ts",
    from: "=:,{*?\\];|&<>()]|",
    to: "=]|",
    tests: ["packages/plugins/review/test/exact.test.ts"],
  },
  {
    id: "CMD-3 the MCP servers are started again under a run",
    file: "code/src/command-host.ts",
    from: "if (!(await ctx.whenIdle())) return notice(",
    to: "if (false) return notice(",
    tests: ["code/test/session-controller.test.ts"],
    runner: "node",
  },
  {
    id: "BRW-1 a browser that was asked for goes quietly without its package",
    file: "code/src/agent-session.ts",
    from: "if (error instanceof BrowserPackageMissing && !settings.browserAsked) return undefined;",
    to: "if (error instanceof BrowserPackageMissing) return undefined;",
    tests: ["code/test/browser.test.ts"],
    runner: "node",
  },
  {
    id: "BRW-2 a browser that was asked for goes quietly on another machine",
    file: "code/src/agent-session.ts",
    from: "if (makeEnvironment) {\n    if (!settings.browserAsked) return undefined;",
    to: "if (makeEnvironment) {\n    return undefined;",
    tests: ["code/test/browser.test.ts"],
    runner: "node",
  },
  {
    id: "SHELL-1 a command with a time limit of its own is moved to the background instead of stopped",
    file: "packages/env/src/shell/run.ts",
    from: 'if (reason === "timeout" && opts.onTimeout === "background" && !closed && !opts.signal?.aborted) {',
    to: 'if (reason === "timeout" && !closed && !opts.signal?.aborted) {',
    tests: ["packages/env/test/shell/shell.test.ts", "packages/env/test/shell/interleaving.test.ts"],
  },
  {
    id: "SHELL-2 a command that moved is not marked, so its script saves a state file that nobody removes when the host is gone",
    file: "packages/env/src/shell/run.ts",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of the source that is changed
    from: 'await machine.writeText(`${running.dir}/moved`, "")',
    to: "await Promise.resolve(`${running.dir}/moved`)",
    tests: ["packages/env/test/shell/shell.test.ts"],
  },
  {
    id: "SHELL-3 dispose leaves a command in the foreground running",
    file: "packages/env/src/shell/run.ts",
    from: "      for (const running of [...foreground]) running.kill();",
    to: "      for (const running of [...foreground]) void running;",
    tests: ["packages/env/test/shell/interleaving.test.ts", "packages/env/test/exit-cleanup.test.ts"],
  },
  {
    id: "SHELL-4 a task is stopped without checking that the process is the one that was recorded",
    file: "packages/env/src/shell/jobs.ts",
    from: "  if ((await machine.isAlive(record.pid)) && (await machine.startTime(record.pid)) !== (options.expectedStart ?? record.startTime)) return false;",
    to: "",
    tests: ["packages/env/test/shell/shell.test.ts"],
  },
  {
    id: "SHELL-5 the next command does not start from where the last one ended",
    file: "packages/env/src/shell/run.ts",
    from: "            state = stateOut;",
    to: "            void stateOut;",
    tests: ["packages/env/test/shell/shell.test.ts", "packages/env/test/shell/differential.test.ts"],
  },
  {
    id: "SHELL-6 the bash tool stops a slow command at the default limit instead of moving it to the background",
    file: "packages/plugins/tools/src/builtin/bash.ts",
    from: "const moves = timeout === undefined && !capped;",
    to: "const moves = false;",
    tests: ["packages/plugins/tools/test/background.test.ts", "packages/plugins/tools/test/declarations.test.ts"],
  },
  {
    id: "SHELL-7 a command in the background is not stopped when its output passes the size limit",
    file: "packages/env/src/shell/run.ts",
    from: "        .then(() => {\n          if (running.size > cap && !running.stopped) {",
    to: "        .then(() => {\n          if (false) {",
    tests: ["packages/env/test/shell/faults.test.ts"],
  },
  {
    id: "SHELL-8 each command inherits the environment of the host, so an unset variable comes back",
    file: "packages/env/src/shell/run.ts",
    from: "      clean: carry && carryState && state !== undefined,",
    to: "      clean: false,",
    tests: ["packages/env/test/shell/shell.test.ts"],
  },
  {
    id: "SHELL-9 a confined environment may read any file of the jobs directory, the saved state included",
    file: "packages/env/src/local.ts",
    from: "isInside(outputRoot, absolute) && /^[A-Za-z0-9_-]+\\/out$/.test(absolute.slice(outputRoot.length + 1));",
    to: "isInside(outputRoot, absolute);",
    tests: ["packages/env/test/confine.test.ts"],
  },
  {
    id: "SHELL-10 a stopped command does not take what it started with it",
    file: "packages/env/src/shell/run.ts",
    from: '            await machine.signalGroup(running.pid, "TERM");',
    to: '            process.kill(running.pid, "SIGTERM");',
    tests: ["packages/env/test/shell/shell.test.ts"],
  },
  {
    id: "REMOTE-1 on another machine a stopped command is stopped without what it started (the leader only, not the group)",
    file: "packages/env/src/shell/remote-machine.ts",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of the source that is changed
    from: "await here(`kill -${signal} -- -${pid} 2>/dev/null; true`);",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of the source that is changed
    to: "await here(`kill -${signal} ${pid} 2>/dev/null; true`);",
    tests: ["packages/env/test/shell/shell.test.ts", "packages/env/test/shell/faults.test.ts", "packages/env/test/ssh-docker.test.ts", "packages/env/test/docker-real.test.ts"],
  },
  {
    id: "CONTEXT-1 every picture of a tool result is sent again, as before the rule",
    file: "packages/plugins/context/src/index.ts",
    from: 'part.type === "image" ? laterPicture(part.ref) : part',
    to: "part",
    tests: ["packages/plugins/context/test/context.test.ts"],
  },
  {
    id: "CONTEXT-2 the pictures the user attached are cut like those of tools",
    file: "packages/plugins/context/src/index.ts",
    from: 'message.role === "tool" && i < round',
    to: "i < round",
    tests: ["packages/plugins/context/test/context.test.ts"],
  },
  {
    id: "CONTEXT-3 the rule is written but the kernel is never given it, so every picture is sent again",
    file: "packages/plugins/context/src/index.ts",
    from: 'api.on("context", ({ messages }) => limitToolPictures(messages));',
    to: "void limitToolPictures;",
    tests: ["packages/plugins/context/test/context.test.ts"],
  },
  {
    id: "SHELL-14 the records of a conversation pile up without a limit (the one rule of deletion has no number)",
    file: "packages/env/src/shell/jobs.ts",
    from: "const KEEP = 200;",
    to: "const KEEP = 1_000_000;",
    tests: ["packages/env/test/shell/jobs-dir.test.ts"],
  },
  {
    id: "SHELL-15 the one rule of deletion deletes what is young (beyond 200, but not older than seven days)",
    file: "packages/env/src/shell/jobs.ts",
    from: ".filter((entry) => entry.age > SEVEN_DAYS);",
    to: ".filter((entry) => entry.age > 0);",
    tests: ["packages/env/test/shell/jobs-dir.test.ts"],
  },
  {
    id: "SHELL-16 a task that is running is deleted by the clean-up",
    file: "packages/env/src/shell/jobs.ts",
    from: "if (record && (await stillRunning(machine, record))) continue; // a running task is never deleted",
    to: "",
    tests: ["packages/env/test/shell/jobs-dir.test.ts"],
  },
  {
    id: "REMOTE-2 on another machine the end of a command is never seen while it runs, so it is taken for ended at once",
    file: "packages/env/src/shell/remote-machine.ts",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of the source that is changed
    from: "elif ${ALIVE(pid)} || ${ALIVE_GROUP(pid)}; then echo S:running",
    to: "elif false; then echo S:running",
    tests: ["packages/env/test/environment.contract.test.ts"],
  },
  {
    id: "SHELL-11 an abort that comes between the limit and the move does not stop the command: it is moved",
    file: "packages/env/src/shell/run.ts",
    from: 'if (reason === "timeout" && opts.onTimeout === "background" && !closed && !opts.signal?.aborted) {',
    to: 'if (reason === "timeout" && opts.onTimeout === "background" && !closed) {',
    tests: ["packages/env/test/shell/interleaving.test.ts"],
  },
  {
    id: "SHELL-12 a dispose that comes between the limit and the move does not stop the command: it is moved",
    file: "packages/env/src/shell/run.ts",
    from: 'if (reason === "timeout" && opts.onTimeout === "background" && !closed && !opts.signal?.aborted) {',
    to: 'if (reason === "timeout" && opts.onTimeout === "background" && !opts.signal?.aborted) {',
    tests: ["packages/env/test/shell/interleaving.test.ts"],
  },
  {
    id: "SHELL-13 the escalation to KILL of a task that ignores TERM is missing",
    file: "packages/env/src/shell/jobs.ts",
    from: '(await machine.startTime(record.pid)) === record.startTime)) await machine.signalGroup(record.pid, "KILL");',
    to: "(await machine.startTime(record.pid)) === record.startTime)) void 0;",
    tests: ["packages/env/test/shell/shell.test.ts"],
  },
  {
    id: "BUG-B1 next() runs the inner chain again on every call",
    file: "packages/kernel/src/hooks.ts",
    from: "const next = () => (started ??= inner());",
    to: "const next = () => (started = inner());",
    tests: ["packages/kernel/test/plugin-chain-probe.test.ts"],
  },
  {
    id: "BUG-B3 observers are told about what observers emit",
    file: "packages/kernel/src/hooks.ts",
    from: "if (observing.has(registered)) continue;",
    to: "",
    tests: ["packages/kernel/test/plugin-chain-probe.test.ts"],
  },
  {
    id: "BUG-B4 cancel waits for a wrapper that never answers",
    file: "packages/kernel/src/loop.ts",
    from: "const ran = await untilAborted(hooks.toolRun({ ...call, args }, base), controller.signal);",
    to: "const ran = await hooks.toolRun({ ...call, args }, base);",
    tests: ["packages/kernel/test/plugin-chain-probe.test.ts"],
  },
  {
    id: "BUG-C1/C2 any older result with the same id counts as an answer",
    file: "packages/kernel/src/loop.ts",
    from: "const after = branch.slice(last + 1);",
    to: "const after = branch;",
    tests: ["packages/agent/test/hunt-tool-ids.test.ts"],
  },
  {
    id: "BUG-C3/C5 call ids are not made unique",
    file: "packages/kernel/src/loop.ts",
    from: "for (let n = 2; used.has(candidate); n++)",
    to: "for (let n = 2; false; n++)",
    tests: ["packages/agent/test/hunt-tool-ids.test.ts"],
  },
  {
    id: "BUG-C6 the wire sends calls without results",
    file: "packages/llm/src/chat/request.ts",
    from: 'out.push(answers.get(call.id) ?? { role: "tool", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: NO_RESULT }], ts: message.ts });',
    to: "const answer = answers.get(call.id); if (answer) out.push(answer);",
    tests: ["packages/llm/test/pair-results.test.ts", "packages/agent/test/hunt-tool-ids.test.ts"],
  },
  {
    id: "BUG-C6 the wire keeps results that stand alone",
    file: "packages/llm/src/chat/request.ts",
    from: 'if (message.role === "tool") continue; // a result',
    to: 'if (message.role === "tool") { out.push(message); continue; } // a result',
    tests: ["packages/llm/test/pair-results.test.ts"],
  },
  {
    id: "BUG-D1 a tool.before hook may rewrite arguments into a non-object",
    file: "packages/kernel/src/hooks.ts",
    from: 'if (typeof decision.args !== "object" || decision.args === null || Array.isArray(decision.args)) {',
    to: "if (false) {",
    tests: ["packages/agent/test/hunt-hooks-tools.test.ts"],
  },
  {
    id: "BUG-D2 cancel waits for a tool.before hook that never answers",
    file: "packages/kernel/src/loop.ts",
    from: "if (checked === ABORTED || controller.signal.aborted) return errorResult(CANCELLED_RESULT);",
    to: "if (checked === ABORTED) await new Promise(() => undefined);",
    tests: ["packages/agent/test/hunt-hooks-tools.test.ts"],
  },
  {
    id: "P1 a cancelled tool that had started is logged as never run",
    file: "packages/kernel/src/loop.ts",
    from: "return errorResult(started ? INTERRUPTED_RESULT : CANCELLED_RESULT);",
    to: "return errorResult(CANCELLED_RESULT);",
    tests: ["packages/kernel/test/cancel-marker.test.ts"],
  },
  {
    id: "P1b MCP cancel names no request",
    file: "packages/plugins/toolset/src/mcp.ts",
    from: 'params: { requestId: id, reason: "the run was cancelled" }',
    to: 'params: { reason: "the run was cancelled" }',
    tests: ["packages/plugins/toolset/test/mcp.test.ts"],
  },
  {
    id: "P1c a summary that came with a tool call is stored",
    file: "packages/kernel/src/loop.ts",
    from: "if (acted) throw new Error(",
    to: "if (false) throw new Error(",
    tests: ["packages/kernel/test/side-request-tools.test.ts"],
  },
  {
    id: "BUG-D3 a malformed tool result goes into the log",
    file: "packages/kernel/src/loop.ts",
    from: "return validResult(hooks.toolAfter(call, validResult(ran)));",
    to: "return hooks.toolAfter(call, ran);",
    tests: ["packages/agent/test/hunt-hooks-tools.test.ts"],
  },
  {
    id: "BUG-E1 replay gives repeated call ids one card",
    file: "code/src/acp/replay.ts",
    from: "for (let n = 2; used.has(id); n++) id =",
    to: "for (let n = 2; false; n++) id =",
    runner: "node",
    tests: ["code/test/acp/replay-repeated-ids.test.ts"],
  },
  {
    id: "BUG-E2 a call that was not run gets no card in the live view",
    file: "packages/kernel/src/loop.ts",
    from: 'emit({ type: "tool_end", call: stored, result });',
    to: "",
    tests: ["packages/kernel/test/invalid-calls.test.ts"],
  },
  {
    id: "BUG-B4b a wrapper that answers after the cancel still runs the tool",
    file: "packages/kernel/src/loop.ts",
    from: "if (controller.signal.aborted) return errorResult(CANCELLED_RESULT); // a wrapper that answers after a cancel",
    to: "if (false) return errorResult(CANCELLED_RESULT); // a wrapper that answers after a cancel",
    tests: ["packages/kernel/test/plugin-chain-probe.test.ts"],
  },
  {
    id: "SANDBOX-1 Seatbelt does not deny writes to denied paths nested inside cwd",
    file: "packages/env/src/sandbox.ts",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of the source that is changed
    from: "lines.push(`(deny file-read* (literal ${sbplQuote(real)}))`);\n    lines.push(`(deny file-write* (subpath ${sbplQuote(real)}))`);",
    to: "lines.push(`(deny file-read* (literal ${sbplQuote(real)}))`);\n    /* mutated */",
    tests: ["packages/env/test/sandbox.test.ts"],
  },
  {
    id: "SANDBOX-2 sandbox env scrubber leaks secret keys and SSH_AUTH_SOCK",
    file: "packages/env/src/sandbox.ts",
    from: "if (SECRET_ENV_PATTERN.test(key)) continue;",
    to: "if (false && SECRET_ENV_PATTERN.test(key)) continue;",
    tests: ["packages/env/test/sandbox.test.ts"],
  },
  {
    id: "SANDBOX-3 Linux bwrap mounts tmpfs on regular denied files instead of /dev/null",
    file: "packages/env/src/sandbox.ts",
    from: 'if (lstatSync(real).isDirectory()) args.push("--tmpfs", real);\n      else args.push("--ro-bind", "/dev/null", real);',
    to: 'args.push("--tmpfs", real);',
    tests: ["packages/env/test/sandbox.test.ts"],
  },
  {
    id: "SANDBOX-4 canonicalPath does not resolve symlinked ancestors for non-existent jobsDir",
    file: "packages/env/src/sandbox.ts",
    from: "return resolve(realpathSync(current), ...below.reverse());",
    to: "return resolve(path);",
    tests: ["packages/env/test/sandbox.test.ts"],
  },
  {
    id: "SHELL-17 Running.kill signals a reused pid after grace without checking startTime",
    file: "packages/env/src/shell/run.ts",
    from: "return !(await machine.isAlive(pid)) || (await machine.startTime(pid)) === startTime;",
    to: "return true;",
    tests: ["packages/env/test/shell/interleaving.test.ts"],
  },
  {
    id: "AGENTS-1 concurrent delegates bypass maxRunning after await openLog",
    file: "packages/plugins/agents/src/index.ts",
    from: '} while (!childLog);\n        // Re-check after await: concurrent delegates may have filled the slots, or the run may have been cancelled (then nothing starts, in the background either).\n        if (signal.aborted) return text("Cancelled before sub-agent started.", true);\n        if (registry.size >= maxRegistered) return text(`There are already ${maxRegistered} sub-agents. Reuse one with "to", or stop ones you no longer need.`, true);\n        if (running(registry) >= maxRunning) return text(`Too many sub-agents are running (${maxRunning}). Wait for one to finish or stop one.`, true);',
    to: '} while (!childLog);\n        if (signal.aborted) return text("Cancelled before sub-agent started.", true);',
    tests: ["packages/plugins/agents/test/interleaving.test.ts"],
  },
  {
    id: "AGENTS-2 parent abort during openLog leaves a foreground sub-agent running",
    file: "packages/plugins/agents/src/index.ts",
    from: '        // Re-check after await: concurrent delegates may have filled the slots, or the run may have been cancelled (then nothing starts, in the background either).\n        if (signal.aborted) return text("Cancelled before sub-agent started.", true);',
    to: "        // Re-check after await",
    tests: ["packages/plugins/agents/test/interleaving.test.ts"],
  },
  {
    id: "AGENTS-3 closing the agent leaves its sub-agents running",
    file: "packages/plugins/agents/src/index.ts",
    from: "closed = true;\n      await stopAll();",
    to: "closed = true;",
    tests: ["packages/agent/test/sub-agent-lifecycle.test.ts"],
  },
  {
    id: "AGENTS-4 a message to a finishing sub-agent is lost",
    file: "packages/plugins/agents/src/index.ts",
    from: "!child.stopped && child.unread.length > 0 ?",
    to: "!child.stopped && child.unread.length < 0 ?",
    tests: ["packages/plugins/agents/test/steer.test.ts"],
  },
  {
    id: "AGENTS-5 a stopped sub-agent starts again for a message it had not seen",
    file: "packages/plugins/agents/src/index.ts",
    from: "!child.stopped && child.unread.length > 0 ?",
    to: "child.unread.length > 0 ?",
    tests: ["packages/plugins/agents/test/steer.test.ts"],
  },
  {
    id: "AGENTS-6 a new sub-agent goes on with the file of an earlier one",
    file: "packages/agent/src/index.ts",
    from: "if (existsSync(file)) return undefined;",
    to: "if (false) return undefined;",
    tests: ["packages/agent/test/sub-agent-lifecycle.test.ts"],
  },
  {
    id: "AGENTS-7 the agent waits for a sub-agent past its own time limit",
    file: "packages/plugins/agents/src/index.ts",
    from: "Math.min(left, MAX_TIMER_MS)",
    to: "MAX_TIMER_MS",
    tests: ["packages/agent/test/sub-agent-lifecycle.test.ts"],
  },
  {
    id: "AGENTS-8 what sub-agents spend is not on the agent's account",
    file: "packages/agent/src/charge.ts",
    from: 'await parent.append({ type: "usage", kind: "sub_agent", usage });',
    to: "",
    tests: ["packages/agent/test/sub-agent-lifecycle.test.ts"],
  },
  {
    id: "AGENTS-9 a turn that was cancelled is not charged",
    file: "packages/agent/src/charge.ts",
    from: "await charge(await child.usage(log)).catch(() => undefined);",
    to: "",
    tests: ["packages/agent/test/sub-agent-lifecycle.test.ts"],
  },
  {
    id: "AGENTS-10 a sub-agent goes on past the token limit of the agent",
    file: "packages/agent/src/charge.ts",
    from: 'account && isSpent(account) ? { pause: "budget" } : undefined',
    to: "undefined",
    tests: ["packages/agent/test/sub-agent-lifecycle.test.ts"],
  },
  {
    id: "REV-2 review events go to whichever kernel was set up last",
    file: "packages/plugins/review/src/index.ts",
    from: "(emitters.get(context.log) ?? first)?.(",
    to: "first?.(",
    tests: ["packages/agent/test/sub-agent-lifecycle.test.ts"],
  },
  {
    id: "SESSION-1 a closed session file is still written",
    file: "packages/session/src/file-log.ts",
    from: 'closed ? Promise.reject(new Error("the session is closed")) : log.append(body)',
    to: "log.append(body)",
    tests: ["packages/session/test/read-session.test.ts"],
  },
  {
    id: "MEMORY-1 what was undone goes into the memory",
    file: "packages/plugins/memory/src/unread.ts",
    from: "return branch.filter((entry) => newer.has(entry));",
    to: "return entries.slice(index + 1);",
    tests: ["packages/plugins/memory/test/unread.test.ts"],
  },
  {
    id: "MEMORY-2 messages said during a consolidation count as read",
    file: "packages/plugins/memory/src/unread.ts",
    from: "if (position?.size === size) continue;",
    to: "if (position?.size) continue;",
    tests: ["packages/plugins/memory/test/unread.test.ts"],
  },
  {
    id: "MEMORY-3 what does not fit is dropped",
    file: "packages/plugins/memory/src/unread.ts",
    from: "const whole = last === entries.at(-1);",
    to: "const whole = true;\n        last = entries.at(-1);",
    tests: ["packages/plugins/memory/test/unread.test.ts"],
  },
  {
    id: "MEMORY-4 the beginning of a fork is read twice",
    file: "packages/plugins/memory/src/unread.ts",
    from: "position?.id ?? session.header.forkedFrom?.entry",
    to: "position?.id",
    tests: ["packages/plugins/memory/test/unread.test.ts"],
  },
  {
    id: "MEMORY-5 read counts as read before the memory is written",
    file: "packages/plugins/memory/src/consolidator.ts",
    from: 'const { sources, commit } = "sources" in read ? read : { sources: read, commit: undefined };',
    to: 'const { sources, commit } = "sources" in read ? read : { sources: read, commit: undefined };\n    await commit?.();',
    tests: ["packages/plugins/memory/test/unread.test.ts"],
  },
  {
    id: "MEMORY-6 the memory's cost is not counted",
    file: "code/src/agent-session.ts",
    from: '?.log.append({ type: "usage", kind: "memory", usage })',
    to: "?.log.branch()",
    tests: ["code/test/memory-unread.test.ts"],
    runner: "node",
  },
  {
    id: "AGENTS-11 a reopened sub-agent is charged again for what it spent before",
    file: "packages/agent/src/charge.ts",
    from: "if (!known) charged = await usageOf(log);",
    to: "void log;",
    tests: ["packages/agent/test/sub-agent-lifecycle.test.ts"],
  },
  {
    id: "AGENTS-12 the end of a background sub-agent comes without its report",
    file: "packages/plugins/agents/src/index.ts",
    from: "${how}. Its report:\\n\\n${started.answer}`",
    to: "${how}.`",
    tests: ["packages/plugins/agents/test/plugin.test.ts"],
  },
  {
    id: "AGENTS-13 a sub-agent uses the shell of its agent: its commands wait and its cd moves the agent",
    file: "packages/agent/src/index.ts",
    from: "env: withOwnShell(env),",
    to: "env,",
    tests: ["packages/agent/test/sub-agent-lifecycle.test.ts"],
  },
  {
    id: "SHELL-18 the shells made from a shell go on when it is closed",
    file: "packages/env/src/shell/run.ts",
    from: "await Promise.allSettled(others.map((other) => other.dispose()));",
    to: "",
    tests: ["packages/env/test/own-shell.test.ts"],
  },
  {
    id: "AGENTS-14 agent_view without an id ignores wait_seconds",
    file: "packages/plugins/agents/src/index.ts",
    from: "await waitFor(atWork, input.wait_seconds, signal);",
    to: "",
    tests: ["packages/plugins/agents/test/exact.test.ts"],
  },
  {
    id: "SCREEN-1 of a long command the first lines are shown, not the end where the error is",
    file: "code/src/transcript.ts",
    from: 'OUTPUT_LINES, call.name === "bash")',
    to: "OUTPUT_LINES)",
    tests: ["code/test/transcript.test.ts"],
    runner: "node",
  },
  {
    id: "CONFIG-1 the endpoint named in the environment does not win over the file",
    file: "code/src/config.ts",
    from: "...environmentProvider(input.env, endpointModel)",
    to: "",
    tests: ["code/test/config.test.ts"],
    runner: "node",
  },
  {
    id: "LOG-UNDO what was undone comes back when an entry was being saved",
    file: "packages/session/src/log-core.ts",
    from: "if (moves !== asked) tree.moveLeaf(end);",
    to: "",
    tests: ["packages/session/test/rewind.test.ts"],
  },
  {
    id: "LOG-CLOSED going back writes to a session that was closed",
    file: "packages/session/src/file-log.ts",
    from: 'rewindTo(entryId) {\n      if (closed) throw new Error("the session is closed");',
    to: "rewindTo(entryId) {",
    tests: ["packages/session/test/read-session.test.ts"],
  },
  {
    id: "MEMORY-7 an empty reply counts as having read the sessions",
    file: "packages/plugins/memory/src/consolidator.ts",
    from: 'if (cleaned.length === 0) throw new Error("memory consolidation got an empty reply; MEMORY.md is as it was");',
    to: "if (cleaned.length === 0) return;",
    tests: ["packages/plugins/memory/test/consolidator.test.ts"],
  },
  {
    id: "SHELL-19 a sub-agent's commands go around a wrapped environment",
    file: "packages/env/src/local.ts",
    from: "if (this !== environment) return this;",
    to: "",
    tests: ["packages/env/test/own-shell.test.ts"],
  },
  {
    id: "SHELL-20 a second shell that cannot be cleaned up leaves the first one's command running",
    file: "packages/env/src/shell/run.ts",
    from: "await Promise.allSettled(others.map(",
    to: "await Promise.all(others.map(",
    tests: ["packages/env/test/own-shell.test.ts"],
  },
  {
    id: "AGENTS-15 the report of an earlier task is handed in for this one",
    file: "packages/plugins/agents/src/index.ts",
    from: "child.answer = NO_ANSWER;",
    to: "",
    tests: ["packages/agent/test/sub-agent-lifecycle.test.ts"],
  },
  {
    id: "AGENTS-16 a second task starts with the turns of the first used up",
    file: "packages/agent/src/index.ts",
    from: "(await kernel.usage(log)).turns + maxTurns!",
    to: "maxTurns!",
    tests: ["packages/agent/test/sub-agent-lifecycle.test.ts"],
  },
  {
    id: "CONFIG-2 the model of the endpoint in the environment is sent to another provider",
    file: "code/src/config.ts",
    from: "if (input.env.SAKURA_BASE_URL && merged.provider !== ENV_PROVIDER) merged.model",
    to: "if (false) merged.model",
    tests: ["code/test/config.test.ts"],
    runner: "node",
  },
  {
    id: "SSH-1 the second user of a server cannot run commands: the directory of the first is taken",
    file: "packages/env/src/connect-ssh.ts",
    from: "workDir = `/tmp/.sakura-remote-${uid",
    to: 'workDir = `/tmp/.sakura-remote${uid ? "" : ""}`;\n    void `${uid',
    tests: ["packages/env/test/ssh-environment.test.ts"],
  },
  {
    id: "ENV-MKDIR a path the system refuses in a way of its own (/proc/001/work) hangs the agent for ever",
    file: "packages/env/src/local.ts",
    from: "await makeDirectories(dirname(target));",
    to: "await mkdir(dirname(target), { recursive: true });",
    tests: ["packages/env/test/make-directories.test.ts"],
  },
  {
    id: "SHELL-21 a signal while the first command is being started leaves it running",
    file: "packages/env/src/local.ts",
    from: "      hookExit(); // before",
    to: "      setTimeout(hookExit, 0); // before",
    tests: ["packages/env/test/exit-cleanup.test.ts"],
  },
  {
    id: "LOCK-9 the lock of a session that is just being written counts as dead: two processes hold the session",
    file: "packages/session/src/file-log.ts",
    from: 'if (body === "") return Date.now() - mtimeMs > EMPTY_LOCK_MS;',
    to: "void mtimeMs;",
    tests: ["packages/session/test/file-lock.test.ts"],
  },
  {
    id: "AGENTS-17 a background sub-agent starts although the run was cancelled",
    file: "packages/plugins/agents/src/index.ts",
    from: "the background either).\n        if (signal.aborted)",
    to: "the background either).\n        if (input.background !== true && signal.aborted)",
    tests: ["packages/plugins/agents/test/interleaving.test.ts"],
  },
  {
    id: "TASKS-1 the list of tasks starts a program for every living one: 200 left running make the start five times slower",
    file: "packages/env/src/shell/jobs.ts",
    from: "startTimes.get(record.pid) === record.startTime",
    to: "localFacts.startTime(record.pid) === record.startTime",
    tests: ["packages/env/test/shell/many-tasks.test.ts"],
  },
  {
    id: "SUB-1 the run ends while a sub-agent still works: its report waits for the next message, exec throws the work away, and a goal is checked over and over",
    file: "code/src/sub-agents.ts",
    from: "toolCallCount === 0 && waits()",
    to: "false && toolCallCount === 0 && waits()",
    tests: ["code/test/sub-agents.test.ts"],
    runner: "node",
  },
  {
    id: "SUB-2 a run that was cancelled or failed leaves the background sub-agents working",
    file: "code/src/sub-agents.ts",
    from: 'if (result.reason !== "done") await agent.stopSubAgents();',
    to: "",
    tests: ["code/test/sub-agents.test.ts"],
    runner: "node",
  },
  {
    id: "SUB-3 the wait for sub-agents is not counted in the time limit",
    file: "code/src/sub-agents.ts",
    from: "limits?.continueRun();",
    to: "",
    tests: ["code/test/sub-agents.test.ts"],
    runner: "node",
  },
  {
    id: "SUB-4 sub-agents are limited in number",
    file: "code/src/agent-session.ts",
    from: "subAgents: { ...UNLIMITED, ",
    to: "subAgents: { ",
    tests: ["code/test/sub-agents.test.ts"],
    runner: "node",
  },
  {
    id: "SUB-5 sub-agents get the plugins of the screen: the agent's own live output goes to them",
    file: "code/src/agent-session.ts",
    from: "[...NOT_INHERITED, ...ofThisConversation]",
    to: "NOT_INHERITED",
    tests: ["code/test/sub-agents.test.ts"],
    runner: "node",
  },
  {
    id: "SUB-6 the pauses of the wait are shown as ends of the run",
    file: "code/src/sub-agents.ts",
    from: 'if (result.pause !== "input" && end)',
    to: "if (end)",
    tests: ["code/test/sub-agents.test.ts"],
    runner: "node",
  },
  {
    id: "SUB-7 the output of a sub-agent's command shows under a command of the agent",
    file: "packages/agent/src/index.ts",
    from: "const childTools = toolsWith(undefined);",
    to: "const childTools = tools;",
    tests: ["code/test/sub-agents.test.ts"],
    runner: "node",
  },
  {
    id: "SUB-8 an empty reply is asked again only when a sub-agent has ended",
    file: "code/src/sub-agents.ts",
    from: "while (!asked && !cancelled",
    to: "while (!cancelled",
    tests: ["code/test/sub-agents.test.ts"],
    runner: "node",
  },
  {
    id: "WAKE-1 a command that asked to wake the agent starts a run that nobody sees",
    file: "code/src/agent-session.ts",
    from: "    wake: false,\n",
    to: "",
    tests: ["code/test/sub-agents.test.ts"],
    runner: "node",
  },
  {
    id: "CONFIG-3 the model named for another provider is sent to the endpoint of model.json",
    file: "code/src/config.ts",
    from: "if (merged.provider === MODEL_FILE_PROVIDER) merged.model",
    to: "if (false) merged.model",
    tests: ["code/test/config.test.ts"],
    runner: "node",
  },
  {
    id: "CONFIG-4 a profile's model is lost, or sent to the endpoint of model.json",
    file: "code/src/config.ts",
    from: " && profile.model === undefined;",
    to: ";",
    tests: ["code/test/config.test.ts"],
    runner: "node",
  },
];

const filter = process.env.MUTATION_FILTER ?? "";
const selected = MUTATIONS.filter((mutation) => mutation.id.includes(filter));
/** `--check`: only whether each mutation still fits the source it changes. It takes a moment, so the commit tier can tell before CI does. */
if (process.argv.includes("--check")) {
  const lost = selected.filter(({ file, from }) => readFileSync(file, "utf8").split(from).length !== 2);
  for (const { id, file } of lost) console.log(`NOT APPLIED ${id} (${file})`);
  console.log(`${selected.length - lost.length} of ${selected.length} mutations fit the source`);
  process.exit(lost.length === 0 ? 0 : 1);
}

let restore;
const restoreNow = () => {
  if (restore) restore();
  restore = undefined;
};
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    restoreNow();
    process.exit(130);
  });
}

// the tests of some rules run only where the OS sandbox works (not in most containers): there the rule is said to be skipped, and in CI that is a failure
const here = { sandbox: (await import("../packages/env/src/index.ts")).isLocalSandboxAvailable() };

const rows = [];
for (const mutation of selected) {
  if (mutation.needs && !here[mutation.needs]) {
    rows.push([mutation.id, "SKIP"]);
    continue;
  }
  const original = readFileSync(mutation.file, "utf8");
  const count = original.split(mutation.from).length - 1;
  if (count !== 1) {
    rows.push([mutation.id, `NOT APPLIED (pattern found ${count} times)`]);
    continue;
  }
  restore = () => writeFileSync(mutation.file, original);
  writeFileSync(mutation.file, original.replace(mutation.from, mutation.to));
  let outcome;
  try {
    const [command, args] = mutation.runner === "node" ? [process.execPath, ["--disable-warning=ExperimentalWarning", "--test", ...mutation.tests]] : ["npx", ["vitest", "run", ...mutation.tests]];
    const env = { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" }; // CI turns colours on; they split the counts
    execFileSync(command, args, { stdio: "pipe", encoding: "utf8", timeout: 300_000, env });
    outcome = "SURVIVED";
  } catch (error) {
    // Caught only when a test failed. A crash, a build error or a timeout proves nothing about the rule.
    const output = stripVTControlCharacters(`${error.stdout ?? ""}${error.stderr ?? ""}`);
    const failed = Number(output.match(/ℹ fail (\d+)/)?.[1] ?? output.match(/Tests\s+(\d+) failed/)?.[1] ?? 0);
    outcome = error.signal ? "TIMEOUT" : failed > 0 ? "caught" : "CRASHED";
  } finally {
    restoreNow();
  }
  rows.push([mutation.id, outcome]);
}

for (const [id, outcome] of rows) console.log(`${outcome.padEnd(10)} ${id}`);
const skipped = rows.filter(([, outcome]) => outcome === "SKIP").length;
const bad = rows.filter(([, outcome]) => outcome !== "caught").length - (process.env.CI ? 0 : skipped);
console.log(`${rows.filter(([, outcome]) => outcome === "caught").length} of ${rows.length} caught${skipped ? `, ${skipped} skipped (no OS sandbox here)` : ""}`);
process.exit(bad === 0 ? 0 : 1);
