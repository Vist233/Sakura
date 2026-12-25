import { posix } from "node:path";
import type { ToolCall } from "@sakura/kernel";
import type { Authorizer, ReviewContext, Verdict } from "./chain.ts";
import { parseShell } from "./shell.ts";

const READ_ONLY = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "pwd",
  "echo",
  "printf",
  "true",
  "false",
  "which",
  "whoami",
  "date",
  "uname",
  "stat",
  "file",
  "du",
  "df",
  "tree",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "diff",
  "cmp",
  "sort",
  "uniq",
  "cut",
  "tr",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "id",
  "hostname",
  "sleep",
  "test",
  "[",
  "cd",
  "jq",
  "nl",
  "tac",
  "rev",
  "column",
  "md5sum",
  "sha256sum",
  "shasum",
  "ps",
  "uptime",
  "find",
]);

const READ_ONLY_GIT = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "blame", "describe", "shortlog", "ls-tree", "cat-file", "grep", "rev-list"]);

const SENSITIVE =
  /(?:^|[\s/"'=:,{*?\];|&<>()]|\s-[a-zA-Z])(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker\/config\.json|\.netrc|\.npmrc|\.pypirc|id_rsa|id_ed25519|id_ecdsa|\.envrc|\.env(?:\.[^\s/"';|&<>()]*)?|credentials(?:\.json)?|shadow)(?=$|[\s/"':,}*?[;|&<>()])|\/etc\/(?:shadow|sudoers)/i;
/** Names a wildcard could stand for (`.en*`, `.{env,npmrc}`, `id_*`). */
const HIDDEN = [".env", ".env.local", ".envrc", ".ssh", ".aws", ".gnupg", ".kube", ".netrc", ".npmrc", ".pypirc", "id_rsa", "id_ed25519", "id_ecdsa", "credentials", "credentials.json"];

function commandIsReadOnly(words: string[]): boolean {
  const name = (words[0] ?? "").replace(/^.*\//, "");
  const args = words.slice(1);
  if (name === "git") {
    const VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);
    let index = 0;
    while (index < args.length && (args[index] as string).startsWith("-")) index += VALUE_FLAGS.has(args[index] as string) ? 2 : 1;
    const sub = args[index];
    return sub !== undefined && READ_ONLY_GIT.has(sub);
  }
  if (!READ_ONLY.has(name)) return false;
  if (name === "find" && args.some((word) => ["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprintf", "-fls"].includes(word))) return false;
  if (name === "sort" && args.some((word) => word === "-o" || word.startsWith("--output"))) return false;
  if (name === "jq" && args.some((word) => word === "-i" || word.startsWith("--in-place"))) return false;
  return true;
}

/** Where a program name counts as being run: at the start, after ; & | or (, optionally behind sudo and the like, optionally with a path. */
const RUNS = String.raw`(?:^|[;&|(])\s*(?:(?:sudo|nohup|exec|time|command)\s+)*(?:\S*\/)?`;

/** `rm` as a program, not `git rm` (which only touches what git can give back), and the operands before the one that matters. */
const RM = String.raw`(?:^|[\s;&|(])(?<!\bgit\b[^;&|\n]*)rm`;
const OPERANDS = String.raw`\s+(?:[^\s;&|]+\s+)*["']?`;
const ROOT_OR_HOME = String.raw`(?:\/|~|\$HOME|\$\{HOME\}|\/(?:Users|home)(?:\/[^\s\/;&|)"']+)?|\/root)["']?\/?\*?["']?`;
const WORD_ENDS = String.raw`(?=[\s;&|)]|$)`;
const RECURSIVE = String.raw`(?=[^;&|\n]*\s-(?:[a-zA-Z]*[rR]|-recursive))`;

/** What cannot be taken back, or stops the machine. Refused in every mode. Only the text is read: it stops a slip, not a script that hides the command. */
const IRREVERSIBLE: Array<[RegExp, string]> = [
  [new RegExp(`${RM}${OPERANDS}${ROOT_OR_HOME}${WORD_ENDS}`), "deleting the filesystem root or the home directory"],
  [new RegExp(`${RM}${RECURSIVE}${OPERANDS}\\.\\.?\\/?["']?${WORD_ENDS}`), "deleting the working directory or a parent directory"],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, "a fork bomb"],
  [new RegExp(`${RUNS}mkfs(\\.\\w+)?(\\s|$)`), "formatting a filesystem"],
  [/(^|[\s;&|])dd\s[^;|&]*of=\/dev\/(sd|hd|nvme|disk|mmcblk)/, "writing to a disk device"],
  [/>\s*\/dev\/(sd|hd|nvme|disk|mmcblk)/, "writing to a disk device"],
  [/(^|[\s;&|])chmod\s+(-[a-zA-Z]+\s+)*(-R|--recursive)\s+[0-7]{3,4}\s+\/(\s|$)/, "changing permissions of the whole filesystem"],
  [new RegExp(`${RUNS}(shutdown|reboot|halt|poweroff)(\\s|[);&|]|$)`), "shutting the machine down"],
];

