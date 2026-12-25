# sakuracode

[English](README.md) · [简体中文](README.zh-CN.md)

**sakuracode 是一个开源的终端编程 Agent（命令行 AI 编程助手）。** 它读写你的代码，运行 shell 命令和测试，能朝着一个目标自己一直做下去；支持任何说 Chat Completions 的模型接口（用环境变量或 `model.json` 自己选；OpenAI、Anthropic 和 DeepSeek 内置）。默认使用自动审核。选用人工审核时，每次工具调用都等待你确认。它基于 [Sakura Agent 框架](../README.zh-CN.md)（npm 包 `sakura-agent`），用法上类似 OpenAI Codex CLI 和 Claude Code。

```bash
npm install -g sakuracode
export DEEPSEEK_API_KEY=...   # 或 OPENAI_API_KEY、ANTHROPIC_API_KEY；不需要配置文件
sakuracode "解释一下这个仓库"
```

* 交互式的内联会话：终端的回滚历史保留，提示符和状态栏停在窗口最后几行。大段粘贴显示成 `[Pasted Content N chars]`，但完整发送。
* 回复按 **Markdown** 渲染（标题、列表、表格、代码块、链接）。`exec` 也输出 Markdown。
* 斜杠命令、`!shell`、`@文件` 引用、续接、分叉、撤销、`/compact`、长时间目标（`/goal`）、MCP 服务、图片输入。
* Agent 工作时可以引导、排队或取消。
* 适合脚本和 CI 的 `exec` 模式，带 `--json` 事件流；有带多个方案（profile）的配置文件。
* 工具调用支持自动审核和人工确认，每一次决定都记录在会话文件里。
* 长会话：上下文快满时自动压缩对话，会话之后可以续接。
* 不绑定服务商：任何 Chat Completions 接口用三个环境变量或一个 `model.json` 就能使用；OpenAI、Anthropic 和 DeepSeek 内置。

## 默认设置

| | |
|---|---|
| 工作目录 | Agent 从你启动命令的目录开始，并且**可以去任何地方**。没有任何东西被限制在这个目录里，也没有启用"目录之外"的规则。（`-C DIR` 只改变起点。） |
| 审核 | **开启。** 默认使用硬规则和审核模型。选择 `manual` 后，每次工具调用由你允许或拒绝。 |
| 脱敏 | **关闭。** 用 `--redact`、配置里的 `redaction = true` 或 `/redaction on` 开启。它向模型服务商隐藏密钥；磁盘上的会话文件保留真实内容。 |
| 记忆 | **默认开启。** 同时加载 `~/.sakura/memory/MEMORY.md` 和 `~/.sakura/projects/<key>/memory/MEMORY.md`，每份上限 200 行、25 KB。沙盒只加载项目记忆。自动归并只更新项目文件。用 `--no-memory` 或 `memory = false` 关闭加载和归并。 |
| 子 Agent | **开启，数量不限。** 见下文“子 Agent”。`read-only` 模式没有。 |
| 技能 | **开启。** 扫描 `.agents/skills/`、`~/.sakura/skills/` 与 `~/.agents/skills/` 中的 `SKILL.md` frontmatter，仅注入紧凑的 `name + description` 索引，正文按需读取。仅读取环境允许的文件。用 `--no-skills` 或 `skills = false` 关闭。 |
| 输出 | Markdown。 |
| 思考 | 所选兼容预设支持推理时，默认 **medium**；否则不发送思考档位。在支持的模型上用 `--thinking off` 请求关闭推理。 |
| 空闲压缩 | **关闭。** 用 `auto_compact_idle = true` 开启：连续空闲 5 分钟且上下文至少有 20,000 tokens 时压缩。活动会重置计时；正在运行或输入框有文字时延后。上下文快满时的压缩始终开启。 |
| 运行时限 | 默认不限；用 `--time-limit` 或 `time_limit_seconds` 设置。 |
| 命令时长 | Agent 在前台运行的命令超过 **15 分钟**会被中断（Agent 可以给更长的 `timeout`，或用 `background: true` 在后台跑长任务）。 |

