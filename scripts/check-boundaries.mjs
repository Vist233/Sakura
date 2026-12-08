// Enforces the package dependency rules from the design rules:
// - the kernel imports nothing outside itself,
// - infrastructure packages (llm, env, session, testing) import only the kernel,
// - plugins import only kernel/llm/env/session and never each other,
// - nobody reaches into another package's internals (only the package name),
// - code/, sdk/ and examples/ reach the framework only through the SDK entries,
// - provider and product names stay out of the provider-neutral packages,
// - the loop passes every async plugin hook to untilAborted (a cancel must end the wait).
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";

const SCOPE = "@sakura/";
const BASE_PACKAGES = ["kernel", "llm", "env", "session"];
// The only third-party runtime dependencies, each decided by the user: the JavaScript engine of codemode (design section 7).
const EXTERNAL_ALLOWED = { "plugin-toolset": ["quickjs-emscripten"] };
const ALLOWED = {
  kernel: [],
  llm: ["kernel"],
  env: ["kernel"],
  session: ["kernel"],
  testing: ["kernel"],
};
// Only real statements count: `import ... from "x"`, `export ... from "x"`, `import "x"` at the start of a line,
// and dynamic `import("x")`. Words inside strings and comments ("... from "In Progress" ...") do not.
const IMPORT_PATTERNS = [/^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gm, /^\s*import\s*["']([^"']+)["']/gm, /\bimport\(\s*["']([^"']+)["']\s*\)/g];

function listSourceFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : listSourceFiles(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

function discoverPackages(root) {
  const packages = [];
  const top = join(root, "packages");
  if (!existsSync(top)) return packages;
  for (const name of readdirSync(top)) {
    const dir = join(top, name);
    if (!statSync(dir).isDirectory()) continue;
    if (name === "plugins") {
      for (const plugin of readdirSync(dir)) {
        const pluginDir = join(dir, plugin);
        if (statSync(pluginDir).isDirectory()) packages.push({ id: `plugin-${plugin}`, kind: "plugin", dir: pluginDir });
      }
    } else {
      packages.push({ id: name, kind: name in ALLOWED ? "base" : "free", dir });
    }
  }
  return packages;
}

function allowedInternalDeps(pkg) {
  if (pkg.kind === "plugin") return BASE_PACKAGES;
  if (pkg.kind === "base") return ALLOWED[pkg.id];
  return null; // "free" packages such as agent may use anything public
}

function checkImport(specifier, pkg, file, isTest, root) {
  const where = relative(root, file);
  if (specifier.startsWith("node:") || builtinModules.includes(specifier)) return null;
  if (specifier.startsWith(".")) {
    const target = join(file, "..", specifier);
    const inside = relative(pkg.dir, target);
    return inside.startsWith("..") ? `${where}: relative import leaves its package (${specifier})` : null;
  }
  if (specifier.startsWith(SCOPE)) {
    const rest = specifier.slice(SCOPE.length);
    if (rest.includes("/")) return `${where}: deep import into another package (${specifier}); import the package name only`;
    if (isTest) return null;
    const allowed = allowedInternalDeps(pkg);
    if (allowed && !allowed.includes(rest)) return `${where}: package '${pkg.id}' may not import '${rest}'`;
    return null;
  }
  if (EXTERNAL_ALLOWED[pkg.id]?.includes(specifier)) return null;
  if (isTest && (specifier === "vitest" || specifier.startsWith("vitest/"))) return null;
  return `${where}: external dependency '${specifier}' is not allowed (the library has no runtime dependencies)`;
}

// Where a name may appear: the provider presets (llm), key-format rules (redaction), credits in comments (agent, review), local evals.
const NAMES_ALLOWED_IN = new Set(["llm", "agent", "evals", "plugin-redaction", "plugin-review"]);
const PROVIDER_NAMES = /\b(deepseek|moonshot|kimi|qwen|openai|anthropic|claude|gemini|mistral|zhipu|ollama|openrouter)\b/i;

function importsOf(text) {
  return IMPORT_PATTERNS.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1]));
}