/** Refused where a model reviews. Without one it is the owner's call: many programs are installed this way. */
const UNSEEN: Array<[RegExp, string]> = [[/(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(sh|bash|zsh|dash|ksh|python3?|perl|ruby|node)\b/, "running downloaded code without looking at it"]];

/** Whether a file name fits a wildcard, as far as it can be told; one that cannot be told counts as fitting. */
function fits(glob: string, name: string): boolean {
  if (glob.includes("[")) return true;
  const pattern = glob
    .replace(/[.+^$()|\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
    .replace(/\{/g, "(?:")
    .replace(/\}/g, ")")
    .replace(/,/g, "|");
  try {
    return new RegExp(`^(?:${pattern})$`, "i").test(name);
  } catch {
    return true; // braces that do not match
  }
}

/** Whether a part of a path is a wildcard for a name that holds secrets. */
function mayBeHiddenSecret(word: string): boolean {
  return word.split("/").some((part) => /^(?:\.|id_|cred)/i.test(part) && /[*?[{]/.test(part) && HIDDEN.some((name) => fits(part, name)));
}

const runsCommands = (call: ToolCall, tool: ReviewContext["tool"]): boolean => call.name === "bash" || tool(call.name)?.effect === "exec";

function commandOf(call: ToolCall): string {
  const args = (typeof call.args === "object" && call.args !== null ? call.args : {}) as Record<string, unknown>;
  return typeof args.command === "string" ? args.command : "";
}

function refusal(command: string, rules: Array<[RegExp, string]>): Verdict | undefined {
  const rule = rules.find(([pattern]) => pattern.test(command));
  return rule && { kind: "deny", reason: `This command looks like ${rule[1]}. It is never allowed.` };
}

/** Refuses the irreversible commands and passes everything else on: for the modes where no model reviews. */
export const irreversibleRules: Authorizer = {
  name: "hard-rules",
  async review(call, { tool }) {
    return (runsCommands(call, tool) ? refusal(commandOf(call), IRREVERSIBLE) : undefined) ?? { kind: "pass" };
  },
};

/**
 * Whether a word of a command may point outside the working directory, or cannot be told. Such a word sends a read-only call on to the
 * next link (the reviewer) instead of waving it through. Only the text is read: a symbolic link inside the directory is not followed.
 */
const optionValue = (word: string): string => (word.startsWith("-") ? (word.includes("=") ? word.slice(word.indexOf("=") + 1) : "") : word);

/** Whether a word contains a variable or command substitution, so what it stands for cannot be told from the text. */
export function mayExpand(word: string): boolean {
  return /[$`]/.test(optionValue(word));
}

export function mayLeaveDirectory(word: string, cwd: string | undefined): boolean {
  const value = optionValue(word);
  if (value === "") return false;
  if (mayExpand(word) || value.startsWith("~")) return true;
  if (value.startsWith("/")) {
    if (cwd === undefined) return true;
    const root = posix.normalize(cwd).replace(/\/+$/, "");
    const target = posix.normalize(value);
    return !(target === root || target.startsWith(`${root}/`));
  }
  const target = posix.normalize(value);
  return target === ".." || target.startsWith("../");
}

export function mentionsSensitivePath(text: string): boolean {
  return SENSITIVE.test(text);
}

/**
 * Deterministic rules, no model: read-only calls are allowed, catastrophic ones are refused, everything else
 * is passed on. Reading credentials counts as sensitive and is passed on instead of allowed.
 */
export function createHardRules(options: { directoryRules?: boolean } = {}): Authorizer {
  const directoryRules = options.directoryRules !== false;
  return {
    name: "hard-rules",
    async review(call, { tool, cwd }): Promise<Verdict> {
      const outside = (word: string): boolean => (directoryRules ? mayLeaveDirectory(word, cwd) : mayExpand(word));
      const args = (typeof call.args === "object" && call.args !== null ? call.args : {}) as Record<string, unknown>;

      if (runsCommands(call, tool)) {
        const command = commandOf(call);
        const refused = refusal(command, [...IRREVERSIBLE, ...UNSEEN]);
        if (refused) return refused;
        const parsed = parseShell(command);
        if (parsed.complex || parsed.writesFile || parsed.commands.length === 0) return { kind: "pass" };
        if (!parsed.commands.every(commandIsReadOnly)) return { kind: "pass" };
        const words = parsed.commands.flat();
        // the words too: there the quotes and backslashes inside a name are gone
        if (mentionsSensitivePath(command.replace(/\\\n/g, "")) || mentionsSensitivePath(words.join(" ")) || words.some(mayBeHiddenSecret)) return { kind: "pass" };
        if (parsed.commands.some((words) => words.slice(1).some(outside))) return { kind: "pass" };
        return { kind: "allow", reason: "read-only command" };
      }

      if (tool(call.name)?.effect === "read") {
        const path = typeof args.path === "string" ? args.path : "";
        return mentionsSensitivePath(path) || outside(path) ? { kind: "pass" } : { kind: "allow", reason: "read-only tool" };
      }
      return { kind: "pass" };
    },
  };
}

export const hardRules: Authorizer = createHardRules();