### 让它运行命令安全吗？

默认**没有沙箱**：Agent 以你的用户权限运行，可以读写你能访问的任何位置的文件，运行任何命令。挡在它和你的机器之间的是自动审核（先硬规则，再审核模型）：审核检查写入、命令展开、凭据访问和灾难性的命令模式，拒绝它判断有害的操作，并把每一次决定记录在会话文件里。审核是一种判断，不是一堵墙：对不可信的任务，请把 sakuracode 放在你自己提供的容器或虚拟机里运行。对话（包括 Agent 读到的文件内容）会发送给你选择的模型服务商（审核是向同一个服务商的第二个请求，除非你另外配置）；使用 `--redact` 时，密钥在请求发出前被换成占位符，而你磁盘上的会话文件保留真实内容。

`--sandbox`（默认关闭；macOS 用 Seatbelt，Linux 用 bubblewrap）限制的是**终端命令**和文件工具：只能写工作目录和一个私有临时目录，不能读 `~/.ssh`、`~/.aws`、`~/.sakura` 等，环境里的密钥和代理套接字被去掉；加 `--no-sandbox-network` 时没有网络（在里面启动的服务也无法监听端口）。工作目录里的 `.git` 和 `.agents` 是**只读**的：git 会在沙箱外以你的权限运行钩子和配置里的命令，之后的会话会读取技能，所以沙箱里不能 `git commit`（macOS 上也不能 `git init`；Linux 上会话开始时还不存在的 `.git` 或 `.agents` 不受保护）。它不覆盖的：浏览器（`--sandbox` 下不开启；同时加 `--browser` 会报错，因为浏览器和交给它的代码都在沙箱外运行）、MCP 服务器（`--sandbox` 下拒绝）、审核和发往模型服务商的请求，以及你之后自己运行的文件（`package.json` 脚本、`.envrc`、`Makefile`）。它限制的是命令此刻能做什么，不是容器。

## 安装和运行

需要 Node 22.18 或更新版本（版本更低时 npm 会给出警告）。

本地源码从仓库根目录启动。这组命令构建并运行当前源码，不替换全局安装：

```bash
npm --prefix code run build
node code/dist/code/bin/sakuracode.mjs --version
node code/dist/code/bin/sakuracode.mjs --permissions manual
```

开屏第一行使用原版的 `✿ sakuracode` 字符标记。

```bash
npm install -g sakuracode
```

### 第一次启动：告诉它用哪个模型

下面三种方式任选一种就够：

1. **已有的密钥。** 设置了 `DEEPSEEK_API_KEY`、`OPENAI_API_KEY` 或 `ANTHROPIC_API_KEY` 就能直接启动，使用第一个已设置的。
2. **三个环境变量**，用于任何其他支持 Chat Completions（流式和工具调用）的接口：

   ```bash
   export SAKURA_BASE_URL=https://api.example.com/v1   # 地址
   export SAKURA_MODEL=your-model-name                 # 那里的模型名
   export SAKURA_API_KEY=...                           # 密钥
   ```

3. **一个文件 `~/.sakura/model.json`**，省得每次设置地址和模型：

   ```json
   { "base_url": "https://api.example.com/v1", "model": "your-model-name", "context_window": 128000 }
   ```

   密钥不写在文件里：从 `SAKURA_API_KEY` 读取，或者用 `"key_env"` 指定变量名。可选字段：`context_window`（默认 128,000）、`compat`（`deepseek`、`deepseek-flash`、`commandcode-deepseek`、`moonshot`、`openai`、`qwen`）、`images`、`headers`、`session_header`。

