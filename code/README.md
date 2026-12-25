# sakuracode

[English](README.md) · [简体中文](README.zh-CN.md)

**sakuracode is an open-source terminal coding agent (a command-line AI coding assistant).** It reads and edits your code, runs shell commands and tests, and works toward a goal on its own, using any model endpoint that speaks Chat Completions (you choose it with environment variables or a `model.json`; OpenAI, Anthropic and DeepSeek are built in). Every tool call is checked by an automatic review before it runs. It is built on the [Sakura agent framework](../README.md) (npm package `sakura-agent`) and is similar in use to OpenAI Codex CLI and Claude Code.

```bash
npm install -g sakuracode
export DEEPSEEK_API_KEY=...   # or OPENAI_API_KEY, or ANTHROPIC_API_KEY; no config file is needed
sakuracode "explain this repository"
```

* Interactive inline session: your terminal's scrollback is kept, the prompt and the status line stay on the last rows of the window. A big paste is shown as `[Pasted Content N chars]` and sent in full.
* Replies are rendered as **Markdown** (headings, lists, tables, fenced code, links). `exec` writes Markdown too.
* Slash commands, `!shell`, `@file` mentions, resume, fork, undo, `/compact`, long-running goals (`/goal`), MCP servers, image input.
* Steer, queue or cancel while the agent works.
* `exec` mode for scripts and CI, with a `--json` event stream; config file with profiles.
* Automatic review of every tool call (hard rules, then a reviewer model); every decision is recorded in the session file.
* Long sessions: the conversation is compacted when the context fills, and sessions can be resumed later.
* Not tied to a provider: any Chat Completions endpoint works with three environment variables or a `model.json`; OpenAI, Anthropic and DeepSeek are built in.

## Defaults

