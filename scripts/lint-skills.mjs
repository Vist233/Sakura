// Verifies that skill files do not rot as the repository changes:
// - every SKILL.md has valid frontmatter with name and description,
// - every relative Markdown link resolves to an existing file or directory,
// - every repo-relative path referenced in backticks exists in the target repo,
// - every `npm run <script>` or `make <target>` command exists in package.json / Makefile,
// - no personal absolute paths (/Users/..., /home/...) leak into repo skills.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_PREFIXES = ["scripts/", "formal/", "packages/", "code/", "sdk/", "cmd/", "internal/", "configs/", "examples/", "src/", "test/", ".github/"];

function walkMarkdown(dir) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) results.push(...walkMarkdown(full));
    else if (name.endsWith(".md")) results.push(full);
  }
  return results;
}

function readPackageScripts(repoDir, subdir = "") {
  const pkgPath = join(repoDir, subdir, "package.json");
  if (!existsSync(pkgPath)) return new Set();
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  return new Set(Object.keys(pkg.scripts ?? {}));
}

function readMakeTargets(repoDir) {
  const makefile = join(repoDir, "Makefile");
  if (!existsSync(makefile)) return new Set();
  const text = readFileSync(makefile, "utf8");
  const targets = new Set();
  for (const match of text.matchAll(/^([a-zA-Z0-9_.-]+)\s*:(?!=)/gm)) {
    if (!match[1].startsWith(".")) targets.add(match[1]);
  }
  return targets;
}

function checkFrontmatter(file, text, errors) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    errors.push(`${file}: missing YAML frontmatter (---)`);
    return;
  }
  const fm = match[1];
  if (!/^name:\s*\S+/m.test(fm)) errors.push(`${file}: frontmatter missing 'name'`);
  if (!/^description:\s*\S+/m.test(fm)) errors.push(`${file}: frontmatter missing 'description'`);
}

function stripFencedBlocks(text) {
  return text.replace(/```[\s\S]*?```/g, "");
}

function lintSkillDir({ skillsDir, repoDir, allowPersonalPaths = false }) {
  const files = walkMarkdown(skillsDir);
  const errors = [];
  if (files.length === 0) {
    errors.push(`${skillsDir}: no markdown skill files found`);
    return { files: 0, errors };
  }

  const rootScripts = readPackageScripts(repoDir);
  const codeScripts = readPackageScripts(repoDir, "code");
  const makeTargets = readMakeTargets(repoDir);
  const label = (f) => relative(process.cwd(), f) || f;

  for (const file of files) {
    const raw = readFileSync(file, "utf8");
    const where = label(file);
    if (file.endsWith("SKILL.md")) checkFrontmatter(where, raw, errors);

    const prose = stripFencedBlocks(raw);

    // 1. Personal absolute paths
    if (!allowPersonalPaths) {
      for (const match of raw.matchAll(/\/(?:Users|home)\/[^\s`)'"]+/g)) {
        errors.push(`${where}: non-portable personal path '${match[0]}'`);
      }
    }

    // 2. Relative Markdown links
    for (const match of prose.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const target = match[1].trim().split("#")[0];
      if (!target || /^(?:https?:|mailto:|#|<)/.test(target)) continue;
      const resolved = resolve(dirname(file), target);
      if (!existsSync(resolved)) errors.push(`${where}: broken link '${target}'`);
    }

    // 3. Backtick-referenced commands and repo-relative paths
    for (const match of prose.matchAll(/`([^`\n]+)`/g)) {
      const token = match[1].trim();

      const npmRoot = token.match(/^npm run ([a-zA-Z0-9:_-]+)$/);
      if (npmRoot && rootScripts.size > 0 && !rootScripts.has(npmRoot[1])) {
        errors.push(`${where}: unknown npm script '${npmRoot[1]}'`);
      }

      const npmCode = token.match(/^npm --prefix code run ([a-zA-Z0-9:_-]+)$/);
      if (npmCode && codeScripts.size > 0 && !codeScripts.has(npmCode[1])) {
        errors.push(`${where}: unknown code/ npm script '${npmCode[1]}'`);
      }

      const makeCmd = token.match(/^make ([a-zA-Z0-9_.-]+)$/);
      if (makeCmd && makeTargets.size > 0 && !makeTargets.has(makeCmd[1])) {
        errors.push(`${where}: unknown make target '${makeCmd[1]}'`);
      }

      const pathCandidate = token.replace(/^(?:node|sh|bash|python3?)\s+/, "").split(/\s+/)[0];
      if (
        REPO_PREFIXES.some((prefix) => pathCandidate.startsWith(prefix)) &&
        !pathCandidate.includes("*") &&
        !pathCandidate.includes("<") &&
        !pathCandidate.includes("{") &&
        !pathCandidate.includes("...")
      ) {
        const clean = pathCandidate.replace(/[.,;:)]+$/, "");
        if (!existsSync(join(repoDir, clean)) && !existsSync(join(dirname(file), clean))) {
          errors.push(`${where}: missing repo path '${clean}'`);
        }
      }
    }
  }

  return { files: files.length, errors };
}

function parseArgs(argv) {
  const defaultRepo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  let repoDir = defaultRepo;
  let skillsDir = join(defaultRepo, ".agents", "skills");
  let allowPersonalPaths = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--repo" && argv[i + 1]) repoDir = resolve(argv[++i]);
    else if (argv[i] === "--skills" && argv[i + 1]) skillsDir = resolve(argv[++i]);
    else if (argv[i] === "--allow-personal-paths") allowPersonalPaths = true;
  }
  return { repoDir, skillsDir, allowPersonalPaths };
}

const args = parseArgs(process.argv.slice(2));
const result = lintSkillDir(args);
if (result.errors.length > 0) {
  for (const error of result.errors) console.error(error);
  console.error(`skill-lint failed (${result.errors.length} issue(s) across ${result.files} file(s))`);
  process.exit(1);
}
console.log(`skill-lint ok (${result.files} file(s) checked)`);