写了模型名的方案（profile）使用配置文件里的服务商，不使用 `model.json`。同时存在时的优先级：命令行选项，然后是第 2 种的环境变量，然后是 `model.json`，然后是配置文件，最后是第 1 种的密钥。要在多个接口之间切换，在 `~/.sakura/config.toml` 里写 `[providers.名字]`（字段相同），用 `--provider 名字` 选择。

`context_window` 很重要：状态栏和自动压缩都以它为准。`sakuracode providers` 显示已知的服务商以及它们的密钥是否已设置（不会显示密钥本身）。第一次启动时会创建 `~/.sakura/sessions/`。

缺什么，它会告诉你怎么做：

| 情况 | 你会看到 | 退出码 |
|---|---|---|
| 任何服务商都没有设置密钥 | `no API key found; set one of: ...` | 2 |
| 你选的服务商没有设置密钥 | `provider "myprovider" needs the environment variable MY_API_KEY` | 1 |
| 在管道或脚本里运行交互命令 | `the interactive session needs a terminal; use sakuracode exec for pipes and scripts` | 2 |

### 命令

```bash
sakuracode                          # 交互式会话
sakuracode "修好失败的测试"          # 交互式，提示立刻发出
sakuracode --provider anthropic     # 选择服务商
sakuracode -i error.png "这个报错是什么意思？"   # 附上图片
sakuracode resume --last            # 续接最近的会话（不加 --last 会出现选择列表）
sakuracode fork --last              # 把最近的会话复制成新会话
sakuracode review --base main       # 对照 main 审查改动，并打印审查结果
sakuracode exec "总结这个仓库"                   # 运行一次，Markdown 输出到 stdout
sakuracode exec --json "列出 TODO" | jq .        # 事件以 JSON 行输出
echo "解释这个报错" | sakuracode exec -          # 从 stdin 读取提示
sakuracode sessions                 # 列出会话
sakuracode providers                # 服务商以及它们的密钥是否已设置（不显示密钥）
sakuracode acp                      # 在标准输入输出上提供 Agent Client Protocol（见下文）
```

### 选项

| 选项 | 含义 |
|---|---|
| `--provider NAME` | `deepseek`、`openai`、`anthropic`，或配置文件里的服务商 |
| `-p, --profile NAME` | 配置文件里的设置方案 |
| `-m, --model NAME` | 服务商的模型 |
| `--permissions NAME` | `auto`（默认）、`read-only`、`strict`、`manual`、`full-access` |
| `-i, --image FILE[,FILE]` | 给第一条提示附上图片（png、jpg、gif、webp、bmp）；提示里的 `@pic.png` 或拖入的文件路径效果相同 |
| `--redact` / `--no-redact` | 开启 / 关闭脱敏（默认关闭） |
| `--thinking LEVEL` | `off`、`low`、`medium`、`high`。DeepSeek 还支持请求 `xhigh` 和 `max`。模型没有的档位改用比它高的最近一档，没有更高的就用最高档。 |
| `--max-tokens N` | 每个模型请求的输出上限 |
| `-C, --cwd DIR` | 起始目录（配合 `--ssh`/`--docker` 时是对方机器上的绝对路径） |
| `--ssh HOST` | 工具在另一台机器上通过 ssh 运行（`~/.ssh/config` 里的名字或 `user@host`）；Agent 和会话留在本机 |
| `--docker CONTAINER` | 工具在一个运行中的容器里执行（`docker exec`） |
| `--time-limit SECONDS` | 一次运行最多多久：Agent 每次请求都看到剩余时间，快到时被要求收尾（配置文件里也可写 `time_limit_seconds`） |
| `--resume REF` | 续接会话（id、id 前缀、`last`） |
| `--json` | `exec`：事件以 JSON 行输出（第一行是 `session`，最后一行是 `result`） |
| `--raw` | `exec`：即使在终端里也原样输出 Markdown |
| `-q, --quiet` | `exec`：stderr 不输出进度行（警告和错误仍会显示） |
| `--output-last-message FILE` | `exec`：同时把最后的回复写入 FILE |
| `--no-color` | 不用颜色 |

