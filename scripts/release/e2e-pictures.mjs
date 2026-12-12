// REAL model that reads pictures (minimax-m4 through opencode), the REAL CLI and the REAL browser (headless Chrome). A small proxy on this machine records what the CLI sends to
// the provider, to see what is on the wire: only the pictures of tool results of the round that is going on (after the last user message) are sent as pictures, those of the earlier rounds are a note with the path.
// The rule is off unless the context plugin is given `toolPictures: "round"`, and sakuracode does not give it (owner's decision, 2026-12-12): there is nothing to see on the wire.
if (!process.env.PICTURES_RULE_ON) {
  console.log("SKIP pictures :: the rule is off by default and sakuracode has no setting for it (set PICTURES_RULE_ON=1 once it is wired)");
  process.exit(0);
}
//   node scripts/release/e2e-pictures.mjs [model]        needs OPENCODE_API_KEY and Chrome; evidence in $E2E_DIR (default: a temporary directory)
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const model = process.argv[2] ?? "minimax-m4";
if (!process.env.OPENCODE_API_KEY) {
  console.error("OPENCODE_API_KEY is not set");
  process.exit(2);
}
const dir = process.env.E2E_DIR ?? mkdtempSync(join(tmpdir(), "e2e-pictures-"));
const home = join(dir, "home");
const work = join(dir, "work");
mkdirSync(join(dir, "sh"), { recursive: true });
mkdirSync(home, { recursive: true });
mkdirSync(work, { recursive: true });

const bodies = [];
const proxy = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    try {
      bodies.push(JSON.parse(body.toString("utf8")));
    } catch {}
    const upstream = httpsRequest({ host: "opencode.ai", path: req.url, method: req.method, headers: { ...req.headers, host: "opencode.ai" } }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on("error", () => res.writeHead(502).end());
    upstream.end(body);
  });
});
await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const port = proxy.address().port;
writeFileSync(
  join(dir, "sh", "config.toml"),
  `provider = "pic"\n\n[providers.pic]\nbase_url = "http://127.0.0.1:${port}/zen/go/v1"\nmodel = "${model}"\nkey_env = "OPENCODE_API_KEY"\ncontext_window = 200000\nimages = true\nsession_header = "x-opencode-session"\n`,
);

const pages = ["red", "green", "blue"].map((c) => `data:text/html,<body style="margin:0;background:${c}"><h1 style="color:white">PAGE-${c.toUpperCase()}</h1></body>`);
const ask = (page) =>
  `Use your browser tool: open the page ${page} with page.goto and then call await screenshot() (do not return its value; the picture is shown to you). Then tell me the background colour of this page in one word.`;
const cli = new URL("../../code/bin/sakuracode.mjs", import.meta.url).pathname;
const run = async (args, prompt) => {
  const child = spawn(process.execPath, [cli, "exec", ...args, "--yolo", "--provider", "pic", "--json", prompt], {
    cwd: work,
    env: { ...process.env, HOME: home, SAKURA_HOME: join(dir, "sh"), SAKURA_JOBS_DIR: join(dir, "jobs"), BROWSER_USE_HEADLESS: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let text = "";
  child.stdout.on("data", (c) => (text += c));
  child.stderr.on("data", () => {});
  const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
  await new Promise((resolve) => child.on("exit", resolve));
  clearTimeout(timer);
  return text;
};
// three rounds of one conversation: each is a user message with a picture of its own; the last asks for all three colours
let out = await run([], ask(pages[0]));
out += await run(["resume", "--last"], ask(pages[1]));
out += await run(["resume", "--last"], `${ask(pages[2])} Then tell me the background colours of the three pages, in one line like 'red green blue'.`);
proxy.close();
writeFileSync(join(dir, "events.jsonl"), out);
writeFileSync(join(dir, "requests.json"), JSON.stringify(bodies, null, 1));

// the wire format puts the pictures of tool results in one user message after them ("Images from the tool results above"); the prompt of the person has none here
const toolImages = (messages) => messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((p) => p.type === "image_url") : [])).length;
const notes = (messages) => JSON.stringify(messages).split("an earlier picture is not sent again").length - 1;
const counts = bodies.map((b) => ({ images: toolImages(b.messages ?? []), notes: notes(b.messages ?? []) }));
const lastNotes = counts.at(-1)?.notes ?? 0;
const final = [...out.split("\n")].reverse().find((l) => l.includes('"type":"result"')) ?? "";
const answered = /red/i.test(final) && /green/i.test(final) && /blue/i.test(final);
const pictures = counts.some((c) => c.images > 0);
const ok = pictures && lastNotes >= 2 && answered;
console.log(`${ok ? "PASS" : "FAIL"} pictures :: requests=${bodies.length} per-request tool pictures/notes=${JSON.stringify(counts)} answered=${answered} evidence=${dir}`);
process.exit(ok ? 0 : 1);
