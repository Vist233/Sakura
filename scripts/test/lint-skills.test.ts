import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const LINT_SCRIPT = resolve(import.meta.dirname, "../lint-skills.mjs");

function runLint(args: string[]): { status: number; output: string } {
  try {
    const stdout = execFileSync(process.execPath, [LINT_SCRIPT, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { status: 0, output: stdout };
  } catch (error) {
    const err = error as { status?: number; stdout?: string; stderr?: string };
    return { status: err.status ?? 1, output: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

describe("skill-lint", () => {
  let root: string;
  let skills: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "skill-lint-"));
    skills = join(root, ".agents", "skills", "demo");
    await mkdir(join(root, "scripts"), { recursive: true });
    await mkdir(skills, { recursive: true });
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { check: "echo ok" } }));
    await writeFile(join(root, "scripts", "ok.mjs"), "");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("passes on a valid skill directory with existing paths and scripts", async () => {
    await writeFile(join(skills, "SKILL.md"), "---\nname: demo\ndescription: demo skill\n---\nRun `npm run check` and `scripts/ok.mjs`.\n");
    const result = runLint(["--repo", root, "--skills", join(root, ".agents", "skills")]);
    expect(result.status).toBe(0);
    expect(result.output).toContain("skill-lint ok");
  });

  it("fails when a referenced repo path is missing", async () => {
    await writeFile(join(skills, "SKILL.md"), "---\nname: demo\ndescription: demo skill\n---\nSee `scripts/missing.mjs`.\n");
    const result = runLint(["--repo", root, "--skills", join(root, ".agents", "skills")]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("missing repo path 'scripts/missing.mjs'");
  });

  it("fails when an npm script is not defined in package.json", async () => {
    await writeFile(join(skills, "SKILL.md"), "---\nname: demo\ndescription: demo skill\n---\nRun `npm run nonexistent`.\n");
    const result = runLint(["--repo", root, "--skills", join(root, ".agents", "skills")]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("unknown npm script 'nonexistent'");
  });

  it("fails on broken relative markdown links", async () => {
    await writeFile(join(skills, "SKILL.md"), "---\nname: demo\ndescription: demo skill\n---\nSee [guide](missing.md).\n");
    const result = runLint(["--repo", root, "--skills", join(root, ".agents", "skills")]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("broken link 'missing.md'");
  });

  it("fails on missing frontmatter or non-portable personal paths", async () => {
    await writeFile(join(skills, "SKILL.md"), "# No frontmatter\nPath: /Users/someone/secret\n");
    const result = runLint(["--repo", root, "--skills", join(root, ".agents", "skills")]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("missing YAML frontmatter");
    expect(result.output).toContain("non-portable personal path");
  });

  it("fails when no skill files exist (prevents silent skips in CI)", async () => {
    const empty = join(root, "empty-skills");
    await mkdir(empty, { recursive: true });
    const result = runLint(["--repo", root, "--skills", empty]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("no markdown skill files found");
  });
});
