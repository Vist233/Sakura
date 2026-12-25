import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { terminalApproval } from "../../src/tui/approval.ts";

const call = { id: "approval", name: "bash", args: { command: "echo test" } };
function setup() {
  let cancels = 0;
  const printed: string[] = [];
  const approval = terminalApproval({
    print: (lines) => printed.push(...lines),
    changed() {},
    cancelRun: () => {
      cancels++;
    },
  });
  return { approval, printed, cancels: () => cancels };
}

describe("terminal approval selection", () => {
  it("chooses rejection with an arrow and Enter; old letter keys and pasted input cannot approve", async () => {
    const { approval, cancels } = setup();
    const result = approval.request(call, new AbortController().signal);
    approval.onKey({ name: "char", text: "y" });
    approval.onKey({ name: "char", text: "n" });
    approval.onKey({ name: "paste", text: "\r\n" });
    approval.onKey({ name: "enter", super: true }); // meant to queue a message
    assert.equal(approval.state()?.index, 0);
    approval.onKey({ name: "down" });
    approval.onKey({ name: "enter" });
    assert.equal(await result, "reject");
    assert.equal(cancels(), 0);
    assert.equal(approval.state(), undefined);
  });

  it("chooses cancel through the picker and releases it on external cancellation", async () => {
    const { approval, cancels } = setup();
    const result = approval.request(call, new AbortController().signal);
    approval.onKey({ name: "up" });
    approval.onKey({ name: "enter" });
    assert.equal(await result, "cancel");
    assert.equal(cancels(), 1);
    const controller = new AbortController();
    const next = approval.request(call, controller.signal);
    controller.abort();
    assert.equal(await next, "cancel");
    assert.equal(approval.state(), undefined);
    assert.equal(approval.onKey({ name: "down" }), false);
  });

  it("does not show an already cancelled request and escapes controls in tool names", async () => {
    const { approval, printed } = setup();
    const controller = new AbortController();
    controller.abort();
    assert.equal(await approval.request(call, controller.signal), "cancel");
    assert.equal(printed.length, 0);
    const pending = new AbortController();
    const result = approval.request({ ...call, name: "bash\u001b[2J" }, pending.signal);
    assert.ok(printed.join("\n").includes("\\u{1b}"));
    assert.ok(!printed.join("\n").includes("\u001b"));
    pending.abort();
    await result;
  });
});
