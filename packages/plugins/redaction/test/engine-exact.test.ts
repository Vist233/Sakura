// The exact edges of the rules that hide secrets: how short a token may be before it is no secret, how plain a string may be, which of two overlapping finds wins. A rule that is a
// character too wide hides what is not a secret; one a character too narrow lets a secret through.
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine.ts";
import { fixtureChars } from "./fixtures.ts";

const hidden = (text: string): boolean => createEngine({ key: "test-key" }).mask(text) !== text;
const chars = (length: number, seed = 1) => fixtureChars(length, seed);

describe("how long a token has to be", () => {
  const cases: Array<[string, (n: number) => string, number]> = [
    ["a bearer token in a text", (n) => `sent Bearer ${chars(n, 2)}`, 20],
    ["a bearer token in its header", (n) => `Authorization: Bearer ${chars(n, 2)}`, 8],
    ["an openai-style key", (n) => `key sk-${chars(n, 3)}`, 32],
    ["a variable named like a secret", (n) => `export API_TOKEN=${chars(n, 4)}`, 8],
    ["the password of a URL", (n) => `postgres://user:${chars(n, 5)}@host.example.invalid/db`, 6],
  ];
  for (const [name, make, shortest] of cases) {
    it(`${name}: ${shortest} characters are hidden, one fewer are not`, () => {
      expect(hidden(make(shortest)), `${shortest}`).toBe(true);
      expect(hidden(make(shortest - 1)), `${shortest - 1}`).toBe(false);
    });
  }

  it("a sendgrid-style key: each of its two parts has to have 16 characters", () => {
    expect(hidden(`SG.${chars(16, 6)}.${chars(16, 7)}`)).toBe(true);
    expect(hidden(`SG.${chars(15, 6)}.${chars(16, 7)}`)).toBe(false);
    expect(hidden(`SG.${chars(16, 6)}.${chars(15, 7)}`)).toBe(false);
  });

  it("a jwt: each of its three parts has to have 8 characters after the first three", () => {
    const part = (n: number, seed: number) => chars(n, seed);
    expect(hidden(`eyJ${part(8, 8)}.${part(8, 9)}.${part(8, 10)}`)).toBe(true);
    expect(hidden(`eyJ${part(7, 8)}.${part(8, 9)}.${part(8, 10)}`)).toBe(false);
    expect(hidden(`eyJ${part(8, 8)}.${part(7, 9)}.${part(8, 10)}`)).toBe(false);
    expect(hidden(`eyJ${part(8, 8)}.${part(8, 9)}.${part(7, 10)}`)).toBe(false);
  });
});

describe("what is too plain to be a secret", () => {
  it("a string of one repeated character is no secret, however long; a string of many is", () => {
    expect(hidden(`export API_TOKEN=${"a".repeat(30)}`)).toBe(false);
    expect(hidden(`export API_TOKEN=${chars(30, 11)}`)).toBe(true);
  });

  it("a token of low entropy is not hidden where the rule asks for entropy (a bearer word list), a random one is", () => {
    expect(hidden(`Authorization: Bearer ${"abababababababababababab"}`)).toBe(false);
    expect(hidden(`Authorization: Bearer ${chars(24, 12)}`)).toBe(true);
  });

  it("text too short to hold a secret is returned as it is", () => {
    const engine = createEngine({ key: "test-key" });
    expect(engine.mask("sk-abc")).toBe("sk-abc");
    expect(engine.mask("")).toBe("");
  });
});

