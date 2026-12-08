import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module without type declarations
import { checkBoundaries } from "../check-boundaries.mjs";

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "boundaries-"));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

describe("checkBoundaries", () => {
  it("accepts a clean repository", () => {
    const root = makeRepo({
      "packages/kernel/src/index.ts": 'import { readFileSync } from "node:fs";\nimport { a } from "./a.ts";',
      "packages/llm/src/index.ts": 'import type { X } from "@sakura/kernel";',
      "packages/plugins/tools/src/index.ts": 'import type { X } from "@sakura/kernel";',
    });
    expect(checkBoundaries(root)).toEqual([]);
  });

  it("rejects kernel importing another package", () => {
    const root = makeRepo({ "packages/kernel/src/index.ts": 'import { y } from "@sakura/llm";' });
    expect(checkBoundaries(root)).toHaveLength(1);
  });

  it("rejects one plugin importing another", () => {
    const root = makeRepo({ "packages/plugins/review/src/index.ts": 'import { z } from "@sakura/plugin-tools";' });
    expect(checkBoundaries(root)[0]).toContain("may not import");
  });

  it("rejects deep imports into another package", () => {
    const root = makeRepo({ "packages/agent/src/index.ts": 'import { z } from "@sakura/kernel/src/loop.ts";' });
    expect(checkBoundaries(root)[0]).toContain("deep import");
  });

  it("rejects relative imports that leave the package", () => {
    const root = makeRepo({ "packages/llm/src/index.ts": 'import { z } from "../../kernel/src/index.ts";' });
    expect(checkBoundaries(root)[0]).toContain("leaves its package");
  });

  it("rejects external runtime dependencies but allows vitest in tests", () => {
    const root = makeRepo({
      "packages/env/src/index.ts": 'import x from "left-pad";',
      "packages/env/test/a.test.ts": 'import { it } from "vitest";',
    });
    expect(checkBoundaries(root)).toHaveLength(1);
  });

  it("lets the agent package use any public package", () => {
    const root = makeRepo({
      "packages/agent/src/index.ts": 'import a from "@sakura/kernel";\nimport b from "@sakura/plugin-tools";',
    });
    expect(checkBoundaries(root)).toEqual([]);
  });

  it("ignores import-like words inside strings", () => {
    const root = makeRepo({ "packages/kernel/src/a.ts": 'const text = `Move items from "In Progress" to "Done"`;\nconst other = "import x from \'y\'";' });
    expect(checkBoundaries(root)).toEqual([]);
  });

  it("sees multi-line imports and re-exports", () => {
    const root = makeRepo({
      "packages/llm/src/a.ts": 'import {\n  a,\n  b,\n} from "left-pad";',
      "packages/llm/src/b.ts": 'export * from "right-pad";',
      "packages/llm/src/c.ts": 'const x = await import("down-pad");',
    });
    expect(checkBoundaries(root)).toHaveLength(3);
  });

  // Recurring classes found by the skills pass (docs/61 P2): imports outside packages/, provider names, bare awaits in the loop.
  describe("outside packages/", () => {
    it("code/src may import the SDK entries and the ACP library, nothing else", () => {
      const root = makeRepo({
        "code/src/a.ts": 'import { x } from "../../sdk/index.ts";\nimport { y } from "../../sdk/testing.ts";\nimport z from "@agentclientprotocol/sdk";',
        "code/src/b.ts": 'import { k } from "@sakura/kernel";',
        "code/src/c.ts": 'import { k } from "../../packages/kernel/src/index.ts";',
        "code/src/d.ts": 'import l from "left-pad";',
      });
      const found = checkBoundaries(root);
      expect(found).toHaveLength(3);
      expect(found.join("\n")).toMatch(/code\/src\/b\.ts/);
      expect(found.join("\n")).toMatch(/code\/src\/c\.ts/);
      expect(found.join("\n")).toMatch(/code\/src\/d\.ts/);
    });

    it("sdk and examples import packages by name only", () => {
      const root = makeRepo({
        "sdk/index.ts": 'import a from "@sakura/kernel";',
        "examples/a.ts": 'import b from "../sdk/index.ts";\nimport c from "@sakura/agent";',
        "sdk/bad.ts": 'import d from "../packages/kernel/src/index.ts";',
        "examples/bad.ts": 'import e from "left-pad";',
      });
      expect(checkBoundaries(root)).toHaveLength(2);
    });
  });

  describe("provider and product names", () => {
    it("are rejected in the provider-neutral packages, even in a comment", () => {
      const root = makeRepo({
        "packages/kernel/src/a.ts": "// works like DeepSeek does\nexport const a = 1;",
        "packages/plugins/tools/src/b.ts": 'const url = "https://api.openai.com";',
        "packages/llm/src/presets.ts": 'const deepseek = "https://api.deepseek.com";',
      });
      expect(checkBoundaries(root)).toHaveLength(2);
    });
  });

  describe("the loop", () => {
    const hooks = {
      "packages/kernel/src/hooks.ts":
        "export interface HookSet {\n  toolBefore(call: ToolCall): Promise<Decision>;\n  toolRun(call: ToolCall, base: () => Promise<R>): Promise<R>;\n  toolAfter(call: ToolCall, result: R): R;\n}",
    };
    const loop = (source: string) => checkBoundaries(makeRepo({ ...hooks, "packages/kernel/src/loop.ts": source }));

    it("accepts async hooks passed to untilAborted and sync hooks called directly", () => {
      expect(loop("const a = await untilAborted(hooks.toolBefore(call), signal);\nconst r = hooks.toolAfter(call, x);")).toEqual([]);
    });

    it("rejects an async hook awaited directly", () => {
      expect(loop("const a = await hooks.toolBefore(call);")[0]).toContain("untilAborted");
    });

    it("rejects an async hook whose promise is kept and awaited later", () => {
      expect(loop("const pending = hooks.toolRun(call, base);\nconst ran = await pending;")[0]).toContain("hooks.toolRun");
    });

    it("finds the async hooks in HookSet, so a new one is covered without editing the check", () => {
      const withNew = { "packages/kernel/src/hooks.ts": `${hooks["packages/kernel/src/hooks.ts"].slice(0, -1)}  approve(call: ToolCall): Promise<boolean>;\n}` };
      expect(checkBoundaries(makeRepo({ ...withNew, "packages/kernel/src/loop.ts": "await hooks.approve(call);" }))[0]).toContain("hooks.approve");
    });

    it("fails when no async hook can be found, instead of checking nothing", () => {
      expect(checkBoundaries(makeRepo({ "packages/kernel/src/loop.ts": "x" }))[0]).toContain("no async hook");
    });
  });
});
