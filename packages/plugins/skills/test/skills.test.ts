import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalEnvironment } from "@sakura/env";
import { createKernel } from "@sakura/kernel";
import type { Environment, Message } from "@sakura/kernel";
import { createMemoryLog } from "@sakura/session";
import { createFauxClient } from "@sakura/testing";
import { skillsPlugin } from "../src/index.ts";

let root: string;
let projectSkills: string;
let userSkills: string;
let env: Environment;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "skills-plugin-"));
  projectSkills = join(root, "project-skills");
  userSkills = join(root, "user-skills");
  await mkdir(projectSkills, { recursive: true });
  await mkdir(userSkills, { recursive: true });
  env = createLocalEnvironment(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const textOf = (message: Message) => message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

async function writeSkill(baseDir: string, folder: string, content: string) {
  const dir = join(baseDir, folder);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), content);
}

async function run(plugin: ReturnType<typeof skillsPlugin>, log = createMemoryLog(), input = "hi") {
  const llm = createFauxClient([{ text: "ok" }, { text: "ok" }]);
  const kernel = createKernel({ llm, env, system: "s", plugins: [plugin], compaction: false });
  const handle = kernel.run(log, input);
  for await (const _event of handle.events) void _event;
  await handle.result;
  return { llm, log };
}

describe("skillsPlugin", () => {
  it("pins only name, description, and path from SKILL.md frontmatter without dumping body text", async () => {
    await writeSkill(projectSkills, "alpha", '---\nname: alpha\ndescription: "Run alpha checks"\n---\n# Body\nSECRET_BODY_DETAIL\n');
    const { llm, log } = await run(skillsPlugin({ dirs: [projectSkills] }));
    const first = llm.requests[0]!.messages[0]!;
    const text = textOf(first);
    expect(text).toContain("alpha: Run alpha checks");
    expect(text).toContain(join(projectSkills, "alpha", "SKILL.md"));
    expect(text).not.toContain("SECRET_BODY_DETAIL");
    const pinned = (await log.branch()).filter((entry) => entry.type === "custom_message");
    expect(pinned).toHaveLength(1);
    expect(pinned[0]).toMatchObject({ pinned: true, customType: "skills_index" });
  });

  it("gives earlier directories priority when two skills share the same name", async () => {
    await writeSkill(projectSkills, "shared", "---\nname: shared\ndescription: project version\n---\n");
    await writeSkill(userSkills, "shared", "---\nname: shared\ndescription: user version\n---\n");
    await writeSkill(userSkills, "global-only", "---\nname: global-only\ndescription: global helper\n---\n");

    const plugin = skillsPlugin({ dirs: [projectSkills, userSkills] });
    const entries = await plugin.discover(env);
    expect(entries).toHaveLength(2);
    expect(entries.find((e) => e.name === "shared")?.description).toBe("project version");
    expect(entries.find((e) => e.name === "global-only")?.description).toBe("global helper");
  });

  it("does nothing when directories are missing or empty", async () => {
    const { log } = await run(skillsPlugin({ dirs: [join(root, "nope"), projectSkills] }));
    expect((await log.branch()).some((entry) => entry.type === "custom_message")).toBe(false);
  });

  it("skips hidden folders and malformed SKILL.md files safely", async () => {
    await writeSkill(projectSkills, ".hidden", "---\nname: hidden\ndescription: skip me\n---\n");
    await writeSkill(projectSkills, "broken", "# Missing frontmatter\n");
    await writeSkill(projectSkills, "incomplete", "---\nname: only-name\n---\n");
    await writeSkill(projectSkills, "valid", "---\nname: valid\ndescription: works\n---\n");

    const entries = await skillsPlugin({ dirs: [projectSkills] }).discover(env);
    expect(entries.map((e) => e.name)).toEqual(["valid"]);
  });

  it("truncates the rendered index when maxBytes is exceeded", async () => {
    await writeSkill(projectSkills, "big", `---\nname: big\ndescription: "${"x".repeat(300)}"\n---\n`);
    const { llm } = await run(skillsPlugin({ dirs: [projectSkills], maxBytes: 120 }));
    expect(textOf(llm.requests[0]!.messages[0]!)).toContain("cut after 120 bytes");
  });

  it("reloads after compaction only when the skill catalog changes", async () => {
    await writeSkill(projectSkills, "one", "---\nname: one\ndescription: first\n---\n");
    const plugin = skillsPlugin({ dirs: [projectSkills] });
    const log = createMemoryLog();
    await run(plugin, log, "hi");

    expect(await plugin.reload({ log, env })).toBe(false);
    await writeSkill(projectSkills, "two", "---\nname: two\ndescription: second\n---\n");
    await plugin.afterCompaction?.({ log, env });

    const pinned = (await log.branch()).filter((entry) => entry.type === "custom_message" && entry.customType === "skills_index");
    expect(pinned).toHaveLength(2);
    const last = pinned.at(-1)!;
    const text = last.type === "custom_message" ? last.content.map((p) => (p.type === "text" ? p.text : "")).join("") : "";
    expect(text).toContain("replaces all earlier skills index messages");
    expect(text).toContain("two: second");
  });

  it("skips a directory whose stat throws (EPERM) and still lists the other directories", async () => {
    await writeSkill(projectSkills, "alpha", "---\nname: alpha\ndescription: ok\n---\n");
    const denied = join(root, "denied");
    const base = env;
    env = {
      ...base,
      stat: async (path: string) => {
        if (path === denied) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        return base.stat(path);
      },
    };
    const { llm } = await run(skillsPlugin({ dirs: [denied, projectSkills] }));
    expect(textOf(llm.requests[0]!.messages[0]!)).toContain("alpha: ok");
  });

  it("skips one unreadable SKILL.md and keeps the readable ones", async () => {
    await writeSkill(projectSkills, "bad", "---\nname: bad\ndescription: nope\n---\n");
    await writeSkill(projectSkills, "good", "---\nname: good\ndescription: yes\n---\n");
    const badPath = join(projectSkills, "bad", "SKILL.md");
    const base = env;
    env = {
      ...base,
      readFile: async (path: string, ...rest: unknown[]) => {
        if (path === badPath) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        return (base.readFile as (p: string, ...r: unknown[]) => Promise<Uint8Array>)(path, ...rest);
      },
    } as Environment;
    const { llm } = await run(skillsPlugin({ dirs: [projectSkills] }));
    const text = textOf(llm.requests[0]!.messages[0]!);
    expect(text).toContain("good: yes");
    expect(text).not.toContain("bad: nope");
  });

  it("when every directory is unreadable the run still works and no index is pinned", async () => {
    const base = env;
    env = {
      ...base,
      stat: async () => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
    };
    const { log } = await run(skillsPlugin({ dirs: [projectSkills, userSkills] }));
    const pinned = (await log.branch()).filter((entry) => entry.type === "custom_message" && entry.customType === "skills_index");
    expect(pinned).toHaveLength(0);
  });

  it("validates maxBytes eagerly", () => {
    expect(() => skillsPlugin({ dirs: [], maxBytes: 0 })).toThrow(RangeError);
    expect(() => skillsPlugin({ dirs: [], maxBytes: -10 })).toThrow(RangeError);
  });
});

