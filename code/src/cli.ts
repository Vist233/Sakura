// The command line: parses arguments, loads the config, and starts the interactive session or a non-interactive run.
import { existsSync, readFileSync } from "node:fs";
import { imageMediaType } from "./images.ts";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isThinkingLevel, THINKING_LEVELS } from "./framework.ts";
import { configDirectory, ConfigError, readConfigFile, readModelFile, resolveSettings } from "./config.ts";
import type { Settings, SettingsLayer } from "./config.ts";
import { serveProcess } from "./acp/serve.ts";
import { runExec } from "./exec-mode.ts";
import { createFauxClient } from "./framework-testing.ts";
import type { FauxTurn } from "./framework-testing.ts";
import { parseInvocation } from "./invocation.ts";
import { isPermissionName, PERMISSION_NAMES } from "./permissions.ts";
import { listProviders, ProviderSetupError } from "./providers.ts";
import { createSessionStore, sessionLabel } from "./session-store.ts";
import type { ControllerDeps } from "./session-controller.ts";
import { targetFromFlags } from "./target.ts";
import { runTui } from "./tui/app.ts";

const manifest: { version: string } = createRequire(import.meta.url)("#manifest");
export const VERSION = manifest.version;

export interface CliIO {
  stdin: NodeJS.ReadStream & { fd: 0 };
  stdout: NodeJS.WriteStream & { fd: 1 };
  stderr: NodeJS.WriteStream & { fd: 2 };
  env: Record<string, string | undefined>;
  cwd: string;
}

const HELP = `sakuracode ${VERSION}: a terminal coding agent on the Sakura framework.

Usage:
  sakuracode [options] [prompt]          interactive session (the prompt is sent at once)
  sakuracode exec [options] <prompt|->   run one prompt without a screen ("-" reads stdin)
  sakuracode exec resume [id|--last] [prompt]   continue a session without a screen
  sakuracode resume [id|--last] [prompt] continue a session (a picker without id)
  sakuracode fork <id|--last>            copy a session into a new one and continue there
  sakuracode review [--base BRANCH | --commit SHA] [focus]   review changes, then print the review
  sakuracode sessions                    list sessions
  sakuracode acp                         serve the Agent Client Protocol on stdin/stdout (for T3 Code and other ACP clients)
  sakuracode providers                   list providers and whether their key is set

Options:
  -m, --model NAME          model of the provider
      --provider NAME       deepseek, openai, anthropic, or one from the config file
  -p, --profile NAME        settings profile from the config file
      --permissions NAME    ${PERMISSION_NAMES.join(" | ")} (default auto: every call is reviewed)
      --yolo                same as --permissions full-access (nothing is reviewed; only irreversible commands are refused)
  -i, --image FILE[,FILE]   attach image files to the first prompt (png, jpg, gif, webp, bmp)
      --redact              hide secrets from the model (off by default)
      --no-redact           force redaction off
      --thinking LEVEL      ${THINKING_LEVELS.join(" | ")} (model-dependent)
      --max-tokens N        output limit per model request
      --time-limit SECONDS  time one run may take: the agent sees what is left and is asked to finish near the end; exec exits 3 when it is reached
      --browser             the agent has a browser with a window behind your work (on by default when the package sakura-agent-tools is installed); --no-browser turns it off
      --memory              load and consolidate memory (on by default); --no-memory turns it off
      --skills              discover accessible skills (on by default); --no-skills turns it off
      --sandbox             confine local tools and shell commands to cwd via the host OS sandbox (macOS Seatbelt / Linux bwrap; off by default; .git and .agents read-only; no browser); --no-sandbox turns it off
      --sandbox-network     allow outbound network access inside --sandbox (on by default); --no-sandbox-network blocks outbound network
  -C, --cwd DIR             directory to start in (tools are not restricted to it); with --ssh/--docker, the directory on the other machine
      --ssh HOST            run the tools on another machine over ssh (a name from ~/.ssh/config, or user@host); needs --cwd
      --docker CONTAINER    run the tools in a running container; needs --cwd
      --resume REF          continue the session REF (id, prefix, "last")
      --last                with resume/fork: the most recent session
      --json                exec: write events as JSON lines
      --raw                 exec: write the Markdown reply as it is even on a terminal
  -q, --quiet               exec: no progress on stderr
  -o, --output-last-message FILE   exec: also write the final reply to FILE
      --no-color            no colours
  -h, --help, -v, --version

Config: ${"~/.sakura/config.toml"} (SAKURA_HOME changes the directory). Keys: DEEPSEEK_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY.
No file is needed: set one of these keys, or SAKURA_BASE_URL, SAKURA_MODEL and SAKURA_API_KEY for any other Chat Completions endpoint;
or write ~/.sakura/model.json: { "base_url": "...", "model": "..." } (the key stays in SAKURA_API_KEY, or in the variable named with "key_env").`;

