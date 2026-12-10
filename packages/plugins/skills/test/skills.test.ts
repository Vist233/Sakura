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
