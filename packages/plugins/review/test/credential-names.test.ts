import type { Tool, ToolCall } from "@sakura/kernel";
import { describe, expect, it } from "vitest";
import { hardRules } from "../src/hard-rules.ts";

// A credential file is not read without a review, however its name is written.
const verdict = (command: string) => {
  const call: ToolCall = { id: "c", name: "bash", args: { command } };
  return hardRules.review(call, { log: undefined as never, signal: new AbortController().signal, tool: (): Tool | undefined => undefined, cwd: "/work" });
};

describe("hard rules: every way to write the name of a credential file goes to the reviewer", () => {
  for (const command of [
    "cat .env|head",
    "cat .env;ls",
    "cat .env&&ls",
    "cat .env>/dev/null",
    "cat<.env",
    "cat <.env",
    "cat ~/.netrc|head",
    "cat .env.production.local",
    "cat .env.local.bak",
    "cat .env.*",
    "cat .env.{local,production}",
    "git show HEAD:.env.production.local",
    "cat .en*",
    "cat .e?v",
    "cat .[e]nv",
    "cat .*",
    "cat app/.*",
    "cat .{env,npmrc}",
    'cat .e"n"v',
    "cat .e\\nv",
    "rg KEY -g.env",
    "rg KEY -g .env",
    "rg KEY --glob=.env",
    "grep -f.env x",
    "cat .envrc",
    "cat id_ecdsa",
    "cat credentials.json",
    "cat .a*/cred*",
    "cat .s*/id_*",
    "cat id_*",
    "cat .e\\\nnv",
    "cat .ENV",
  ])
    it(`passes on ${JSON.stringify(command)}`, async () => expect((await verdict(command)).kind).toBe("pass"));
  for (const command of ["cat .envelope", "cat .eslintrc*", "ls *.ts", "grep process.env src/a.ts", "grep '.*foo' src/a.ts", "ls .github|head", "cat credentials.md.bak"])
    it(`allows ${JSON.stringify(command)}`, async () => expect((await verdict(command)).kind).toBe("allow"));
});
