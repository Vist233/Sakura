// Exact details of a bundle of plugins: what it says it compensates for, what it provides and requires.
import { describe, expect, it } from "vitest";
import type { Plugin } from "@sakura/kernel";
import { bundle } from "../src/compose.ts";

const plugin = (name: string, compensates?: string): Plugin => ({ name, ...(compensates ? { compensates } : {}), setup: () => undefined });

describe("a bundle", () => {
  it("compensates for what its children compensate for, joined; says nothing when none of them does", () => {
    expect(bundle("b", [plugin("a", "first weakness"), plugin("c"), plugin("d", "second weakness")]).compensates).toBe("first weakness; second weakness");
    expect("compensates" in bundle("b", [plugin("a"), plugin("c")])).toBe(false);
    expect("compensates" in bundle("b", [])).toBe(false);
  });
  it("provides the names of its children", () => {
    expect(bundle("b", [plugin("a"), plugin("c")]).provides).toEqual(["a", "c"]);
  });
});
