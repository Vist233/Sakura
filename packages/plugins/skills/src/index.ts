import { join } from "node:path";
import type { Environment, Log, Plugin } from "@sakura/kernel";

export interface SkillEntry {
  name: string;
  description: string;
  path: string;
}

export interface SkillsOptions {
  /** Directories containing `<skill-name>/SKILL.md` folders, in priority order (earlier wins on duplicate names). */
  dirs: string[];
  /** Maximum UTF-8 bytes for the rendered skill index message. Default 16 KB. */
  maxBytes?: number;
}

export interface SkillsPlugin extends Plugin {
  /** Re-scans skill directories and appends a replacement pinned index if the catalog changed. */
  reload(context: { log: Log; env: Environment }): Promise<boolean>;
  /** Lists discovered skills from the configured directories without modifying the log. */
  discover(env: Environment): Promise<SkillEntry[]>;
}

const CUSTOM_TYPE = "skills_index";
const SKILL_FILE = "SKILL.md";
const DEFAULT_MAX_BYTES = 16 * 1024;
const REPLACE_PREFIX = "This skills index replaces all earlier skills index messages.\n\n";

function unquote(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseFrontmatter(text: string): { name: string; description: string } | undefined {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return undefined;
  const block = match[1]!;
  let name: string | undefined;
  let description: string | undefined;
  for (const rawLine of block.split(/\r?\n/)) {
    const nameMatch = rawLine.match(/^name:\s*(.+)$/);
    if (nameMatch) name = unquote(nameMatch[1]!);
    const descMatch = rawLine.match(/^description:\s*(.+)$/);
    if (descMatch) description = unquote(descMatch[1]!);
  }
  if (!name || !description) return undefined;
  return { name, description };
}

function renderIndex(entries: SkillEntry[], maxBytes: number): string {
  const header = "Available skills (read a skill's SKILL.md on demand when a task matches its description):\n\n";
  const lines = entries.map((entry) => `- ${entry.name}: ${entry.description} (${entry.path})`);
  const full = `${header}${lines.join("\n")}`;
  const encoded = new TextEncoder().encode(full);
  if (encoded.length <= maxBytes) return full;
  const cut = new TextDecoder().decode(encoded.subarray(0, maxBytes)).trimEnd();
  return `${cut}\n\n[The skills index was cut after ${maxBytes} bytes.]`;
}

/**
 * Discovers SKILL.md files from configured directories and pins only a compact `name + description`
 * index into the conversation once, refreshing after compaction when the catalog changes. Full skill
 * instructions are read on demand with the normal file tools.
 */
export function skillsPlugin(options: SkillsOptions): SkillsPlugin {
  const dirs = options.dirs.map((d) => d.trim()).filter((d) => d.length > 0);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new RangeError("maxBytes must be a positive integer");

  async function discover(env: Environment): Promise<SkillEntry[]> {
    const seen = new Set<string>();
    const found: SkillEntry[] = [];
    for (const dir of dirs) {
      let dirInfo: Awaited<ReturnType<Environment["stat"]>>;
      try {
        dirInfo = await env.stat(dir);
      } catch {
        continue;
      }
      if (!dirInfo?.isDirectory) continue;
      let names: string[];
      try {
        names = (await env.list(dir)).sort();
      } catch {
        continue;
      }
      for (const entryName of names) {
        if (entryName.startsWith(".")) continue;
        const skillPath = join(dir, entryName, SKILL_FILE);
        let raw: string;
        try {
          const fileInfo = await env.stat(skillPath);
          if (!fileInfo?.isFile) continue;
          raw = new TextDecoder().decode(await env.readFile(skillPath));
        } catch {
          continue;
        }
        const meta = parseFrontmatter(raw);
        if (!meta || seen.has(meta.name)) continue;
        seen.add(meta.name);
        found.push({ name: meta.name, description: meta.description, path: skillPath });
      }
    }
    return found;
  }

  async function load(env: Environment): Promise<string | undefined> {
    const entries = await discover(env);
    return entries.length > 0 ? renderIndex(entries, maxBytes) : undefined;
  }

  const pinnedTexts = async (log: Log): Promise<string[]> =>
    (await log.branch()).flatMap((entry) =>
      entry.type === "custom_message" && entry.customType === CUSTOM_TYPE ? [entry.content.map((part) => (part.type === "text" ? part.text : "")).join("")] : [],
    );

  async function reloadSkills({ log, env }: { log: Log; env: Environment }): Promise<boolean> {
    const earlier = await pinnedTexts(log);
    const text = await load(env);
    if (text === undefined || text === earlier.at(-1)?.replace(REPLACE_PREFIX, "")) return false;
    await log.append({
      type: "custom_message",
      customType: CUSTOM_TYPE,
      pinned: true,
      content: [{ type: "text", text: `${REPLACE_PREFIX}${text}` }],
    });
    return true;
  }

  return {
    name: "skills",
    compensates: "models do not know which reusable local skills exist until an index is surfaced",
    setup: () => undefined,
    async prepare({ log, env }) {
      if ((await pinnedTexts(log)).length > 0) return;
      const text = await load(env);
      if (text) await log.append({ type: "custom_message", customType: CUSTOM_TYPE, pinned: true, content: [{ type: "text", text }] });
    },
    async afterCompaction(context) {
      await reloadSkills(context);
    },
    reload: (context) => reloadSkills(context),
    discover,
  };
}
