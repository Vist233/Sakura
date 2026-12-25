import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildGuards, nextPermission, PERMISSION_NAMES, PERMISSION_PRESETS, persistedPermission, restoredPermission } from "../src/permissions.ts";
import { redactionPlugin } from "../src/framework.ts";
import { scriptedClient } from "./support/scripted-client.ts";

const reviewLlm = scriptedClient([]);
const names = (plugins: Array<{ name: string }>) => plugins.map((plugin) => plugin.name);

describe("permissions", () => {
  it("defaults the product way: review on, redaction off", () => {
    const guards = buildGuards({ permissions: "auto", redaction: undefined, reviewLlm });
    assert.deepEqual(names(guards.plugins), ["review"]);
    assert.equal(guards.tools, undefined);
  });

  it("redaction is opt-in and comes before review", () => {
    assert.deepEqual(names(buildGuards({ permissions: "auto", redaction: redactionPlugin(), reviewLlm }).plugins), ["redaction", "review"]);
  });

  it("full-access installs only the rules against irreversible commands (permissions-exact.test.ts says what they do)", () => {
    assert.deepEqual(names(buildGuards({ permissions: "full-access", redaction: undefined, reviewLlm }).plugins), ["review"]);
  });

  it("read-only keeps review and removes every tool but read", () => {
    const guards = buildGuards({ permissions: "read-only", redaction: undefined, reviewLlm });
    assert.deepEqual(names(guards.plugins), ["review"]);
    assert.deepEqual(guards.tools, ["read"]);
  });

  it("no preset restricts the working directory (there is no such field)", () => {
    for (const name of PERMISSION_NAMES) assert.deepEqual(Object.keys(PERMISSION_PRESETS[name]).sort(), ["breakerConsecutive", "name", "review", "summary", "tools"]);
  });
});

describe("nextPermission", () => {
  it("cycles auto, strict, read-only and full-access; manual is selected explicitly", () => {
    assert.equal(nextPermission("auto"), "strict");
    assert.equal(nextPermission("strict"), "read-only");
    assert.equal(nextPermission("read-only"), "full-access");
    assert.equal(nextPermission("full-access"), "auto");
    assert.equal(nextPermission("manual"), "auto");
  });
});

describe("permission persistence", () => {
  it("persists every preset except full-access, which is saved and restored as auto", () => {
    assert.equal(persistedPermission("auto"), "auto");
    assert.equal(persistedPermission("strict"), "strict");
    assert.equal(persistedPermission("read-only"), "read-only");
    assert.equal(persistedPermission("manual"), "manual");
    assert.equal(persistedPermission("full-access"), "auto");
  });

  it("restores saved presets, downgrades full-access to auto, supports legacy manualApproval, and honors overrides", () => {
    assert.equal(restoredPermission({ permissions: "strict" }, "auto"), "strict");
    assert.equal(restoredPermission({ permissions: "read-only" }, "auto"), "read-only");
    assert.equal(restoredPermission({ permissions: "manual" }, "auto"), "manual");
    assert.equal(restoredPermission({ permissions: "auto" }, "strict"), "auto");
    assert.equal(restoredPermission({ permissions: "full-access" }, "full-access"), "auto");
    assert.equal(restoredPermission({ manualApproval: true }, "auto"), "manual");
    assert.equal(restoredPermission({}, "strict"), "strict");
    assert.equal(restoredPermission({ permissions: "strict" }, "auto", "full-access"), "full-access");
  });
});