describe("what was already hidden is not hidden again, and the larger find wins an overlap", () => {
  it("a placeholder that is in the text is left alone, with the secret it stands for", () => {
    const engine = createEngine({ key: "test-key" });
    const secret = `ghp_${chars(36, 13)}`;
    const once = engine.mask(`token ${secret}`);
    expect(once).not.toContain(secret);
    expect(engine.mask(once)).toBe(once);
    expect(engine.restore(once)).toBe(`token ${secret}`);
  });

  it("a secret inside the password of a URL is hidden once: the whole find that starts first and is the longest", () => {
    const engine = createEngine({ key: "test-key" });
    const text = `url postgres://user:${chars(40, 14)}@host.example.invalid/db and export API_TOKEN=${chars(20, 15)}`;
    const masked = engine.mask(text);
    expect(masked).not.toContain(chars(40, 14));
    expect(masked).not.toContain(chars(20, 15));
    expect(engine.size()).toBe(2);
    expect(engine.restore(masked)).toBe(text);
  });
});

describe("only the secret is replaced, not the words around it", () => {
  const engine = () => createEngine({ key: "test-key" });
  it("a bearer token keeps the word Bearer", () => {
    expect(engine().mask(`Authorization: Bearer ${chars(30, 21)} end`)).toMatch(/^Authorization: Bearer \{\{[^}]+\}\} end$/);
  });
  it("a variable keeps its name and the quote", () => {
    expect(engine().mask(`export API_TOKEN="${chars(30, 22)}"`)).toMatch(/^export API_TOKEN="\{\{[^}]+\}\}"$/);
  });
  it("the password of a URL goes, the user and the host stay", () => {
    expect(engine().mask(`postgres://user:${chars(20, 23)}@host.example.invalid/db`)).toMatch(/^postgres:\/\/user:\{\{[^}]+\}\}@host\.example\.invalid\/db$/);
  });
});

describe("the entropy a rule asks for (a bearer token wants 3 bits for each character)", () => {
  const hiddenBearer = (token: string) => createEngine({ key: "test-key" }).mask(`Authorization: Bearer ${token}`) !== `Authorization: Bearer ${token}`;
  it("exactly 3 bits are enough (8 different characters, each equally often)", () => {
    expect(hiddenBearer("abcdefgh".repeat(3))).toBe(true);
  });
  it("a little more than 3 bits (10 different characters) is enough, and a little less (7 different characters) is not", () => {
    expect(hiddenBearer("abcdefghij".repeat(2))).toBe(true);
    expect(hiddenBearer("abcdefg".repeat(3))).toBe(false);
  });
});

describe("a placeholder protects only itself", () => {
  const engine = () => createEngine({ key: "test-key" });
  it("a secret right after a placeholder, and one far from it, are hidden", () => {
    const e = engine();
    const placeholder = e.mask(`ghp_${chars(36, 31)}`);
    const next = `ghp_${chars(36, 32)}`;
    expect(placeholder).toMatch(/^\{\{[^}]+\}\}$/);
    const joined = e.mask(`${placeholder}${next}`);
    expect(joined).not.toContain(next);
    const apart = e.mask(`${placeholder} and later ${`ghp_${chars(36, 33)}`}`);
    expect(apart).not.toContain(chars(36, 33));
    expect(apart.startsWith(placeholder)).toBe(true);
  });
});

describe("the restorer holds back what could be the start of a placeholder, and no more than 80 characters of it", () => {
  const push = async (delta: string) => {
    const { createRestorer } = await import("../src/restore.ts");
    const restorer = createRestorer((text) => text);
    return restorer.push({ type: "text_delta", delta });
  };
  const shown = (events: Array<{ type: string; delta?: string }>) => events.map((event) => event.delta ?? "").join("");
  it("one opening brace at the very start is held back too (index 0)", async () => {
    expect(shown(await push("{"))).toBe("");
    expect(shown(await push("{{"))).toBe("");
    expect(shown(await push("a{"))).toBe("a");
  });
  it("a possible start of exactly 80 characters is held back, one of 81 is let through", async () => {
    const at80 = `{{${"A".repeat(78)}`;
    const at81 = `{{${"A".repeat(79)}`;
    expect(at80.length).toBe(80);
    expect(shown(await push(`x${at80}`))).toBe("x");
    expect(shown(await push(`x${at81}`))).toBe(`x${at81}`);
  });
});
