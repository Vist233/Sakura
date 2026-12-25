// Passwords and keys that are known by the name in front of them. The cases are from Magpie's own tests (MIT, see THIRD_PARTY_NOTICES.md), every value made up.
// Left out of them: a password that starts with a bracket or is percent-encoded, which our rules do not find, and a few harmless texts an older rule of ours hides.
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine.ts";
import { fixtureChars } from "./fixtures.ts";
import cases from "./magpie-cases.json" with { type: "json" };

const engine = () => createEngine({ key: "test-key" });
const made = `Zq7${fixtureChars(8, 40)}9x`;

describe("Magpie's cases", () => {
  it("hides every secret and gives the text back exactly", () => {
    const shown = cases.hidden.filter(([text = "", secret = ""]) => {
      const e = engine();
      const masked = e.mask(text);
      return masked.includes(secret) || e.restore(masked) !== text;
    });
    expect(shown).toEqual([]);
  });
  it("leaves paths, versions, moments, sums, patterns and names in code as they are", () => {
    expect(cases.kept.filter((text) => engine().mask(text) !== text)).toEqual([]);
  });
});

describe("where a secret is written", () => {
  const places: Array<[string, string]> = [
    ["a sentence", `the staging db password is ${made}, don't commit it`],
    ["a sentence in Chinese", `服务器密码是 ${made}，用完记得改掉`],
    ["Markdown", `- **Password:** ${made}`],
    ["a config file", `  password: ${made}`],
    ["a cookie", `Cookie: sid=${made}; theme=dark`],
    ["a cookie that is set", `< set-cookie: sid=${made}; Path=/`],
    ["a header in a command", `curl -H 'X-Auth-Key: ${made}${made}' https://example.com`],
    ["a field called key", `{"key": "${made}${made}"}`],
    ["a variable that ends in KEY", `SERVICE_X_KEY=${made}`],
    ["a URL, with an @ in it", `redis://:root@${made}@db.example.invalid:6379`],
    ["a value with a secret's word in front", `api_key = "secret_${made}"`],
    ["the field after an empty one", `env -i UI_PASSWORD= UI_TOKEN=${made} ./serve`],
  ];
  for (const [name, text] of places) {
    it(name, () => {
      expect(engine().mask(text)).not.toContain(made);
    });
  }
});

it("a value that was turned away does not hide the secret after it, which no other rule finds", () => {
  expect(engine().mask("env -i UI_TOKEN= DB_TOKEN=aaaa1111 ./serve")).not.toContain("aaaa1111");
});

describe("the whole value is hidden, and no more", () => {
  for (const [text, masked] of [
    [`password: '${made};tail,99|x(y'`, /^password: '\{\{\w+\}\}'$/],
    [`DB_PASSWORD="${made}'tail99"`, /^DB_PASSWORD="\{\{\w+\}\}"$/],
    [`/cb?token=${made}&state=ok&page=2`, /^\/cb\?token=\{\{\w+\}\}&state=ok&page=2$/],
  ] as const)
    it(text, () => expect(engine().mask(text)).toMatch(masked));
});

describe("keys with a prefix of their own", () => {
  const long = fixtureChars(44, 41);
  for (const key of [
    `ab_sk_${long}`,
    `ark-${long}`,
    `gsk_${long}`,
    `xai-${long}`,
    `cfut_${long}`,
    `v1.0-${long}-${long}`,
    `eyJhIjoi${long}`,
    `ya29.${long}`,
    `1//0${long}`,
    `aoaAAAAA${long}`,
    `ghp_${fixtureChars(34, 45)}`,
    `AIza${fixtureChars(37, 46)}`,
    `hf_${fixtureChars(36, 47)}`,
    `gho_${fixtureChars(36, 42)}`,
    `ghs_${fixtureChars(36, 43)}`,
    `xoxp-${"1234567890-".repeat(3)}${fixtureChars(32, 44).toLowerCase()}`,
  ])
    it(key.slice(0, 9), () => expect(engine().mask(`saw ${key} there`)).toMatch(/^saw \{\{\w+\}\} there$/));
});

describe("what is no secret", () => {
  for (const text of [
    'groqAPIModel = "llama3-70b-8192"',
    'claudeAPIModel = "claude-3-5-sonnet-20241022"',
    "env -i UI_PASSWORD= UI_ADDR=127.0.0.1:39117 ./serve",
    "the token is base64url2 text",
    "nextPageToken: CAUQAA8x2k",
    "Cookie: $SESSION_COOKIE",
    "secretName: my-app-tls-v2",
    "MAX_TOKEN_COUNT=128000000",
    "PASSWORD_FILE=secrets/db.txt",
    "PASSWORD = getpass.getpass()",
    "PASSWORD=$DB_PASSWORD",
    "SECRET_KEY = os.environ['SECRET_KEY']",
    "TOKEN_URL=https://auth.example.com/oauth/token",
    "TOKEN_TYPE=bearer_token",
    "API_KEY=<your-api-key>",
    "export ADMIN_TOKEN=$(openssl rand -hex 24)",
    "key: node-modules-v2-linux-x64",
    "cache key = user_profile_v2_settings",
    "(network, rate_limit, auth, invalid_request)",
    "密码 required",
    "FOREIGN_KEY: orders_2024_id",
    "if (token.type === 'string2x')",
  ]) {
    it(text, () => {
      expect(engine().mask(text)).toBe(text);
    });
  }
});

describe("a secret that was found once", () => {
  it("is hidden in the command the model used it in, where no name is beside it", () => {
    const e = engine();
    const placeholder = e.mask(`DB_PASSWORD=${made}`).split("=")[1];
    const command = e.restore(`mysql -uroot -p${placeholder} shop`);
    expect(command).toContain(made);
    expect(e.mask(command)).toBe(`mysql -uroot -p${placeholder} shop`);
  });
  it("is not looked for inside a longer word", () => {
    const e = engine();
    e.mask(`DB_PASSWORD=${made}`);
    expect(e.mask(`see ${made}0 and x${made}`)).toBe(`see ${made}0 and x${made}`);
  });
  it("has one placeholder, whichever rule finds it", () => {
    const e = engine();
    expect(e.mask(`password: ${made}`).split(": ")[1]).toBe(e.mask(`export DB_PASSWORD=${made}`).split("=")[1]);
  });
  it("is not looked for again when it is a common word", () => {
    const e = engine();
    e.mask("DB_PASSWORD=localhost");
    expect(e.mask("listening on localhost")).toBe("listening on localhost");
  });
});

it("a long text without a secret does not stop the program", () => {
  const started = performance.now();
  for (const text of ["token=".repeat(20000), "a_key_".repeat(20000), `token=v1${".1".repeat(20000)}x`, `token=1.${"1".repeat(100000)}x`]) engine().mask(text);
  expect(performance.now() - started).toBeLessThan(5000);
});
