// Exact details of finding where a path really is (links resolved) inside a confined directory: only a path that is not there is walked up; any other failure is a failure.
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { realLocation } from "../src/confine.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "confine-exact-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("realLocation", () => {
  it("a path that is not there is placed under the nearest directory that is, with its links resolved", async () => {
    const { realpath } = await import("node:fs/promises");
    const real = await realpath(dir);
    expect(await realLocation(join(dir, "a", "b", "c.txt"), dir)).toBe(join(real, "a", "b", "c.txt"));
  });
  it("a path under a file (not a directory) is placed under the file, not an error", async () => {
    await writeFile(join(dir, "file"), "x");
    const { realpath } = await import("node:fs/promises");
    expect(await realLocation(join(dir, "file", "inside"), dir)).toBe(join(await realpath(dir), "file", "inside"));
  });
  it("a link that leads out of the directory shows where it really goes", async () => {
    const outside = await mkdtemp(join(tmpdir(), "confine-outside-"));
    await symlink(outside, join(dir, "link"));
    const { realpath } = await import("node:fs/promises");
    expect(await realLocation(join(dir, "link", "new.txt"), dir)).toBe(join(await realpath(outside), "new.txt"));
    await rm(outside, { recursive: true, force: true });
  });
  it("a failure that is not 'not there' (a loop of links) is a failure of the call, not taken for a missing path", async () => {
    await symlink(join(dir, "loop-b"), join(dir, "loop-a"));
    await symlink(join(dir, "loop-a"), join(dir, "loop-b"));
    await expect(realLocation(join(dir, "loop-a", "x"), dir)).rejects.toMatchObject({ code: "ELOOP" });
  });
});

describe("a link that points to nothing (a dangling link)", () => {
  it("is outside: it could be made to point anywhere later, so a write through it is refused", async () => {
    const { OutsideDirectoryError } = await import("../src/confine.ts");
    await symlink(join(dir, "nowhere"), join(dir, "dangling"));
    await expect(realLocation(join(dir, "dangling"), dir)).rejects.toBeInstanceOf(OutsideDirectoryError);
    await expect(realLocation(join(dir, "dangling", "inner.txt"), dir)).rejects.toBeInstanceOf(OutsideDirectoryError);
  });
});