// code/src, sdk and examples: what each may import. An entry is a bare name prefix or a path inside the repository.
const ENTRY_RULES = [
  { dir: "code/src", external: ["@agentclientprotocol/sdk"], paths: ["sdk/index.ts", "sdk/testing.ts"], scoped: false },
  { dir: "sdk", external: [], paths: [], scoped: true },
  { dir: "examples", external: [], paths: ["sdk/index.ts", "sdk/testing.ts"], scoped: true },
];

function checkEntryPoints(root) {
  const violations = [];
  for (const rule of ENTRY_RULES) {
    for (const file of listSourceFiles(join(root, rule.dir))) {
      const where = relative(root, file);
      for (const specifier of importsOf(readFileSync(file, "utf8"))) {
        if (specifier.startsWith("node:") || builtinModules.includes(specifier)) continue;
        if (specifier.startsWith(".")) {
          const target = relative(root, join(file, "..", specifier));
          if (target.startsWith(rule.dir + "/") || rule.paths.includes(target)) continue;
          violations.push(`${where}: '${specifier}' reaches outside ${rule.dir}; use the SDK entries (${rule.paths.join(", ") || "none"})`);
        } else if (specifier.startsWith(SCOPE)) {
          if (!rule.scoped || specifier.slice(SCOPE.length).includes("/")) violations.push(`${where}: '${specifier}' is not allowed here`);
        } else if (!rule.external.includes(specifier)) {
          violations.push(`${where}: external dependency '${specifier}' is not allowed here`);
        }
      }
    }
  }
  return violations;
}

function checkNames(pkg, root) {
  if (NAMES_ALLOWED_IN.has(pkg.id)) return [];
  return listSourceFiles(join(pkg.dir, "src")).flatMap((file) => {
    const found = readFileSync(file, "utf8").match(PROVIDER_NAMES);
    return found ? [`${relative(root, file)}: provider or product name '${found[0]}' in framework code`] : [];
  });
}

// The hooks that return a promise, read from the HookSet interface, so a new async hook is covered without editing this list.
// Greedy: the return type is the last "): Promise<" on the line (a parameter like `base: () => Promise<R>` is not).
function asyncHooks(hooksSource) {
  return [...hooksSource.matchAll(/^\s*(\w+)\(.*\):\s*Promise</gm)].map((match) => match[1]);
}

// Every call of an async hook in the loop must be the argument of untilAborted (a cancel must end the wait even
// when a plugin never answers). Calls and awaits split over lines are caught too, since the call itself is checked.
function checkLoopAwaits(root) {
  const loop = join(root, "packages/kernel/src/loop.ts");
  if (!existsSync(loop)) return [];
  const hooksFile = join(root, "packages/kernel/src/hooks.ts");
  const names = existsSync(hooksFile) ? asyncHooks(readFileSync(hooksFile, "utf8")) : [];
  if (names.length === 0) return ["packages/kernel/src/hooks.ts: no async hook found in HookSet; the loop check would check nothing"];
  const call = new RegExp(`(untilAborted\\(\\s*)?\\bhooks\\.(${names.join("|")})\\b`, "g");
  return readFileSync(loop, "utf8")
    .split("\n")
    .flatMap((line, index) =>
      [...line.matchAll(call)].filter((match) => !match[1]).map((match) => `packages/kernel/src/loop.ts:${index + 1}: hooks.${match[2]} returns a promise and must be passed to untilAborted`),
    );
}

export function checkBoundaries(root) {
  const violations = [...checkEntryPoints(root), ...checkLoopAwaits(root)];
  for (const pkg of discoverPackages(root)) {
    violations.push(...checkNames(pkg, root));
    for (const folder of ["src", "test"]) {
      const isTest = folder === "test";
      for (const file of listSourceFiles(join(pkg.dir, folder))) {
        const text = readFileSync(file, "utf8");
        for (const pattern of IMPORT_PATTERNS) {
          for (const match of text.matchAll(pattern)) {
            const problem = checkImport(match[1], pkg, file, isTest, root);
            if (problem) violations.push(problem);
          }
        }
      }
    }
  }
  return violations;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const violations = checkBoundaries(root);
  if (violations.length > 0) {
    console.error(violations.join("\n"));
    process.exit(1);
  }
  console.log(`boundaries ok (${discoverPackages(root).length} packages)`);
}
