// A model once wrote to /proc/001/work/...: as root the system says "not there" (ENOENT) for a directory whose parent is there, and the recursive mkdir of Node then
// tries for ever; nothing can stop it. Here a directory behaves like that one on every system and for every user.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createLocalEnvironment } from "../src/index.ts";

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    mkdir: async (path: string, options?: { recursive?: boolean }) => {
      if (!path.includes("like-proc")) return real.mkdir(path, options);
      if (options?.recursive) throw new Error("Node would try for ever");
      throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" });
    },
  };
});

it("a place where no directory can be made is an error, not a wait without end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "make-directories-"));
  const env = createLocalEnvironment(dir);
  await expect(env.writeFile("like-proc/001/work/x.txt", "x")).rejects.toMatchObject({ code: "ENOENT" });
  await env.dispose();
  await rm(dir, { recursive: true, force: true });
});