interface Parsed {
  values: ReturnType<typeof parseCliArgs>["values"];
  positionals: string[];
}

function parseCliArgs(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      provider: { type: "string" },
      model: { type: "string", short: "m" },
      profile: { type: "string", short: "p" },
      yolo: { type: "boolean" },
      image: { type: "string", short: "i", multiple: true },
      base: { type: "string" },
      commit: { type: "string" },
      permissions: { type: "string" },
      redact: { type: "boolean" },
      "no-redact": { type: "boolean" },
      thinking: { type: "string" },
      "max-tokens": { type: "string" },
      "time-limit": { type: "string" },
      browser: { type: "boolean" },
      "no-browser": { type: "boolean" },
      memory: { type: "boolean" },
      "no-memory": { type: "boolean" },
      skills: { type: "boolean" },
      "no-skills": { type: "boolean" },
      sandbox: { type: "boolean" },
      "no-sandbox": { type: "boolean" },
      "sandbox-network": { type: "boolean" },
      "no-sandbox-network": { type: "boolean" },
      cwd: { type: "string", short: "C" },
      ssh: { type: "string" },
      docker: { type: "string" },
      resume: { type: "string" },
      last: { type: "boolean" },
      json: { type: "boolean" },
      raw: { type: "boolean" },
      quiet: { type: "boolean", short: "q" },
      "output-last-message": { type: "string", short: "o" },
      "no-color": { type: "boolean" },
    },
  });
}

function flagLayer(values: Parsed["values"]): SettingsLayer {
  const layer: SettingsLayer = {};
  if (values.provider) layer.provider = values.provider;
  if (values.model) layer.model = values.model;
  if (values.permissions) {
    if (!isPermissionName(values.permissions)) throw new ConfigError(`--permissions must be one of ${PERMISSION_NAMES.join(", ")}`);
    layer.permissions = values.permissions;
  }
  if (values.yolo) layer.permissions = "full-access";
  if (values.redact) layer.redaction = true;
  if (values["no-redact"]) layer.redaction = false;
  if (values.thinking) {
    if (!isThinkingLevel(values.thinking)) throw new ConfigError(`--thinking must be one of ${THINKING_LEVELS.join(", ")}`);
    layer.thinking = values.thinking as SettingsLayer["thinking"];
  }
  if (values["max-tokens"]) {
    const number = Number(values["max-tokens"]);
    if (!Number.isSafeInteger(number) || number <= 0) throw new ConfigError("--max-tokens must be a positive integer");
    layer.maxTokens = number;
  }
  if (values["time-limit"]) {
    const seconds = Number(values["time-limit"]);
    if (!Number.isFinite(seconds) || seconds <= 0) throw new ConfigError("--time-limit must be a number of seconds above 0");
    layer.timeLimitSeconds = seconds;
  }
  if (values.browser) layer.browser = true;
  if (values["no-browser"]) layer.browser = false;
  if (values.memory) layer.memory = true;
  if (values["no-memory"]) layer.memory = false;
  if (values.skills) layer.skills = true;
  if (values["no-skills"]) layer.skills = false;
  if (values.sandbox) layer.sandbox = true;
  if (values["no-sandbox"]) layer.sandbox = false;
  if (values["sandbox-network"]) layer.sandboxNetwork = true;
  if (values["no-sandbox-network"]) layer.sandboxNetwork = false;
  return layer;
}

/** The test hook: a JSON file of scripted turns replaces the real model. */
function fauxClients(env: CliIO["env"]): ControllerDeps["clients"] | undefined {
  const file = env.SAKURACODE_FAUX_SCRIPT;
  if (!file) return undefined;
  const turns = JSON.parse(readFileSync(file, "utf8")) as FauxTurn[];
  const reviewerFile = env.SAKURACODE_FAUX_REVIEWER;
  const reviewer = reviewerFile ? createFauxClient(JSON.parse(readFileSync(reviewerFile, "utf8")) as FauxTurn[]) : undefined;
  return { agent: createFauxClient(turns), ...(reviewer ? { reviewer } : {}) };
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  stream.setEncoding("utf8");
  for await (const chunk of stream) text += chunk;
  return text;
}

