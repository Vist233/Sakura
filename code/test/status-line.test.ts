import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { displayWidth, stripAnsi } from "../src/ansi.ts";
import { contextLeftPercent, formatStatusLine, shortenPath } from "../src/status-line.ts";
import type { StatusInfo } from "../src/status-line.ts";

const base: StatusInfo = {
  provider: "deepseek",
  model: "deepseek-flash",
  thinking: "medium",
  cwd: "/Users/me/project",
  home: "/Users/me",
  contextLeftPercent: 87,
  permissions: "auto",
  redaction: false,
  working: false,
  queued: 0,
};

describe("status line", () => {
  it("shows model, effort, context left and directory like Codex", () => {
    assert.equal(stripAnsi(formatStatusLine(base, 100, true)), "deepseek-flash medium · 87% context left · auto · ~/project");
  });

  it("always shows the review mode, and mentions redaction and the queue only when they matter", () => {
    assert.equal(stripAnsi(formatStatusLine(base, 120, false)), "deepseek-flash medium · 87% context left · auto · ~/project");
    const line = stripAnsi(formatStatusLine({ ...base, permissions: "strict", redaction: true, queued: 2 }, 120, false));
    assert.equal(line, "deepseek-flash medium · 87% context left · strict · redaction · 2 queued · ~/project");
  });

  it("shows the background tasks only while there is one", () => {
    assert.equal(stripAnsi(formatStatusLine({ ...base, background: 0 }, 120, false)), "deepseek-flash medium · 87% context left · auto · ~/project");
    assert.equal(stripAnsi(formatStatusLine({ ...base, background: 2 }, 120, false)), "deepseek-flash medium · 87% context left · auto · 2 background · ~/project");
  });

  it("shows the scheduled jobs only while at least one is active", () => {
    assert.equal(stripAnsi(formatStatusLine({ ...base, scheduled: 0 }, 120, false)), "deepseek-flash medium · 87% context left · auto · ~/project");
    assert.equal(stripAnsi(formatStatusLine({ ...base, scheduled: 2, queued: 1 }, 120, false)), "deepseek-flash medium · 87% context left · auto · 1 queued · 2 scheduled · ~/project");
  });

  it("marks an estimated percentage with a tilde, also in red under 15%", () => {
    assert.equal(stripAnsi(formatStatusLine({ ...base, contextEstimated: true, contextLeftPercent: 38 }, 120, false)), "deepseek-flash medium · ~38% context left · auto · ~/project");
    assert.equal(stripAnsi(formatStatusLine({ ...base, contextEstimated: false }, 120, false)), "deepseek-flash medium · 87% context left · auto · ~/project");
    assert.match(formatStatusLine({ ...base, contextEstimated: true, contextLeftPercent: 9 }, 120, true), /\u001b\[31m~9%/);
  });

  it("colours the mode by risk and shows a pending mode as next turn", () => {
    assert.match(formatStatusLine(base, 120, true), /\u001b\[2mauto/);
    assert.match(formatStatusLine({ ...base, permissions: "strict" }, 120, true), /\u001b\[33mstrict/);
    assert.match(formatStatusLine({ ...base, permissions: "read-only" }, 120, true), /\u001b\[33mread-only/);
    assert.match(formatStatusLine({ ...base, permissions: "full-access" }, 120, true), /\u001b\[31mfull-access/);
    assert.equal(stripAnsi(formatStatusLine({ ...base, pendingPermissions: "strict" }, 120, false)), "deepseek-flash medium · 87% context left · strict (next turn) · ~/project");
  });

  it("omits the context before the first measurement and the effort when unset", () => {
    assert.equal(formatStatusLine({ ...base, contextLeftPercent: undefined, thinking: undefined }, 100, false), "deepseek-flash · auto · ~/project");
  });

  it("never exceeds the width", () => {
    for (const width of [20, 40, 60]) assert.ok(displayWidth(formatStatusLine({ ...base, permissions: "full-access", redaction: true, queued: 9 }, width, false)) <= width);
  });

  it("shortens paths", () => {
    assert.equal(shortenPath("/Users/me/a/b/c/d", "/Users/me", 8), "…/c/d");
    assert.equal(shortenPath("/etc", "/Users/me", 12), "/etc");
    assert.equal(shortenPath("/Users/me", "/Users/me", 12), "~");
  });

  it("computes a clamped percentage", () => {
    assert.equal(contextLeftPercent(25, 100), 25);
    assert.equal(contextLeftPercent(-5, 100), 0);
    assert.equal(contextLeftPercent(1, 0), 0);
  });
});

describe("exact edges of the status line", () => {
  const RED = "\u001b[31m";
  const colored = (info: Partial<StatusInfo>) => formatStatusLine({ ...base, ...info }, 120, true);
  it("the context is red when less than 15 percent is left: 14 is red, 15 is not", () => {
    assert.ok(colored({ contextLeftPercent: 14 }).includes(`${RED}14%`));
    assert.ok(!colored({ contextLeftPercent: 15 }).includes(`${RED}15%`));
    assert.ok(!colored({ contextLeftPercent: 99 }).includes(`${RED}99%`));
    assert.ok(colored({ contextLeftPercent: 0 }).includes(`${RED}0%`));
  });
  it("a path that fits in exactly the room is shown whole, one character less and it is shortened", () => {
    assert.equal(shortenPath("/Users/me/project", "/Users/me", 9), "~/project");
    assert.equal(shortenPath("/Users/me/project", "/Users/me", 8), "…project");
  });
  it("a long path keeps its last two folders when they fit, and its last characters when they do not", () => {
    assert.equal(shortenPath("/a/b/c/d/e/f", undefined, 8), "…/e/f");
    assert.equal(shortenPath("/aaaa/bbbb/cccccccccccc/dddddddddddd", undefined, 10), "…ddddddddd");
    assert.equal(shortenPath("/aaaa/bbbb/cccc/dd", undefined, 9), "…/cccc/dd");
    assert.equal(shortenPath("/aaaa/bbbb/cccc/dd", undefined, 8), "…cccc/dd");
  });
  it("the path gets a third of the width, and never less than 12 characters", () => {
    const cwd = "/aaaaaaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbbbbbb/cccccccccccccccccccc/dddddddddddddddddddd";
    const piece = (width: number) =>
      stripAnsi(formatStatusLine({ ...base, cwd, home: undefined, thinking: undefined, contextLeftPercent: undefined, model: "m" }, width, false))
        .split(" · ")
        .at(-1)!;
    assert.equal(piece(90).length, 30);
    assert.equal(piece(60).length, 20);
    assert.equal(piece(40).length, 13); // a third of 40 is 13
    assert.equal(piece(30).length, 12); // a third is 10: the least is 12
  });
  it("the percentage is rounded, kept between 0 and 100, and 0 for a window of nothing", () => {
    assert.equal(contextLeftPercent(1, 3), 33);
    assert.equal(contextLeftPercent(2, 3), 67);
    assert.equal(contextLeftPercent(-5, 100), 0);
    assert.equal(contextLeftPercent(500, 100), 100);
    assert.equal(contextLeftPercent(5, 0), 0);
    assert.equal(contextLeftPercent(5, -1), 0);
  });
  it("a line that is exactly as wide as the screen is not cut; one more column is", () => {
    const line = stripAnsi(formatStatusLine(base, 120, false));
    assert.equal(stripAnsi(formatStatusLine(base, line.length, false)), line);
    assert.ok(displayWidth(stripAnsi(formatStatusLine(base, line.length - 1, false))) <= line.length - 1);
  });
});