`exec` 的退出码：0 完成，1 出错，2 用法错误或被审核熔断器暂停，3 到了时间上限（`--time-limit`），130 已取消。在 `exec` 里，进度输出到 stderr（每个工具调用一行），最后的回复输出到 stdout；在终端里是渲染后的效果，在管道里是原始的 Markdown。

## 在会话里

| 按键 | 空闲时 | Agent 工作时 |
|---|---|---|
| Enter | 发送 | **引导**：在 Agent 的下一个模型请求之前送达 |
| Command-Enter（需设置一次，见下）、Tab | Command-Enter 发送；Tab 补全斜杠命令 | **排队**：Agent 要停下时处理 |
| Shift-Tab | 循环切换 auto、strict、read-only、full-access。用 `/permissions` 选择 manual。 | 运行结束后生效 |
| Esc | 关闭弹出列表 | **取消**这次运行 |
| Ctrl-C | 清空提示；在空提示上按两次退出 | 取消这次运行 |
| Ctrl-D | 退出（提示为空时） | |
| Shift-Enter、Alt-Enter、Ctrl-J，或 `\` 再按 Enter | 提示里换行 | |
| 上 / 下 | 历史，或在行之间移动 | |
| Ctrl-A/E/K/U/W/Y、Alt-方向键 | readline 风格的编辑 | |

运行中输入的消息显示在提示上方，标为"引导"或"排队"，直到 Agent 接收。

终端默认自己占用 Command-Enter（Ghostty 和 iTerm2 用它切换全屏），所以要在终端里设置一次，让它发送 `ESC [13;9u`。iTerm2：Settings > Keys > Key Bindings，按键 Command-Enter，动作 "Send Escape Sequence"，内容 `[13;9u`。不能这样设置的终端（例如 macOS 自带的 Terminal）请用 Tab。

```
# Ghostty (~/.config/ghostty/config)
keybind = super+enter=csi:13;9u
```

```json
// VS Code (keybindings.json)
{ "key": "cmd+enter", "command": "workbench.action.terminal.sendSequence", "args": { "text": "\u001b[13;9u" }, "when": "terminalFocus" }
```

前台 Shell 命令运行时会显示有上限的输出预览；最终工具结果提供退出状态和最终输出。ACP 也支持同样的预览。自定义执行环境仍可能只提供最终输出。

模型 ID 可以包含斜杠。配置好 `commandcode` 后，`/model commandcode deepseek/deepseek-v4.1-flash` 和 `/model commandcode/deepseek/deepseek-v4.1-flash` 都会保留完整 ID。

### 斜杠命令

| 命令 | |
|---|---|
| `/help` | 列出命令 |
| `/status` | 会话、目录、模型、权限、剩余上下文、输入（缓存的和新的）、缓存命中率、输出 |
| `/model [provider[/model]]` | 切换服务商和模型；不带参数时从列表里选（Agent 会关闭并在同一个会话文件上重新创建） |
| `/thinking [level]` | 显示当前档位并打开方向键选择列表；指定档位时，在同一对话中切换 |
| `/permissions [auto\|read-only\|strict\|manual\|full-access]` | 修改被审核的范围；不带参数时从列表里选 |
| `/redaction [on\|off]` | 向模型隐藏密钥；不带参数时从列表里选。关闭后：已隐藏的继续隐藏，新密钥原样发送。开启后：全部隐藏，包括之前原样发出的。隐藏记录只保留到退出程序：关闭脱敏后续接旧对话，其中的旧密钥会原样发送 |
| `/rename <name>` | 给会话起名 |
| `/compact` | 总结对话以腾出上下文 |
| `/new`、`/clear` | 开始新会话（`/clear` 同时清屏） |
| `/resume [id\|last]` | 续接之前的会话（不带参数时出现选择列表） |
| `/fork` | 把这个会话复制成新会话，并在新会话里继续 |
| `/undo` | 回到你上一条消息之前，并把它放回提示里（在空提示上按两次 Esc 效果相同） |
| `/init` | 让 Agent 写一份 `AGENTS.md` |
| `/review [focus]` | 让 Agent 审查未提交的改动 |
| `/diff` | 显示 `git diff` |
| `/goal [objective\|clear]` | 显示目标；带文字时设定目标并开始工作；`clear` 结束目标 |
| `/loop [间隔 提示]` | 会话开着时反复运行一条提示（`/loop 10m 看看构建`）；不带参数时列出任务；`/loop stop\|pause\|resume [id]` |
| `/in <时长> <提示>` | 过一会儿运行一次提示（`/in 20m 看看部署`） |
| `/mcp` | 选一个 MCP 服务，查看它的工具或失败原因，或全部重新启动 |
| `/exit`、`/quit` | 退出 |

`!命令` 由你自己运行一条 shell 命令并显示输出（Agent 看不到）。提示里的 `@路径` 向 Agent 指明一个已有的文件或目录。

### 权限预设

| 预设 | |
|---|---|
| `auto`（默认） | 审核开启 |
| `read-only` | 审核开启，并且 Agent 只有 `read` 工具 |
| `strict` | 开启自动审核。连续三次拒绝后暂停 |
| `manual` | 等你逐次批准或拒绝；无法挽回的命令不询问，直接拒绝 |
| `full-access` | 审核关闭，只拒绝无法挽回的命令 |

所有预设都会立刻拒绝无法挽回的命令：删除根目录、家目录、当前目录或上级目录，格式化或覆盖磁盘，修改整个文件系统的权限，fork 炸弹，关机。规则只看命令的文字，防的是手滑，防不住藏在脚本里的命令；需要真正的隔离请用容器或 `--sandbox`。确实要运行时，自己输入 `!命令`。

它们都不限制工作目录：审核插件以 `directoryRules: false` 运行，所以启动目录之外的路径本身不是拒绝的理由。写入、命令展开、凭据和灾难性的模式仍然由硬规则和审核模型检查。

### 定时提示

`/loop 10m <提示>` 和 `/in 20m <提示>` 会在之后自己开始一轮，就像你输入了这条提示；Agent 也可以请求被叫醒（工具 `schedule_wakeup`：1 到 60 分钟，同时只保留一个）。时间写法：`30s`、`5m`、`every 2h`、`in 1d`。任务只在会话空闲且你没在输入时触发，只触发一次（不会为补课连发），沿用会话当前的权限模式。状态栏的 `2 scheduled` 是有效任务数，`/status` 显示下一个。任务保存在会话里：`/resume` 会带回它们，程序关闭期间错过的时间只触发一次。它们只在会话开着时有效，没有后台服务。任务在连续 3 轮失败、遇到配额或限流、运行 200 次或 30 天后结束，一个会话最多 10 个。设置在 `[schedule]` 表里（见“配置”）。

会话没开着也要定时跑，用系统调度器加 `exec`，例如这行 crontab（每天 9 点，回复写入文件）：

```cron
0 9 * * * cd ~/project && sakuracode exec -q --output-last-message ~/daily.md "检查新增失败的测试并总结"
```

## 在 T3 Code 和其他 ACP 客户端里使用

`sakuracode acp` 在标准输入和标准输出上说 [Agent Client Protocol](https://agentclientprotocol.com)（ACP，版本 1），所以 ACP 客户端可以把它当作自己的编程 Agent 来运行。标准输出只有协议消息；日志写到标准错误（`SAKURACODE_ACP_LOG=off|error|warn|info|debug`，默认 `warn`）。

**T3 Code：** Settings → Providers → Add provider → Show more → **Local ACP command**，填写：

到处都要用**绝对路径**：T3 Code 从它自己的工作目录启动命令，相对路径会失败，而且桌面应用的 `PATH` 往往比 shell 里的短。在终端用 `which node` 和 `which sakuracode`（或 `npm root -g`）找到路径。

| 字段 | 内容 |
|---|---|
| Name | `Sakura Code`（随意） |
| Executable | `node` 的绝对路径，例如 `/opt/homebrew/bin/node` |
| Arguments | 每个参数一行：`--disable-warning=ExperimentalWarning`，然后是 `sakuracode.mjs` 的绝对路径（全局安装：`<npm root -g>/sakuracode/dist/code/bin/sakuracode.mjs`；源码目录：`<仓库>/code/bin/sakuracode.mjs`），最后是 `acp` |
| Environment | 你所用服务商的密钥，例如 `DEEPSEEK_API_KEY`、`OPENAI_API_KEY` 或 `ANTHROPIC_API_KEY`（桌面应用看不到 shell 里的环境变量） |

如果应用里的 `PATH` 完整，Executable 也可以是 `sakuracode` 命令的绝对路径（`which sakuracode`），Arguments 只写一行 `acp`。

**Paseo：** 安装 [paseo-sakura](https://github.com/Vist233/paseo-sakura) 插件（`paseo plugin install git:Vist233/paseo-sakura`，然后在 `~/.paseo/config.json` 设 `"pluginsEnabled": true`，再 `paseo daemon restart`）。它会添加带 Sakura 图标的 **Sakura Code**。每台运行 Paseo daemon 的电脑都要装；只连接过来的手机和电脑不用装。key 写在 `agents.providers.sakura.env`；如果 daemon 的 `PATH` 里没有 `sakuracode`，在 `agents.providers.sakura.command` 写绝对路径；不要写 `extends`，它会替换掉插件和图标。详见插件的 README。

然后用这个 provider 开一个对话。想手动验证：运行 `sakuracode acp`，粘贴 `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}` 再按回车，会返回一行 JSON。

模型选择器列出配置和内置的服务商，允许在同一段对话中切换。有推理强度的模型提供思考等级选择器。审核模式可选 `auto`、`read-only`、`strict`、`manual` 和 `full-access`。除 `full-access` 外的所有审核模式都会随会话持久化，`full-access` 会话再次打开时会回落为 `auto`。

终端启动时加 `--permissions manual`，也可以在会话中输入 `/permissions manual`。终端会显示工具参数。用上/下方向键或 Tab 选择允许一次或拒绝，再按 Enter 确认。Esc 或 Ctrl-C 取消本轮。输入字母和粘贴文字不能批准调用。ACP 还支持原生会话列表和续接。

在 T3 模型菜单中将 **Review mode** 设为 **Manual**，Sakura 就会发送审批请求。将输入框下方的 **Permissions** 设为 **Supervised**，T3 就会显示请求。

ACP 客户端可以用 `session/list` 查找已保存的会话，用 `session/load` 回放历史，或用 `session/resume` 直接续接。DeepSeek 提供 Off、Low、Medium、High、Extra high 和 Max，续接时会恢复所选档位。

现在可用：对话（回复和推理流式显示）、取消正在运行的一轮、同时开多个对话（每个对话一次只处理一条消息）。新对话使用配置的审核模式（默认 `auto`，每次调用都审核）；在 `acp` 后加 `--permissions` 或 `--yolo` 可以覆盖，客户端也可随时切换到包括 `full-access` 在内的任意模式（`full-access` 会话再次打开时会回到 `auto`）。工具调用显示为卡片（读文件、带 diff 的修改、带输出的命令），上下文计量会随每次回复更新，开启 `auto_compact_idle` 后，空闲的对话会在缓存失效后自动在后台压缩（和终端用同一组 `auto_compact_*`、`cache_ttl_minutes` 设置），对话里可以用 `/compact`、`/status` 和 `/goal`（`/goal <目标>` 设定目标并持续工作，直到检查认为已达成；`/goal` 显示目标，`/goal clear` 结束目标）。还可以附加图片和文件、重新打开以前的对话（会回放内容），客户端列出的 MCP 服务器（stdio）会随对话一起启动。详见 `docs/acp-design.md`。

已发布的 0.5.5 有三项已确认的 ACP 问题：运行时限未应用、续接保存档位覆盖明确的启动档位，以及重建后空闲压缩使用旧测量结果。0.5.6 修复上述问题和包装工具标题。T3 的图标和时间线折叠由 T3 决定，安装 Sakura 不会修改它们。

## 配置

ACP 会发送服务商重试提示和工具图片预览。重新打开会话时使用保存的图片。一份结果最多 4 张预览，每张不超过 2 MB、合计不超过 3 MB；无法读取或超限时明确提示省略。客户端决定如何展示这些协议内容。

`~/.sakura/config.toml`（设置 `SAKURA_HOME` 可以改用别的目录；会话保存在它旁边的 `sessions/` 里）。优先级：默认值 < 文件 < 方案 < 环境变量（`SAKURA_PROVIDER`、`SAKURA_MODEL`）< 命令行选项。

配置在启动时读取；改文件后需重启。`/status` 显示实际模型、思考、审核、脱敏、压缩、运行时限和输出上限。`/thinking`、`/model`、`/permissions`、`/redaction` 在当前对话中生效，不修改配置文件。支持思考的预设默认 medium。续接时，启动配置中明确指定的档位（文件、方案或选项）覆盖会话保存值；未指定时，同一服务商和模型恢复保存值。切换模型后，如果原档位不受支持，则使用新模型支持的默认档位。模型没有的档位改用比它高的最近一档，没有更高的就用模型的最高档（只到 High 的模型上，Max 即 High）；状态栏显示实际使用的档位。`compat = "qwen"`（通过百炼 OpenAI 兼容模式使用 Qwen）时，Off 发送 `enable_thinking: false`，Low 和 Medium 分别发送 4,096 和 16,384 token 的思考预算，High 不限预算。

```toml
provider = "deepseek"
permissions = "auto"
redaction = false
thinking = "medium"
max_tokens = 32000
# 空闲自动压缩：在 cache_ttl_minutes 分钟没有活动之后，至少 auto_compact_min_tokens
# （不会低于 1000）大小的上下文会被压缩；方案里也可以设置这些
cache_ttl_minutes = 5
auto_compact_min_tokens = 20000
auto_compact_idle = false    # 默认关闭；设为 true 开启空闲压缩
# time_limit_seconds = 1800   # 一次运行最多多久；Agent 每次请求都看到剩余时间，用到 80% 时被要求收尾

[schedule]                         # 定时提示（/loop、/in 和 Agent 的 schedule_wakeup 工具）
enabled = true
min_interval_minutes = 1
max_jobs = 10                      # 每个会话
max_runs = 200                     # 每个任务；也是一个会话里 Agent 自己叫醒的次数
expire_days = 30
wakeup_tool = true                 # Agent 可以叫醒自己
jitter_percent = 0                 # 循环任务最多可晚触发其周期的这个比例

[profiles.cheap]
provider = "deepseek"
thinking = "low"

[providers.lab]                    # 任何 Chat Completions 接口
base_url = "https://example.com/v1"
model = "some-model"
key_env = "LAB_API_KEY"
context_window = 128000
compat = "deepseek"                # 框架的兼容预设：deepseek、deepseek-flash、commandcode-deepseek、moonshot、openai、qwen
headers = { "x-team" = "a" }
session_header = "x-session-id"    # 如果接口需要，把会话 id 放进这个请求头

[mcp.servers.files]
command = "npx"
args = ["-y", "some-mcp-server"]
```

### 服务商

| 名称 | 接口 | 模型 | 密钥 |
|---|---|---|---|
| `deepseek` | `https://api.deepseek.com` | `deepseek-flash` | `DEEPSEEK_API_KEY` |
| `openai` | `https://api.openai.com/v1` | `gpt-5` | `OPENAI_API_KEY` |
| `anthropic` | `https://api.anthropic.com/v1/` | `claude-sonnet-5-5` | `ANTHROPIC_API_KEY` |

DeepSeek 用框架的 `compatPresets["deepseek-flash"]`（提供 Extra high 和 Max；Extra high 按 High 发送）。任何其他 Chat Completions 接口，加一条带预设的模型记录即可。不用 `-p` 时，使用第一个设置了密钥的服务商。密钥从环境变量读取，从不打印或保存。

### 子 Agent

Agent 可以把工作交给子 Agent（`delegate`、`agent_view`、`agent_stop`），默认开启，数量不限。后台子 Agent 全部结束后这一轮才算结束，报告会在同一轮里交给 Agent（`exec` 和编辑器里也一样）；等待期间你可以继续发消息。按 Esc、取消或到达时间限制会一并停止子 Agent。它们的花费计入本会话；同时开很多会很贵。`read-only` 模式没有子 Agent。

## 常见问题

**它支持哪些模型？** 任何支持 Chat Completions（流式和工具调用）的接口，都可以用三个环境变量或 `~/.sakura/model.json` 设置（见上文）。OpenAI、Anthropic 和 DeepSeek 是内置的。

**会话存在哪里，怎么续接？** 在 `~/.sakura/sessions/`（设置 `SAKURA_HOME` 可以改用别的目录），每个会话一个只追加的文件。`sakuracode resume --last` 续接最近的一个；`sakuracode sessions` 列出它们；`/fork` 复制一个。

**对话太长了会怎样？** 上下文快满时（以及开启 `auto_compact_idle` 时空闲几分钟之后）会自动总结，也可以输入 `/compact`；最近的部分原样保留。`/status` 显示上下文有多满，以及输入里有多少来自服务商的缓存。

**能用在脚本和 CI 里吗？** 能：`sakuracode exec "任务"` 不带界面运行一条提示，回复写到 stdout，进度写到 stderr，退出码是 0（完成）、1（出错）、2（用法错误或被审核暂停）、3（到了时间上限）或 130（已取消）。`--json` 把事件输出成 JSON 行。

**能让它自己朝一个目标一直做下去吗？** 能：`/goal "让测试通过"` 设定目标并开始工作；Agent 要停下之前会对照目标检查。

**它和 Codex CLI 有什么不同？** Codex CLI 是 OpenAI 的产品，有沙箱模式和批准策略。sakuracode 是开源 Sakura 框架的参考终端：它提供自动审核和人工确认，支持任何 Chat Completions 接口，并且只基于公开的 SDK 构建，所以它做的一切，你都可以用 `sakura-agent` 在自己的 Agent 里做到。

## 开发

在仓库根目录运行这些命令：

```bash
npm ci
npm --prefix code start
npm --prefix code test        # 包括伪终端测试（需要 python3）
npm --prefix code run typecheck
npm pack ./code               # 生成发布用的 tarball（npm publish ./code 发布它）
```

测试套件不使用网络。要用真实的服务商测试，运行 `node --disable-warning=ExperimentalWarning code/test/live/interactive.ts PROVIDER WORKDIR [HOME]`。

文档（英文）：[docs/design.md](docs/design.md)（模块和接口）、[docs/test-report.md](docs/test-report.md)（运行了什么，包括失败的）、[docs/framework-gaps.md](docs/framework-gaps.md)（框架缺什么，以及提出的改动）。

## 还没做

剪贴板图片粘贴、后台命令结束时唤醒 Agent、自定义子 Agent 种类、`--full-auto` 风格的选项（请用 `--permissions full-access`）、主题，以及 TOML 的表数组配置。其中一些要等框架支持，原因见 `docs/framework-gaps.md`。