export async function main(argv: string[], io: CliIO): Promise<number> {
  try {
    return await run(argv, io);
  } catch (error) {
    if (error instanceof ConfigError || error instanceof ProviderSetupError || (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
      const usage = (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS") ? " (see --help)" : "";
      io.stderr.write(`sakuracode: ${(error as Error).message}${usage}\n`);
      return 2;
    }
    io.stderr.write(`sakuracode: ${(error as Error).stack ?? String(error)}\n`);
    return 1;
  }
}

async function run(argv: string[], io: CliIO): Promise<number> {
  const { values, positionals } = parseCliArgs(argv);
  if (values.help) {
    io.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (values.version) {
    io.stdout.write(`sakuracode ${VERSION}\n`);
    return 0;
  }

  const home = homedir();
  const directory = configDirectory(io.env, home);
  const file = readConfigFile(join(directory, "config.toml"));
  const modelFile = readModelFile(join(directory, "model.json"));
  const flags = flagLayer(values);
  const settings = resolveSettings({ file, modelFile, profile: values.profile, env: io.env, flags });
  const store = createSessionStore(join(directory, "sessions"));
  const makeEnvironment = targetFromFlags({ ssh: values.ssh, docker: values.docker, cwd: values.cwd }, io.env);
  // with the tools somewhere else, --cwd is a path over there; here the session starts where the command was run
  const cwd = makeEnvironment ? io.cwd : resolve(io.cwd, values.cwd ?? ".");
  const clients = fauxClients(io.env);
  const images = (values.image ?? []).flatMap((entry) => entry.split(",")).map((entry) => resolve(cwd, entry.trim()));
  for (const image of images) if (imageMediaType(image) === undefined || !existsSync(image)) throw new ConfigError(`--image: ${image} is not an existing png, jpg, gif, webp or bmp file`);
  const controller: Omit<ControllerDeps, "transcript" | "surface"> = {
    settings,
    cwd,
    home,
    env: io.env,
    store,
    ...(images.length > 0 ? { images } : {}),
    ...(clients ? { clients } : {}),
    ...(makeEnvironment ? { makeEnvironment } : {}),
  };
  const color = !values["no-color"] && !io.env.NO_COLOR && Boolean(io.stdout.isTTY);

  const invocation = parseInvocation(positionals, { last: values.last, resume: values.resume, base: values.base, commit: values.commit });
  if (invocation.mode === "providers") return listProvidersCommand(settings, io);
  if (invocation.mode === "sessions") return listSessionsCommand(store, io);
  if (invocation.mode === "acp") {
    // stdout belongs to the protocol.
    return serveProcess(
      { stdin: io.stdin, stdout: io.stdout, stderr: io.stderr, env: io.env },
      { settings, store, version: VERSION, permissions: settings.permissions, home, ...(clients ? { clients } : {}) },
    );
  }

  if (invocation.mode === "exec") {
    if (settings.permissions === "manual") throw new ConfigError("manual approval needs an interactive terminal or ACP client");
    let prompt = invocation.prompt;
    if (prompt === "-" || (prompt === "" && !io.stdin.isTTY)) prompt = (await readAll(io.stdin)).trim();
    if (prompt === "") throw new ConfigError("exec needs a prompt (an argument, or text on stdin)");
    let cancel: () => void = () => undefined;
    const onSigint = () => cancel();
    process.once("SIGINT", onSigint);
    try {
      return await runExec(
        {
          prompt,
          json: Boolean(values.json),
          render: Boolean(io.stdout.isTTY) && !values.raw,
          quiet: Boolean(values.quiet),
          color,
          outputLastMessage: values["output-last-message"],
          resume: invocation.resume,
          ...(flags.permissions !== undefined ? { permissionsOverride: flags.permissions } : {}),
        },
        { controller, stdout: io.stdout, stderr: io.stderr, onCancelable: (fn) => (cancel = fn) },
      );
    } finally {
      process.removeListener("SIGINT", onSigint);
    }
  }

  if (!io.stdin.isTTY || !io.stdout.isTTY) throw new ConfigError("the interactive session needs a terminal; use `sakuracode exec` for pipes and scripts");
  return runTui({
    controller,
    start: invocation.resume !== undefined ? { resume: invocation.resume, ...(flags.permissions !== undefined ? { permissionsOverride: flags.permissions } : {}) } : {},
    stdin: io.stdin,
    stdout: io.stdout,
    color,
    version: VERSION,
    initialPrompt: invocation.slash ?? (invocation.prompt.trim() === "" ? undefined : invocation.prompt),
  });
}

function listProvidersCommand(settings: Settings, io: CliIO): number {
  for (const entry of listProviders(settings, io.env))
    io.stdout.write(`${entry.name.padEnd(12)} ${entry.definition.model.padEnd(24)} ${entry.definition.keyEnv} ${entry.keyPresent ? "set" : "NOT SET"}\n`);
  return 0;
}

async function listSessionsCommand(store: ReturnType<typeof createSessionStore>, io: CliIO): Promise<number> {
  const sessions = (await store.list()).filter((meta) => meta.title !== undefined);
  if (sessions.length === 0) io.stdout.write("No sessions yet.\n");
  for (const meta of sessions) io.stdout.write(`${meta.id}  ${new Date(meta.updatedAt).toISOString().slice(0, 16).replace("T", " ")}  ${meta.model}  ${sessionLabel(meta)}\n`);
  return 0;
}
