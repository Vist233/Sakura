import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_SETTINGS } from "../src/config.ts";
import { isPermissionName, nextPermission, PERMISSION_NAMES, persistedPermission, restoredPermission } from "../src/permissions.ts";
import type { PermissionName } from "../src/permissions.ts";
import { createController } from "../src/session-controller.ts";
import { createSessionStore } from "../src/session-store.ts";
import { createTranscript } from "../src/transcript.ts";
import { createLogger } from "../src/acp/log.ts";
import { createSessions } from "../src/acp/sessions.ts";
import { openAgentSession } from "../src/agent-session.ts";
import { makeSandbox } from "./support/harness.ts";
import { scriptedClient } from "./support/scripted-client.ts";

function createPrng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

describe("permissions persistence and cycle fuzz", () => {
  it("fuzzes 500 random permission transitions, corrupt metadata values, and restore fallbacks", () => {
    const rng = createPrng(20261210);
    const garbage: unknown[] = [undefined, null, "", "root", "yolo", 42, true, {}, ["auto"], "FULL-ACCESS"];

    for (let trial = 0; trial < 500; trial++) {
      let current = pick(rng, PERMISSION_NAMES);
      const steps = 1 + Math.floor(rng() * 12);
      for (let step = 0; step < steps; step++) {
        current = rng() < 0.5 ? nextPermission(current) : pick(rng, PERMISSION_NAMES);
        assert.ok(isPermissionName(current));
      }

      const saved = persistedPermission(current);
      assert.notEqual(saved, "full-access", "full-access is never persisted on disk");
      assert.equal(saved, current === "full-access" ? "auto" : current);

      const fallback = pick(rng, PERMISSION_NAMES);
      const restored = restoredPermission({ permissions: saved, manualApproval: current === "manual" }, fallback);
      assert.notEqual(restored, "full-access", "restoring without an explicit override never yields full-access");
      assert.equal(restored, current === "full-access" ? "auto" : current);

      // Even if metadata on disk was manually edited to full-access, restore downgrades it to auto.
      assert.equal(restoredPermission({ permissions: "full-access" }, fallback), "auto");

      // Explicit override always wins over saved metadata.
      const override = pick(rng, PERMISSION_NAMES);
      assert.equal(restoredPermission({ permissions: saved, manualApproval: current === "manual" }, fallback, override), override);

      // Corrupt or missing permissions falls back to legacy manualApproval, then fallback.
      const bad = pick(rng, garbage);
      const legacyManual = rng() < 0.5;
      assert.equal(restoredPermission({ permissions: bad, manualApproval: legacyManual }, fallback), legacyManual ? "manual" : fallback);
    }
  });

  it("fuzzes real controller create, switch, cycle, close, and resume sequences across disk metadata", async () => {
    const sandbox = await makeSandbox();
    const rng = createPrng(998244353);
    const store = createSessionStore(join(sandbox.directory, "sessions"));
    const surface = {
      changed: () => undefined,
      pickSession: async () => undefined,
      clearScreen: () => undefined,
      prefill: () => undefined,
      exit: () => undefined,
    };

    try {
      for (let trial = 0; trial < 20; trial++) {
        const startMode = pick(rng, PERMISSION_NAMES);
        const first = createController({
          settings: { ...DEFAULT_SETTINGS, permissions: startMode },
          cwd: sandbox.directory,
          home: sandbox.directory,
          env: {},
          store,
          transcript: createTranscript(),
          surface,
          clients: { agent: scriptedClient([{ text: `reply-${trial}` }]) },
        });
        await first.start();
        await first.submit(`prompt ${trial}`);

        let expected: PermissionName = startMode;
        const ops = 1 + Math.floor(rng() * 5);
        for (let op = 0; op < ops; op++) {
          if (rng() < 0.5) {
            await first.cyclePermissions();
            expected = nextPermission(expected);
          } else {
            expected = pick(rng, PERMISSION_NAMES);
            await first.submit(`/permissions ${expected}`);
          }
          assert.equal(first.statusInfo().permissions, expected);
        }

        const id = first.currentMeta()!.id;
        await first.close();

        const metaOnDisk = await store.get(id);
        assert.ok(metaOnDisk);
        assert.equal(metaOnDisk.permissions, expected === "full-access" ? "auto" : expected);

        // Second open with a random default setting: saved mode restores, except full-access becomes auto.
        const secondDefault = pick(rng, PERMISSION_NAMES);
        const second = createController({
          settings: { ...DEFAULT_SETTINGS, permissions: secondDefault },
          cwd: sandbox.directory,
          home: sandbox.directory,
          env: {},
          store,
          transcript: createTranscript(),
          surface,
          clients: { agent: scriptedClient([]) },
        });
        await second.start({ resume: id });
        assert.equal(second.statusInfo().permissions, expected === "full-access" ? "auto" : expected);
        await second.close();
      }

      // Hand-crafted legacy metadata file without `permissions` field.
      await mkdir(join(sandbox.directory, "sessions"), { recursive: true });
      const legacy = await store.create({ cwd: sandbox.directory, provider: "scripted", model: "faux" });
      await writeFile(
        join(sandbox.directory, "sessions", `${legacy.id}.meta.json`),
        JSON.stringify({ id: legacy.id, cwd: sandbox.directory, provider: "scripted", model: "faux", title: "legacy", manualApproval: true, createdAt: 1, updatedAt: 1 }),
      );
      const reopened = createController({
        settings: { ...DEFAULT_SETTINGS, permissions: "strict" },
        cwd: sandbox.directory,
        home: sandbox.directory,
        env: {},
        store,
        transcript: createTranscript(),
        surface,
        clients: { agent: scriptedClient([]) },
      });
      await reopened.start({ resume: legacy.id });
      assert.equal(reopened.statusInfo().permissions, "manual");
      await reopened.close();
    } finally {
      await sandbox.cleanup();
    }
  });

  it("fuzzes ACP session create, setConfig, fork, and cold load across all modes", async () => {
    const sandbox = await makeSandbox();
    const rng = createPrng(202612109);
    const store = createSessionStore(join(sandbox.directory, "acp-sessions"));

    const makeSessions = (permissions: PermissionName) =>
      createSessions({
        settings: DEFAULT_SETTINGS,
        store,
        env: {},
        permissions,
        log: createLogger(() => undefined, "off"),
        open: openAgentSession,
        clients: { agent: scriptedClient([{ text: "ok" }]) },
      });

    try {
      for (let trial = 0; trial < 20; trial++) {
        const startMode = pick(rng, PERMISSION_NAMES);
        const first = makeSessions(startMode);
        const id = await first.create(sandbox.directory);
        assert.equal(first.mode(id), startMode);
        assert.deepEqual(
          first.modeState(id).availableModes.map((m) => m.id),
          [...PERMISSION_NAMES],
        );

        let expected: PermissionName = startMode;
        const switches = 1 + Math.floor(rng() * 5);
        for (let step = 0; step < switches; step++) {
          expected = pick(rng, PERMISSION_NAMES);
          await first.setConfig(id, "mode", expected);
          assert.equal(first.mode(id), expected);
        }

        // Title the session so fork is allowed, then fork it.
        await first.run(id, `acp fuzz ${trial}`, async () => undefined);
        const forkedId = await first.fork(id);
        assert.ok(forkedId);
        await first.closeAll();

        const expectedRestored = expected === "full-access" ? "auto" : expected;
        const reopened = makeSessions(pick(rng, PERMISSION_NAMES));
        await reopened.load(id, sandbox.directory);
        assert.equal(reopened.mode(id), expectedRestored, `ACP load ${expected}`);
        await reopened.load(forkedId, sandbox.directory);
        assert.equal(reopened.mode(forkedId), expectedRestored, `ACP fork load ${expected}`);
        await reopened.closeAll();
      }
    } finally {
      await sandbox.cleanup();
    }
  });
});