| | |
|---|---|
| Working directory | The agent starts in the directory where you launched the command and **may go anywhere**. Nothing is restricted to the directory and no outside-directory rule is enabled. (`-C DIR` only changes where it starts.) |
| Review | **On.** The default uses hard rules and a reviewer model. Select `manual` to approve or reject each tool call yourself. |
| Redaction | **Off.** Turn it on with `--redact`, `redaction = true` in the config, or `/redaction on`. It hides secrets from the model provider; the session file on disk keeps the real values. |
| Memory | **On.** Loads `~/.sakura/memory/MEMORY.md` and `~/.sakura/projects/<key>/memory/MEMORY.md` together (200 lines / 25 KB each). Under `--sandbox` only the project index loads. Only the project file is consolidated automatically. Disable both loading and consolidation with `--no-memory` or `memory = false`. |
| Sub-agents | **On, with no limit on their number.** See "Sub-agents" below. `read-only` has none. |
| Skills | **On.** Loads a compact `name + description` index from `.agents/skills/`, `~/.sakura/skills/`, and `~/.agents/skills/` (`SKILL.md` frontmatter); full skill files are read on demand. Only accessible files are used. Disable with `--no-skills` or `skills = false`. |
| Browser | **On when the package `sakura-agent-tools` is installed** (it is a dependency: `npm install -g sakuracode` brings it): the agent gets a Chrome it drives, with a window that opens behind your work. `--no-browser` or `browser = false` turns it off (see [Browser](#browser)). |
| Output | Markdown. |
| Thinking | **Medium** when the selected compatibility preset supports reasoning; otherwise no effort setting is sent. Use `--thinking off` to request no reasoning on a supported model. |
| Idle compaction | **Off.** Turn it on with `auto_compact_idle = true`: after 15 minutes without activity, contexts of at least 20,000 tokens are compacted. Activity resets the timer; running work and a nonempty prompt defer it. Compaction when the context fills is always on. |
| Run time limit | None unless `--time-limit` or `time_limit_seconds` is set. |
| Command time | A command the agent runs in the foreground that is still running after **15 minutes** is **moved to the background, not stopped**: the agent is told and is told again when it ends, and goes on. A `timeout` the agent gives still stops the command. Background commands keep running when you leave: `/tasks` lists them (also the next time you start), `/tasks stop N` or `/tasks stop all` stops them, and leaving with some running asks once. Each command runs in a new shell that starts where the last one ended (directory, exported variables and functions carry over; variables that were not exported do not). |

### Is it safe to let it run commands?

By default it is **not sandboxed**: the agent runs with your user's permissions and may read and change files anywhere you can, and run any command. What stands between it and your machine is the automatic review (hard rules first, then a reviewer model), which checks writes, command expansions, credential access and catastrophic patterns, refuses what it judges harmful, and records every decision in the session file. A review is a judgement, not a wall: for untrusted work run sakuracode inside a container or virtual machine you provide. The conversation, including the content of files the agent reads, is sent to the model provider you chose (the reviewer is a second request to the same provider unless you configure another); with `--redact`, secrets are replaced by placeholders before a request leaves, while the session file on your disk keeps the real values.

`--sandbox` (off by default; macOS Seatbelt, Linux bubblewrap) confines **shell commands** and the file tools: writes only in the working directory and a private temporary directory, no reading of `~/.ssh`, `~/.aws`, `~/.sakura` and similar, keys and agent sockets removed from the environment, and with `--no-sandbox-network` no network (a server started inside cannot listen either). In the working directory, `.git` and `.agents` stay **read-only**, because git runs hooks and config commands, and later sessions read skills, outside the sandbox with your rights; so `git commit` does not work inside it (on macOS `git init` does not either; on Linux a `.git` or `.agents` that did not exist when the session started is not protected). What it does not cover: the browser (off under `--sandbox`; `--browser` with it is an error, because the browser and the code given to it run outside), MCP servers (refused under `--sandbox`), the review and the requests to the model provider, and files you run yourself later (`package.json` scripts, `.envrc`, a `Makefile`). It limits what commands do now; it is not a container.

## Install and run

Requires Node 22.18 or newer (older versions print an npm warning).

For a local checkout, run these commands from the repository root. They build and launch that checkout without replacing a global installation:

```bash
npm --prefix code run build
node code/dist/code/bin/sakuracode.mjs --version
node code/dist/code/bin/sakuracode.mjs --permissions manual
```

The startup banner uses the original `✿ sakuracode` character mark on its first line.

```bash
npm install -g sakuracode
```

### First start: tell it which model to use

Any one of these three is enough:

1. **A key you already have.** With `DEEPSEEK_API_KEY`, `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` set, it starts; the first one that is set is used.
2. **Three environment variables**, for any other endpoint that speaks Chat Completions (streaming and tool calls):

   ```bash
   export SAKURA_BASE_URL=https://api.example.com/v1   # the address
   export SAKURA_MODEL=your-model-name                 # the model there
   export SAKURA_API_KEY=...                           # the key
   ```

3. **A file, `~/.sakura/model.json`**, so that you need not set the address and the model each time:

   ```json
   { "base_url": "https://api.example.com/v1", "model": "your-model-name", "context_window": 128000 }
   ```

   The key is not kept in the file: it is read from `SAKURA_API_KEY`, or from the variable you name with `"key_env"`. Optional: `context_window` (128,000 when left out), `compat` (`deepseek`, `deepseek-flash`, `commandcode-deepseek`, `moonshot`, `openai`, `qwen`), `images`, `headers`, `session_header`.

A profile that names a model uses the provider of the config file, not `model.json`. When several are there: flags, then the environment variables of 2, then `model.json`, then the config file, then the keys of 1.

`context_window` matters: the status line and automatic compaction count against it. `sakuracode providers` shows which providers are known and whether their key is set (never the key itself). It creates `~/.sakura/sessions/` on the first start.

To switch between several endpoints, name them as `[providers.NAME]` in `~/.sakura/config.toml` (same fields; see Config) and pick one for a run with `--provider NAME`.

If something is missing, it says what to do:

| Situation | What you see | Exit code |
|---|---|---|
| No key set for any provider | `no API key found; set one of: ...` | 2 |
| The provider you chose has no key | `provider "myprovider" needs the environment variable MY_API_KEY` | 1 |
| Interactive command in a pipe or script | `the interactive session needs a terminal; use sakuracode exec for pipes and scripts` | 2 |

### Commands

```bash
sakuracode                          # interactive session
sakuracode "fix the failing test"   # interactive, the prompt is sent at once
sakuracode --provider anthropic     # choose the provider
sakuracode -i error.png "what does this error mean?"   # attach an image
sakuracode resume --last            # continue the latest session (a picker without --last)
sakuracode fork --last              # copy the latest session into a new one
sakuracode review --base main       # review the changes against main, print the review
sakuracode exec "summarise this repo"            # one run, Markdown on stdout
sakuracode exec --json "list the TODOs" | jq .   # events as JSON lines
echo "explain this error" | sakuracode exec -    # prompt from stdin
sakuracode sessions                 # list sessions
sakuracode providers                # providers and whether their key is set (never the key)
sakuracode acp                      # serve the Agent Client Protocol on stdin/stdout (see below)
```

### Options

| Option | Meaning |
|---|---|
| `--provider NAME` | `deepseek`, `openai`, `anthropic`, or a provider from the config file |
| `-p, --profile NAME` | settings profile from the config file |
| `-m, --model NAME` | model of the provider |
| `--permissions NAME` | `auto` (default), `read-only`, `strict`, `manual`, `full-access` |
| `-i, --image FILE[,FILE]` | attach images to the first prompt (png, jpg, gif, webp, bmp); `@pic.png` in a prompt or a dropped file path does the same |
| `--redact` / `--no-redact` | redaction on / off (default off) |
| `--thinking LEVEL` | `off`, `low`, `medium`, `high`. DeepSeek also offers `xhigh` and `max`. A level the model does not offer becomes the nearest one above it, or its highest. |
| `--max-tokens N` | output limit per model request |
| `-C, --cwd DIR` | directory to start in (with `--ssh`/`--docker`: the absolute path on the other side) |
| `--ssh HOST` | run the tools on another machine over ssh (a name from `~/.ssh/config` or `user@host`); the agent and the session stay here |
| `--docker CONTAINER` | run the tools in a running container (`docker exec`) |
| `--time-limit SECONDS` | how long one run may take: the agent sees the time left and is asked to finish near the end (also `time_limit_seconds` in the config) |
| `--browser`, `--no-browser` | ask for the browser (it is an error when the package is missing, or with `--ssh`, `--docker` or `--sandbox`), or turn it off; see [Browser](#browser) |
| `--resume REF` | continue a session (id, id prefix, `last`) |
| `--json` | `exec`: events as JSON lines (first line `session`, last line `result`) |
| `--raw` | `exec`: write the Markdown as it is even on a terminal |
| `-q, --quiet` | `exec`: no progress lines on stderr (warnings and errors are still shown) |
| `--output-last-message FILE` | `exec`: also write the final reply to FILE |
| `--no-color` | no colours |

`exec` exit codes: 0 done, 1 error, 2 usage error or paused by the review breaker, 3 the time limit (`--time-limit`) was reached, 130 cancelled. In `exec`, progress goes to stderr (one line per tool call) and the final reply goes to stdout; on a terminal it is rendered, in a pipe it is the raw Markdown.

## In the session

| Key | While idle | While the agent works |
|---|---|---|
| Enter | send | **steer**: delivered before the agent's next model request |
| Command-Enter (set up once, see below), Tab | Command-Enter sends; Tab completes a slash command | **queue**: handled when the agent would stop |
| Shift-Tab | cycle auto, strict, read-only and full-access. Select manual with `/permissions`. | applied when the run ends |
| Esc | close the popup | **cancel** the run |
| Ctrl-C | clear the prompt; twice on an empty prompt leaves | cancel the run |
| Ctrl-D | leave (empty prompt) | |
| Shift-Enter, Alt-Enter, Ctrl-J, or `\` then Enter | new line in the prompt | |
| Up / Down | history, or move between lines | |
| Ctrl-A/E/K/U/W/Y, Alt-arrows | readline-style editing | |

Messages typed during a run show above the prompt as "steering" or "queued" until the agent takes them.

Terminals keep Command-Enter for themselves (Ghostty and iTerm2 use it for full screen), so tell yours once to send `ESC [13;9u`. In iTerm2: Settings > Keys > Key Bindings, Command-Enter, "Send Escape Sequence", `[13;9u`. Where that is not possible, as in macOS Terminal, use Tab.

```
# Ghostty (~/.config/ghostty/config)
keybind = super+enter=csi:13;9u
```

```json
// VS Code (keybindings.json)
{ "key": "cmd+enter", "command": "workbench.action.terminal.sendSequence", "args": { "text": "\u001b[13;9u" }, "when": "terminalFocus" }
```

Foreground shell commands show a bounded output preview while they run. The final tool result supplies the exit status and final output. ACP supports the same preview; custom execution environments can still return only final output.

Model IDs can contain slashes. Both `/model commandcode deepseek/deepseek-v4.1-flash` and `/model commandcode/deepseek/deepseek-v4.1-flash` preserve the full model ID when `commandcode` is configured.

### Slash commands

| Command | |
|---|---|
| `/help` | list the commands |
| `/status` | session, directory, model, permissions, context left, input (cached and new), cache hit rate, output |
| `/model [provider[/model]]` | switch provider and model; alone: pick one from a list (the agent is closed and recreated on the same session file) |
| `/thinking [level]` | show the current effort and open an arrow-key picker; a level changes it within the same conversation |
| `/permissions [auto\|read-only\|strict\|manual\|full-access]` | change what is reviewed; alone: pick from a list |
| `/redaction [on\|off]` | hide secrets from the model; alone: pick from a list. Off: what was hidden stays hidden, new secrets go out as they are. On: everything is hidden, also what went out before. What was hidden is remembered until you leave: a conversation resumed with redaction off sends its old secrets as they are |
| `/rename <name>` | give the session a name |
| `/compact` | summarise the conversation to free context |
| `/new`, `/clear` | start a new session (`/clear` also clears the screen) |
| `/resume [id\|last]` | continue an earlier session (a picker without argument) |
| `/fork` | copy this session into a new one and continue there |
| `/undo` | go back to before your last message and put it back in the prompt (Esc twice on an empty prompt does the same) |
| `/init` | have the agent write an `AGENTS.md` |
| `/review [focus]` | have the agent review the uncommitted changes |
| `/diff` | show `git diff` |
| `/goal [objective\|clear]` | show the goal; with text, set it and start working on it; `clear` ends it |
| `/loop [interval prompt]` | run a prompt again and again while the session is open (`/loop 10m check the build`); alone it lists the jobs; `/loop stop\|pause\|resume [id]` |
| `/in <duration> <prompt>` | run a prompt once, later (`/in 20m look at the deploy`) |
| `/mcp` | pick an MCP server to see its tools or why it failed, or start them all again |
| `/exit`, `/quit` | leave |

`!command` runs a shell command yourself and shows the output (the agent does not see it). `@path` in a prompt names an existing file or directory to the agent.

### Permission presets

| Preset | |
|---|---|
| `auto` (default) | review on |
| `read-only` | review on, and the agent only gets the `read` tool |
| `strict` | review on; three refusals in a row pause the run |
| `manual` | wait for your approval on each tool call; irreversible commands are refused without asking |
| `full-access` | review off; only irreversible commands are refused |

Every preset refuses irreversible commands at once: deleting the root, home, working or parent directory, formatting or overwriting a disk, changing permissions of the whole filesystem, a fork bomb, shutting down. The rule reads the text of the command, so it stops a slip, not a script that hides one: for real isolation use a container or `--sandbox`. To run such a command yourself, type `!command`.

None of them restricts the working directory: the review plugin runs with `directoryRules: false`, so a path outside the launch directory is not a reason to refuse. In the automatic review presets, the hard rules and the reviewer model check writes, command expansions, credentials and destructive commands.

### Scheduled prompts

`/loop 10m <prompt>` and `/in 20m <prompt>` start a turn by themselves later, as if you had typed the prompt; the agent can also ask to be woken (the `schedule_wakeup` tool: 1 to 60 minutes, one pending at a time). Times are `30s`, `5m`, `every 2h`, `in 1d`. A job fires only when the session is idle and you are not typing, once (never a burst to catch up), with the permission mode the session already has. `2 scheduled` in the status line counts the active jobs; `/status` shows the next one. Jobs are saved in the session: `/resume` brings them back, and a time that passed while the program was closed fires once. They live only while the session is open; there is no background service. A job ends after 3 failed turns, on a quota or rate-limit stop, after 200 runs or after 30 days, and a session holds at most 10. Settings are in the `[schedule]` table (see Config).

For work with no session open, use the system scheduler with `exec`, for example this crontab line (every day at 9, the reply goes to a file):

```cron
0 9 * * * cd ~/project && sakuracode exec -q --output-last-message ~/daily.md "check for new failing tests and summarise them"
```

## Use with T3 Code and other ACP clients

`sakuracode acp` speaks the [Agent Client Protocol](https://agentclientprotocol.com) (ACP, version 1) on stdin and stdout, so an ACP client can run it as its coding agent. Stdout carries only protocol messages; logs go to stderr (`SAKURACODE_ACP_LOG=off|error|warn|info|debug`, default `warn`).

**T3 Code:** Settings, Providers, Add provider, Show more, **Local ACP command**. Fill in the form like this.

Use **absolute paths** everywhere: T3 Code starts the command from its own working directory, so a relative path fails, and a desktop app often has a shorter `PATH` than your shell. Find the paths in a terminal with `which node` and `which sakuracode` (or `npm root -g`).

| Field | Value |
|---|---|
| Name | `Sakura Code` (any name) |
| Executable | the absolute path of `node`, for example `/opt/homebrew/bin/node` |
| Arguments | one row each: `--disable-warning=ExperimentalWarning`, then the absolute path of `sakuracode.mjs` (for a global install: `<npm root -g>/sakuracode/dist/code/bin/sakuracode.mjs`; in a checkout: `<repo>/code/bin/sakuracode.mjs`), then `acp` |
| Environment | the key of your provider, for example `DEEPSEEK_API_KEY`, `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` (a desktop app does not see the variables of your shell) |

If your `PATH` is complete in the app, the executable can be the absolute path of the `sakuracode` command (`which sakuracode`) with the single argument `acp`.

**Paseo:** install the [paseo-sakura](https://github.com/Vist233/paseo-sakura) plugin (`paseo plugin install git:Vist233/paseo-sakura`, then `"pluginsEnabled": true` in `~/.paseo/config.json` and `paseo daemon restart`). It adds **Sakura Code** with the Sakura icon. Install it on each computer that runs a Paseo daemon; phones and computers that only connect to it need nothing. Put your key in `agents.providers.sakura.env`, and the absolute command in `agents.providers.sakura.command` if the daemon's `PATH` lacks `sakuracode`; leave out `extends`, which replaces the plugin and its icon. See its README.

Then start a chat with that provider. To check it by hand, run `sakuracode acp` and paste `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}` followed by Enter: one JSON line comes back.

The model picker lists every configured and built-in provider. Pick a provider to switch within the same conversation. Models with a reasoning effort have a thinking selector. The review selector offers `auto`, `read-only`, `strict`, `manual` and `full-access`. All review modes are persisted per session except `full-access`, which resumes as `auto` on reopen.

To approve calls in the terminal, start with `--permissions manual` or enter `/permissions manual`. The terminal shows the tool arguments. Use Up/Down or Tab to select Allow once or Reject, then Enter to confirm. Esc or Ctrl-C cancels the turn. Typed letters and pasted text cannot approve a call. ACP also supports native session discovery and resume.

In T3, set **Review mode** in the model menu to **Manual** to make Sakura send approval requests. Set **Permissions** below the prompt to **Supervised** to make T3 display them.

ACP clients can find saved chats with `session/list`, replay them with `session/load`, or continue them without replay with `session/resume`. The DeepSeek selector offers Off, Low, Medium, High, Extra high, and Max. The selected level is restored with the session.

What works now: chat with streamed replies and reasoning, cancelling a running turn, several chats at once (one prompt at a time in each). New chats use the configured review mode (default `auto`: every call is reviewed); `--permissions` or `--yolo` after `acp` overrides it, and clients can switch to any mode including `full-access` (reopening a `full-access` session falls back to `auto`). Tool calls show as cards (reads, edits with diffs, commands with output), the context meter follows each reply, and an idle chat can be compacted in the background after the cache lifetime when `auto_compact_idle` is on (the same `auto_compact_*` and `cache_ttl_minutes` settings as the terminal), and `/compact`, `/status` and `/goal` work in the chat, and so do `/loop` and `/in` (scheduled prompts, experimental here: a fired job streams its turn to the client without a prompt request, and a client may not show it; it is in the conversation either way and appears when the chat is opened again) (`/goal <objective>` sets a goal and works on it until a check says it is reached; `/goal` shows it, `/goal clear` ends it). You can attach images and files, open an earlier chat again (it is replayed), and the MCP servers your client lists (stdio) are started with the chat. See `docs/acp-design.md`.

Published 0.5.5 has known ACP defects: the configured run limit is not applied, saved thinking overrides explicit startup thinking on resume, and idle compaction can use a stale measurement after a rebuild. Version 0.5.6 fixes these issues and the generic wrapped-tool title. T3 icon and timeline-fold policies belong to T3 and are not changed by installing Sakura.

## Config

ACP sends provider retry notices and tool-image previews. Reopened sessions use the saved image bytes. A result can show up to four previews, at most 2 MB each and 3 MB combined; unavailable or larger images get an omission notice. Clients choose how to display these protocol values.

`~/.sakura/config.toml` (set `SAKURA_HOME` to use another directory; sessions are stored in `sessions/` beside it). Precedence: defaults < file < profile < environment (`SAKURA_PROVIDER`, `SAKURA_MODEL`) < flags.

Settings are read at startup. Restart to apply file changes. `/status` shows the effective model, thinking, review, redaction, compaction, run time limit and output limit. `/thinking`, `/model`, `/permissions` and `/redaction` apply within the open conversation. They do not edit the config file. Thinking defaults to medium on a supported preset. On resume, an explicit startup thinking value (file, profile or flag) overrides the saved session value; otherwise the saved value is restored for the same provider/model. A different model uses its supported default if the previous effort is unavailable. A level the model does not offer becomes the nearest one above it, or the model's highest (Max on a model up to High is High); the status line shows the level in use. With `compat = "qwen"` (Qwen through Model Studio's OpenAI-compatible mode) Off sends `enable_thinking: false`, Low and Medium send a thinking budget of 4,096 and 16,384 tokens, and High leaves the budget to the model.

```toml
provider = "deepseek"
permissions = "auto"
redaction = false
browser = true               # on by default when the package sakura-agent-tools is installed; false turns it off; true asks for it (an error without the package)
thinking = "medium"
max_tokens = 32000
# idle auto-compaction: after cache_ttl_minutes without activity, a context of at least
# auto_compact_min_tokens (never below 1000) is compacted; a profile may set these too
cache_ttl_minutes = 15
auto_compact_min_tokens = 20000
auto_compact_idle = false    # off by default; true turns idle compaction on
# time_limit_seconds = 1800   # how long one run may take; the agent sees the time left in every request and is asked to finish at 80%

[schedule]                         # scheduled prompts (/loop, /in and the agent's schedule_wakeup tool)
enabled = true
min_interval_minutes = 1
max_jobs = 10                      # per session
max_runs = 200                     # per job; also the self wake-ups of a session
expire_days = 30
wakeup_tool = true                 # the agent may wake itself
jitter_percent = 0                 # a recurring job may fire up to this share of its period late

[profiles.cheap]
provider = "deepseek"
thinking = "low"

[providers.lab]                    # any Chat Completions endpoint
base_url = "https://example.com/v1"
model = "some-model"
key_env = "LAB_API_KEY"
context_window = 128000
compat = "deepseek"                # a framework compat preset: deepseek, deepseek-flash, commandcode-deepseek, moonshot, openai, qwen
headers = { "x-team" = "a" }
session_header = "x-session-id"    # header that gets the session id, if the endpoint wants one

[mcp.servers.files]
command = "npx"
args = ["-y", "some-mcp-server"]
```

### Browser

The browser is on by default when `sakura-agent-tools` is installed (a dependency of sakuracode, so a normal install has it); without it, or with `--ssh`, `--docker` or `--sandbox`, sakuracode simply has no browser and says nothing. Ask for it with `--browser` (or `browser = true`) and a missing package, a remote machine or the sandbox becomes an error. `--no-browser` turns it off. If Chrome or Chromium is not installed, the tool says so and the agent asks you; it never installs one. The agent gets one tool, `browser`, whose input is Playwright code; names and tabs stay between calls.

* It has a window by default, so you can watch and sign in; on macOS it opens behind what you are doing and never takes your keyboard (on Linux a window needs a display or Xvfb; without either there is none; on Windows the window is also shown). Say "close the window" and the agent works without one (the tool's `window` parameter); `BROWSER_USE_HEADLESS=1` in the environment means no window at all (scripts and tests).
* Chrome (or Chromium) must be installed. macOS and Linux are supported.
* It is a Chrome of its own, not your everyday one: Chrome does not let programs drive the profile you browse with. Sign in once in its window; it stays signed in, with and without a window. The data is in `~/.sakura/browser`, one for all projects; delete that directory to sign out of everything.
* Two visits to the same website are a random 1 to 3 s apart, so that a loop over many pages is not a burst. Sites on this computer have no pause. When a site refuses (403, 429, 503), the agent is told to stop and tell you.
* Sessions that run at the same time share the same Chrome, each in its own tab. The last one to end closes it.
* In the reviewed modes every browser call is judged again, also when the same code was allowed before, because it may meet another page. `read-only` has no browser, and it does not go with `--ssh` or `--docker`.

### Sub-agents

The agent can hand work to sub-agents (`delegate`, `agent_view`, `agent_stop`); they are on, and their number has no limit. A sub-agent starts with an empty context, works with the same tools and under the same review, and cannot start sub-agents of its own. The agent can write to one that is working and can go on with one that has finished.

* A run is over when the agent has said its last word **and** no background sub-agent works any more: each report reaches the agent in the same run, in `exec` and in an editor too. You can write to the agent while it waits.
* Esc (or a cancel, or the time limit) stops the sub-agents as well.
* What they spend is on the account of the session. Many at once can cost a lot; `--time-limit` bounds the time.
* Their conversations are in `~/.sakura/sessions/<session id>/agents/`.
* `read-only` has no sub-agents: that preset has the read tool and nothing else.

### Providers

| Name | Endpoint | Model | Key |
|---|---|---|---|
| `deepseek` | `https://api.deepseek.com` | `deepseek-flash` | `DEEPSEEK_API_KEY` |
| `openai` | `https://api.openai.com/v1` | `gpt-5` | `OPENAI_API_KEY` |
| `anthropic` | `https://api.anthropic.com/v1/` | `claude-sonnet-5-5` | `ANTHROPIC_API_KEY` |

DeepSeek uses the framework's `compatPresets["deepseek-flash"]` (Extra high and Max are offered; Extra high is sent as High). Any other Chat Completions endpoint works by adding a model record with its preset. Without `-p`, the first provider whose key is set is used. Keys are read from the environment and never printed or stored.

## Frequently asked questions

**Which models does it work with?** Any endpoint that speaks Chat Completions (streaming and tool calls), set up with three environment variables or `~/.sakura/model.json` (see First start). OpenAI, Anthropic and DeepSeek are built in.

**Where are my sessions stored, and how do I continue one?** In `~/.sakura/sessions/` (set `SAKURA_HOME` to use another directory), one append-only file per session. `sakuracode resume --last` continues the latest one; `sakuracode sessions` lists them; `/fork` copies one.

**What happens when the conversation gets too long?** It is summarised automatically when the context fills (and, if `auto_compact_idle` is on, after a few idle minutes), or when you type `/compact`; the recent part stays word for word. `/status` shows how full the context is and how much of the input came from the provider's cache.

**Can I use it in scripts and CI?** Yes: `sakuracode exec "task"` runs one prompt without a screen, writes the reply to stdout and progress to stderr, and exits with 0 (done), 1 (error), 2 (usage error or paused by the review) or 130 (cancelled). `--json` gives the events as JSON lines.

**Can I keep it working toward a goal on its own?** Yes: `/goal "make the tests pass"` sets a goal and starts working; the agent is checked against it before it may stop.

**How is it different from Codex CLI?** Codex CLI is OpenAI's product with sandbox modes and approval policies. sakuracode is the reference terminal of the open-source Sakura framework: it offers automatic review and manual approvals, works with any Chat Completions endpoint, and is built only on the public SDK, so everything it does you can also do in your own agents with `sakura-agent`.

## Development

Run these commands from the repository root:

```bash
npm ci
npm --prefix code start
npm --prefix code test        # includes pseudo-terminal tests (needs python3)
npm --prefix code run typecheck
npm pack ./code               # build the release tarball (npm publish ./code publishes it)
```

The suite uses no network. To test a real provider, run `node --disable-warning=ExperimentalWarning code/test/live/interactive.ts PROVIDER WORKDIR [HOME]`.

Documents: [docs/design.md](docs/design.md) (modules and interfaces), [docs/test-report.md](docs/test-report.md) (what was run, including failures), [docs/framework-gaps.md](docs/framework-gaps.md) (what the framework lacks, with proposed changes).

## Not done

Clipboard image paste, wake-up of the agent by finished background commands, your own kinds of sub-agents, a `--full-auto` style flag (use `--permissions full-access`), themes, and a TOML array-of-tables config. See `docs/framework-gaps.md` for why some of them wait on the framework.
