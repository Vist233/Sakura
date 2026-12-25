// The five presets exactly: which tools each gives, whether it reviews, when it pauses, and what guard each one builds.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildGuards, nextPermission, PERMISSION_PRESETS } from "../src/permissions.ts";
import { redactionPlugin } from "../src/framework.ts";
import type { PermissionName } from "../src/permissions.ts";

describe("the presets", () => {
  it("each one, as the person is told", () => {
    const table = Object.fromEntries(Object.entries(PERMISSION_PRESETS).map(([name, preset]) => [name, { review: preset.review, tools: preset.tools, breaker: preset.breakerConsecutive }]));
    assert.deepEqual(table, {
      auto: { review: true, tools: undefined, breaker: undefined },
      "read-only": { review: true, tools: ["read"], breaker: undefined },
      strict: { review: true, tools: undefined, breaker: 3 },
      manual: { review: true, tools: undefined, breaker: undefined },
      "full-access": { review: false, tools: undefined, breaker: undefined },
    });
  });

  it("Shift+Tab cycles auto, strict, read-only, full-access and back; manual is only chosen on purpose and goes back into the cycle at auto", () => {
    assert.deepEqual(
      ["auto", "strict", "read-only", "full-access", "auto"].slice(0, 4).map((name) => nextPermission(name as PermissionName)),
      ["strict", "read-only", "full-access", "auto"],
    );
    assert.equal(nextPermission("manual"), "auto");
  });
});

describe("what is built for each preset", () => {
  const llm = { model: { id: "m", contextWindow: 1000, supportsImages: false }, async *stream() {} } as never;
  const guards = (permissions: PermissionName, redaction = false) =>
    buildGuards({ permissions, redaction: redaction ? redactionPlugin() : undefined, reviewLlm: llm, requestApproval: async () => "allow" as never });
  const names = (permissions: PermissionName, redaction = false) => guards(permissions, redaction).plugins.map((plugin) => plugin.name);

  it("every preset refuses an irreversible command at once, without the reviewer model or the person", async () => {
    for (const mode of ["auto", "strict", "read-only", "manual", "full-access"] as const) {
      assert.deepEqual(names(mode), ["review"], mode);
      const review = guards(mode).plugins[0] as unknown as { authorize(call: unknown, context: unknown): Promise<{ kind: string }> };
      const ask = (command: string) =>
        review.authorize({ id: "c", name: "bash", args: { command } }, { log: { append: async () => undefined }, signal: new AbortController().signal, tool: () => undefined });
      assert.equal((await ask("rm -rf ~")).kind, "deny", mode);
      assert.equal((await ask("ls")).kind, "allow", mode);
    }
  });
  it("redaction goes first when it is on, whatever the preset", () => {
    assert.deepEqual(names("auto", true), ["redaction", "review"]);
    assert.deepEqual(names("full-access", true), ["redaction", "review"]);
  });
  it("the tools are the ones of the preset", () => {
    assert.deepEqual(guards("read-only").tools, ["read"]);
    assert.equal(guards("auto").tools, undefined);
  });
});