describe("exact details of the skills index", () => {
  const skill = async (folder: string, front: string) => {
    await mkdir(join(projectSkills, folder), { recursive: true });
    await writeFile(join(projectSkills, folder, "SKILL.md"), `---\n${front}\n---\nbody\n`);
  };
  const index = async () => {
    const plugin = skillsPlugin({ dirs: [projectSkills] });
    const log = createMemoryLog();
    await plugin.prepare?.({ log, env });
    const entry = (await log.branch()).find((candidate) => candidate.type === "custom_message");
    return { entry, text: entry?.type === "custom_message" ? entry.content.map((part) => (part.type === "text" ? part.text : "")).join("") : "" };
  };

  it("a value in quotes loses its quotes at both ends; a value that starts with a quote and does not end with one keeps it", async () => {
    await skill("quoted", `name: "quoted-skill"\ndescription: 'says what it does'`);
    await skill("half", `name: half-skill\ndescription: "starts with a quote only`);
    await skill("half-single", `name: half-single\ndescription: 'ends with a quote only'`.replace("description: '", "description: ").replace(/'$/, "'"));
    const { text } = await index();
    expect(text).toContain("- quoted-skill: says what it does (");
    expect(text).toContain('- half-skill: "starts with a quote only (');
    expect(text).toContain("- half-single: ends with a quote only' (");
  });

  it("the index is a pinned message that is not read as another kind", async () => {
    await skill("one", "name: one\ndescription: the first");
    const log = createMemoryLog();
    await log.append({ type: "custom_message", customType: "other_index", pinned: true, content: [{ type: "text", text: "not skills" }] });
    await skillsPlugin({ dirs: [projectSkills] }).prepare?.({ log, env });
    const injected = (await log.branch()).filter((entry) => entry.type === "custom_message" && entry.customType === "skills_index");
    expect(injected.length).toBe(1);
    expect(injected[0]).toMatchObject({ pinned: true });
  });

  it("by default 16 KB of the index are shown: exactly 16 KB whole, one byte more is cut with a note", async () => {
    const textWith = async (bytesOfDescription: number) => {
      await rm(projectSkills, { recursive: true, force: true });
      await skill("big", `name: big\ndescription: ${"d".repeat(bytesOfDescription)}`);
      return (await index()).text;
    };
    const header = "Available skills (read a skill's SKILL.md on demand when a task matches its description):\n\n";
    const probe = await textWith(10);
    const fixed = new TextEncoder().encode(probe).length - 10;
    expect(fixed + 1).toBeGreaterThan(0);
    const fits = await textWith(16 * 1024 - fixed);
    expect(fits).not.toContain("cut after");
    expect(fits.startsWith(header)).toBe(true);
    expect(await textWith(16 * 1024 - fixed + 1)).toContain("[The skills index was cut after 16384 bytes.]");
  });

  it("a reload with the same skills adds nothing; with a changed one, adds a new pinned message", async () => {
    await skill("one", "name: one\ndescription: first");
    const plugin = skillsPlugin({ dirs: [projectSkills] });
    const log = createMemoryLog();
    await plugin.prepare?.({ log, env });
    expect(await plugin.reload({ log, env })).toBe(false);
    await skill("two", "name: two\ndescription: second");
    expect(await plugin.reload({ log, env })).toBe(true);
    const injected = (await log.branch()).filter((entry) => entry.type === "custom_message");
    expect(injected.length).toBe(2);
    expect(injected.every((entry) => entry.type === "custom_message" && entry.pinned === true)).toBe(true);
  });

  it("blank directories in the list are not scanned (they would mean the current directory)", async () => {
    await mkdir(join(root, "stray"), { recursive: true });
    await writeFile(join(root, "stray", "SKILL.md"), "---\nname: stray\ndescription: should not be found\n---\n");
    const plugin = skillsPlugin({ dirs: ["", "   "] });
    expect(await plugin.discover(createLocalEnvironment(root))).toEqual([]);
  });
});
