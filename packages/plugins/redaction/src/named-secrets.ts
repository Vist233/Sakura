/**
 * Passwords and keys found by the name in front of them, and key shapes the gitleaks table lacks.
 * Adapted from Magpie (https://github.com/yetone/magpie, internal/redact, commit 70f5e37), MIT, Copyright (c) 2026 yetone;
 * see licenses/magpie-MIT.txt. Only its rules for secrets are here, not those for people, addresses or bank cards.
 *
 * A pattern starts at the name, never at a run of any characters before it: on a long base64 text that would take minutes.
 */
import type { SecretRule } from "./secret-rule.ts";

const VALUE = String.raw`[A-Za-z0-9_\-./+=~!@#%^&*$]`;
/** The last character of a value in a sentence: not the full stop after it. */
const VALUE_END = String.raw`[A-Za-z0-9_\-/+=~!@#%^&*$]`;
const QUOTE = "(?:\\\\{0,3}[\"'`])?";
const PASS_NAMES = "pass(?:word|wd|phrase)";
const KEY_NAMES = "secret|token(?!iz)|api[_-]?key|access[_-]?key|priv(?:ate)?[_-]?key|credential";
const NAME_REST = "[A-Za-z0-9_.-]{0,64}";
const CJK_PASS_NAMES = ["密码", "密碼", "口令", "PIN码", "PIN碼", "PIN 码", "安全码", "安全碼", "パスワード", "暗証番号", "비밀번호", "암호", "비번"];
const CJK_KEY_NAMES = [
  "密钥",
  "密鑰",
  "秘钥",
  "秘鑰",
  "私钥",
  "私鑰",
  "金钥",
  "金鑰",
  "令牌",
  "权杖",
  "權杖",
  "授权码",
  "授權碼",
  "秘密鍵",
  "トークン",
  "シークレット",
  "APIキー",
  "アクセスキー",
  "토큰",
  "비밀키",
  "API 키",
  "API키",
];

const hasDigitAndLetter = (value: string) => /\d/.test(value) && /[A-Za-z]/.test(value);

/** $HOME, ${DB_PASS}, <name>, %s and **** stand for a value. A real one that starts with a sign ($k9#mPq2v1, %Tr0ub4dor) has another sign or a digit between letters. */
function standsForValue(value: string): boolean {
  if (/^[*xX.]+$/.test(value) || /\$[A-Z_]{2}/.test(value) || /^(?:[{<[]|\$\w+(?:$|\/)|\$[{(]|\$env:|%\w+%)/i.test(value)) return true;
  return /^[$%*]/.test(value) && !(hasDigitAndLetter(value) && /[!@#^~]|[a-z]\d+[a-z]/i.test(value.slice(1)));
}

/** The value, or its end, goes on as ${...} or $(...). */
const isTemplate = (text: string, start: number, end: number) => standsForValue(text.slice(start, end)) || (text[end - 1] === "$" && /[{(]/.test(text[end] ?? ""));

const PATH = /^(?:~\/|\.\.?\/|\/(?:Users|home|tmp|private|var|etc|run|opt|usr|mnt|Volumes|root|srv|data|workspaces?|app|Applications|Library|System|proc|dev|sys|nix)\/)[^+=]+$/;
const VERSION =
  /^(?:[~^]|[<>=!~]=?|==)?v?\d+(?:\.\d+)+(?:[-+._]?(?:(?:alpha|beta|rc|pre|preview|post|dev|canary|next|nightly|snapshot|release|final|ga|stable|build|incubating)\d*|[abcm]\d+)|[-+._]\d+)*$/i;
const TIMESTAMP = /^\d{4}-\d{1,2}-\d{1,2}T\d{1,2}(?::\d{1,2}){0,2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i;
const NUMBER = String.raw`(?:[+-]?(?:\d+\.\d*|\.\d+)[eE][+-]?\d{1,4}|[+-]?\d+[eE][+-]\d{1,4}|[+-]?\d{1,4}[eE]\d{1,3}|\d{1,4}\^(?:[a-z][a-z_]{0,23}|\d{1,4}(?:[+-]\d{1,4})?))`;
const QUANTITY = String.raw`(?:${NUMBER}|[+-]?(?:\d+(?:\.\d+)?|\.\d+)[KkMmBbTt%]?)`;
const MATH = new RegExp(`^(?:${NUMBER}|${QUANTITY}(?:[*/]${QUANTITY})+)$`);
const LINE_REFERENCE = /^L?\d+(?:[-:]L?\d+)*[.,;:]?$/;
/** The characters a pattern allows: [A-Za-z0-9_-]{8,} */
const CHARACTER_CLASS = /^(?:\{\d+,?\d*\}|\\[bdsw]|a-z|A-Z|0-9|a-f|A-F|\W|_){2,}$/;

/** A path, a version, a moment, a sum or a pattern. */
export const isKnownShape = (value: string) => value.length <= 512 && [PATH, VERSION, TIMESTAMP, MATH, CHARACTER_CLASS].some((shape) => shape.test(value));

const SECRET_WORD = /^(?:tokens?|secrets?|pass(?:words?|wd)|pwd|keys?|apikey|credentials?)$/i;

/** refreshToken2, env.SECRET_V2: two words or more, one of them a secret's name, is what code calls a secret, not a secret. secret_8fa3b1 is one: no word is written so. */
function isNameInCode(value: string): boolean {
  if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(value) || !(/^[a-z]/.test(value) || /[_.]/.test(value))) return false;
  const words = value.split(/[_.]|(?<=[a-z])(?=[A-Z])/).filter((word) => /[A-Za-z]/.test(word));
  return words.length >= 2 && words.every((word) => /^[A-Za-z]{1,15}\d{0,4}[a-z]?$/.test(word)) && words.some((word) => SECRET_WORD.test(word.replace(/\d.*$/, "")));
}

/** A call, or an unquoted type or read after a colon: `secretKey: Uint8Array;`. */
function isCode(text: string, start: number, end: number): boolean {
  if (!/^[A-Za-z_]\w*(?:\.\w+)*$/.test(text.slice(start, end))) return false;
  const after = text.slice(end, end + 16).trimStart();
  if (after.startsWith("(")) return true;
  return !/["']$/.test(text.slice(start - 1, start)) && /:[ \t]*$/.test(text.slice(Math.max(0, start - 16), start)) && /^[;,)}\]|?&<>]/.test(after);
}

const SOURCE_FILE =
  /\.(?:[cm]?[jt]sx?|go|pyi?|rb|rs|java|kts?|swift|cc?|cpp|cxx|hh?|hpp|mm?|cs|fs|php|scala|dart|lua|zig|nim|exs?|erl|hs|ml|clj|r|jl|(?:ba|z|fi)?sh|ps1|vue|svelte|astro|mdx?|rst|sql|proto|graphql|gradle|html|s?css|less|jsonc?|ya?ml|toml|xml|tf|ipynb)$/i;

/** TOKEN_FILE, PASSWORD_MIN_LENGTH, TOKEN_CHARS: what is said about a secret, not the secret. */
const ABOUT_A_SECRET = /[_-](?:file|dir|url|uri|endpoint|header|algorithm|length|count|limit|size|ttl|re|regex|pattern|class|chars|alphabet|base\d\d)$/i;

/** The word before the value names a file (token.go:L643), a page of results (nextPageToken), what a secret is called (secretName) or a plugin's skill, not a secret. */
function isOtherField(text: string, start: number, end: number): boolean {
  const field = /([/\\]?)([\w.-]{1,128})[ \t"'\\]*[!:=]{1,3}[ \t"'\\]*$/.exec(text.slice(Math.max(0, start - 160), start));
  if (!field) return false;
  const [, slash, name = ""] = field;
  if (slash || SOURCE_FILE.test(name) || /(?:next|prev|previous|page|pagination|cursor|continuation|sync|resume)[_-]?token$|(?:name|ref|type|path)$/i.test(name) || ABOUT_A_SECRET.test(name))
    return true;
  const words = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;
  return text[start - 1] === ":" && words.test(name) && words.test(text.slice(start, end)) && !/[a-z0-9]{16}/.test(text.slice(start, end));
}

/** `A= B=1`: A is empty and the value is the next field. The search goes on from there, so B is read under its own name. */
const isNextField = (text: string, start: number, value: string) => /[ \t]/.test(text[start - 1] ?? "") && /^(?:[A-Z_][A-Z0-9_]*|[a-z_][a-z0-9_-]*|--?[A-Za-z][\w-]*)=[^=]/.test(value);

function isFieldSecret(text: string, start: number, end: number): boolean {
  const value = text.slice(start, end);
  return (
    hasDigitAndLetter(value) &&
    !isTemplate(text, start, end) &&
    !/^(?:=|process\.env|os\.)/.test(value) &&
    !LINE_REFERENCE.test(value) &&
    !isKnownShape(value) &&
    !isNameInCode(value) &&
    !isCode(text, start, end) &&
    !isOtherField(text, start, end) &&
    !isNextField(text, start, value)
  );
}

/** sort_key, public_key and the like are not secret. */
const isUpperCaseSecret = (text: string, start: number, end: number) =>
  !/(?:sort|cache|public|foreign|primary)_key[ \t"'\\]*[:=][ \t"'\\]*$/i.test(text.slice(Math.max(0, start - 64), start)) && isFieldSecret(text, start, end);

const UNIT = /^[ \t]*(?:位|比特|字节|字節|个|個|次|秒|毫秒|分钟|分鐘|小时|小時|天|年|bit|byte|ms|sec|min|ビット|バイト|비트|바이트)/;

/** A key said in a message: letters and digits, one long word, or six digits and more that count nothing. */
function isSpokenKey(text: string, start: number, end: number): boolean {
  const value = text.slice(start, end);
  if (isTemplate(text, start, end) || isKnownShape(value)) return false;
  if (/^\d+$/.test(value)) return value.length >= 6 && /[为為是：:=は는][ \t"'“「\\]*$/.test(text.slice(Math.max(0, start - 8), start)) && !UNIT.test(text.slice(end, end + 8));
  return /[A-Za-z]/.test(value) && (/\d/.test(value) || value.length >= 16);
}

/** "the token is base64" and "is sha256-hashed" say how it is written. */
const isSpokenEnglish = (text: string, start: number, end: number) => !/^(?:base|sha|md|utf|argon|hmac|aes|rsa|[hre]s|oauth|ed|v)-?\d/i.test(text.slice(start, end)) && isFieldSecret(text, start, end);

const isHeaderSecret = (text: string, start: number, end: number) => {
  const value = text.slice(start, end).trim();
  const credential = /^(?:[A-Za-z]+[ \t]+)?(\S{8,})$/.exec(value)?.[1];
  if (credential) return !/^[$%{<[*]/.test(credential) && /[^A-Za-z]/.test(credential);
  return value.split(";").every((part) => /^\s*(?:[^\s=]+=.*)?$/.test(part)) && !/=[$%{<[*]/.test(value); // a cookie: name=value; name=value
};

const isWritten = (text: string, start: number, end: number) => !isTemplate(text, start, end);

/** After its name in Chinese and only a space, a plain word is the next word of the sentence. */
const isSpokenPassword = (text: string, start: number, end: number) =>
  isWritten(text, start, end) && (/[\d!@#$%^&*]/.test(text.slice(start, end)) || !/[ \t]$/.test(text.slice(0, start)) || /[:：=>为為是は는][ \t]*$/.test(text.slice(Math.max(0, start - 8), start)));

const rule = (id: string, pattern: string, flags: string, keywords: string[], rest: Partial<SecretRule> = {}): SecretRule => ({
  id,
  regex: new RegExp(pattern, `${flags}dg`),
  secretGroup: 1,
  entropy: 0,
  keywords,
  ...rest,
});

/** A key with a prefix of its own, not inside a longer word. */
const prefixed = (id: string, pattern: string, keywords: string[], rest: Partial<SecretRule> = {}) => rule(id, `(?<![A-Za-z0-9_-])(${pattern})(?![A-Za-z0-9_-])`, "", keywords, rest);

const cjkNamed = (names: string[]) => `(?:${names.join("|")})${QUOTE}[ \\t]*(?:=>[ \\t]*|[:：=][ \\t]*|[为為是][ \\t]*[:：]?[ \\t]*|[は는][ \\t]*)?(?:\\\\?["'“「])?(${VALUE}{3,63}${VALUE_END})`;

/**
 * A value of so many characters: all that its quotes hold, in a URL up to the next field, else a run of the usual characters.
 * After a quote that closes a text comes code, not a value.
 */
function valuePattern(least: number, most: number): string {
  const length = `{${least},${most}}`;
  const inQuotes = ['"', "'", "`"].map((quote) => `(?<=${quote})(?![),;:\\]}])[^\\s${quote}\\\\]${length}(?=\\\\{0,3}${quote})`);
  const inUrl = "[?&][\\w.-]{1,64}=";
  return `(${[...inQuotes, `(?<=${inUrl})(?:(?!&[\\w.$-]+=)${VALUE})${length}`, `(?<!${inUrl})${VALUE}${length}`].join("|")})`;
}

/** Between a name and its value, with the stars of Markdown: **Password:** x */
const ASSIGN = `\\*{0,2}[ \\t]*[:=]\\*{0,2}[ \\t]*\\*{0,2}`;
const field = (names: string, least: number) => `(?:${names})${NAME_REST}${QUOTE}${ASSIGN}${QUOTE}${valuePattern(least, 4096)}`;
/** A type between a name and its value, and a value in quotes, as code has them. */
const TYPE =
  "[?!]?[ \\t]*:[ \\t]*&?(?:'[a-z]+[ \\t]+)?[A-Za-z_][\\w.]{0,40}(?:[\\[<][\\w., |]{0,40}[\\]>])?\\??(?:[ \\t]*\\|[ \\t]*\\w{1,20})?|[ \\t]+(?:string|str|text|n?(?:var)?char)(?:[ \\t]*\\(\\w{1,6}\\))?";
const TEXT = `\\\\{0,3}["'\`]${valuePattern(6, 512)}`;
const allNames = `${PASS_NAMES}|${KEY_NAMES}`;
const nameWords = ["pass", "secret", "token", "key", "credential"];

export const namedSecretRules: SecretRule[] = [
  prefixed("api-key", "[a-z]{2,4}_sk_[A-Za-z0-9_-]{20,}", ["_sk_"], { accept: isWritten }),
  prefixed("api-key", "ark-[A-Za-z0-9][A-Za-z0-9_-]{15,}", ["ark-"], { accept: (text, start, end) => hasDigitAndLetter(text.slice(start, end)) }),
  // the gitleaks table has the first three too, but at one exact length only
  prefixed("api-key", "gh[pousr]_[A-Za-z0-9]{30,}|AIza[0-9A-Za-z_-]{35,}|hf_[A-Za-z0-9]{30,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}", ["gh", "aiza", "hf_", "gsk_", "xai-"]),
  prefixed("cloudflare-key", String.raw`cf(?:ut|at|k|oat)_[A-Za-z0-9_-]{40,}|v1\.0-[A-Za-z0-9]{16,}-[A-Za-z0-9]{40,}|eyJhIjoi[A-Za-z0-9+/_-]{40,}={0,2}`, [
    "cfut_",
    "cfat_",
    "cfk_",
    "cfoat_",
    "v1.0-",
    "eyjhijoi",
  ]),
  prefixed("google-token", String.raw`ya29\.[A-Za-z0-9_.-]{19,}[A-Za-z0-9_-]`, ["ya29."]),
  rule("google-token", "(?<![A-Za-z0-9_:/.-])(1//0[A-Za-z0-9_-]{20,})", "", ["1//0"]),
  prefixed("aws-token", "ao[ar]A{4}[A-Za-z0-9_-]{40,}(?::[A-Za-z0-9+/=]{20,})?", ["aoaaaaa", "aoraaaa"]),

  rule("header", String.raw`x-auth-(?:user-service-)?key["']?[ \t]*[:=][ \t]*["']?([A-Za-z0-9._-]{16,})`, "i", ["x-auth-"]),
  rule("header", String.raw`^[ \t]*(?:[<>][ \t]*)?(?:proxy-)?(?:authorization|cookie)[ \t]*:[ \t]*(\S[^\r\n]{7,})`, "im", ["authorization", "cookie"], { accept: isHeaderSecret }),
  rule("header", String.raw`["'](?:proxy-)?(?:authorization|cookie)(?:\\?["'])?[ \t]*:[ \t]*(?:\[[ \t]*)?(?:\\?["'])?(\S[^\r\n"'\\]{7,})`, "i", ["authorization", "cookie"], {
    accept: isHeaderSecret,
  }),
  rule("header", String.raw`\bset-cookie2?(?:\\?["'])?[ \t]*:[ \t]*(?:\[[ \t]*)?(?:\\?["'])?[^=;\s"'\\]{1,128}=[ \t]*"?([^;\s"'\\]{8,})`, "i", ["set-cookie"], { accept: isWritten }),

  rule("named-secret", field(PASS_NAMES, 6), "i", ["pass"], { accept: isFieldSecret }),
  rule("named-secret", field(KEY_NAMES, 8), "i", nameWords, { accept: isFieldSecret }),
  rule("named-secret", `_(?:KEY|PASS)${QUOTE}[ \\t]*[:=][ \\t]*${QUOTE}${valuePattern(8, 4096)}`, "", ["_key", "_pass"], { accept: isUpperCaseSecret }),
  rule("named-secret", `(?<![A-Za-z0-9_.-])key${QUOTE}[ \\t]*[:=][ \\t]*${QUOTE}${valuePattern(16, 4096)}`, "i", ["key"], {
    accept: (text, start, end) => isFieldSecret(text, start, end) && !isWords(text.slice(start, end)),
  }),
  // code: pwd := "x", 'pwd' => 'x', pwd: string = "x", config["pwd"] = "x", env.PWD || "x"
  rule(
    "named-secret",
    `(?:${allNames})${NAME_REST}${QUOTE}[\\])]?(?:\\[\\d*\\])?(?:${TYPE})?[ \\t]*(?:::=|:=|\\|\\|=|\\?\\?=|\\?=|(?<=\\))[ \\t]*\\?:|=>|[=!]==?|\\|\\||\\?\\?|=)[ \\t]*${TEXT}`,
    "i",
    nameWords,
    { accept: isFieldSecret },
  ),
  // a call: define('PWD', 'x')
  rule("named-secret", `\\([ \\t]*\\\\{0,3}["'][\\w.-]{0,64}(?:${allNames})${NAME_REST}\\\\{0,3}["'][ \\t]*,[ \\t]*${TEXT}`, "i", nameWords, { accept: isFieldSecret }),

  rule("spoken-password", cjkNamed(CJK_PASS_NAMES), "i", CJK_PASS_NAMES, { minLength: 4, accept: isSpokenPassword }),
  rule("spoken-secret", cjkNamed(CJK_KEY_NAMES), "i", CJK_KEY_NAMES, { minLength: 4, accept: isSpokenKey }),
  rule(
    "spoken-secret",
    `(?:${allNames}|pwd|(?:api|access|secret)[ ]key|key|\\bpin(?:[ ]?code)?)${QUOTE}[ \\t]*(?:[为為是][ \\t]*[:：]?|：)[ \\t]*(?:\\\\?["'“「])?(${VALUE}{3,512}${VALUE_END})`,
    "i",
    ["为", "為", "是", "："],
    { minLength: 4, accept: isSpokenKey },
  ),
  rule("spoken-secret", `\\b(?:${allNames}|passcode|pwd|(?:api|access|secret)[ ]key)[ \\t]+(?:is|was)[ \\t]*:?[ \\t]*["'\`]?(${VALUE}{5,512}${VALUE_END})`, "i", [...nameWords, "pwd"], {
    accept: isSpokenEnglish,
  }),
];

/** node-modules-v2, user_profile_settings: words with a number at most. */
function isWords(value: string): boolean {
  const parts = value.split(/[-_.]/);
  return parts.every((part) => /^(?:[A-Za-z]{1,14}\d{0,3}|\d{1,4})$/.test(part)) && parts.filter((part) => /^[A-Za-z]{3,}$/.test(part)).length >= 2;
}

/** The generic gitleaks rule takes any long word near "api", "auth" or "key": also the next word of a list, the id of a model or a name in code. */
export function isGenericSecret(text: string, start: number, end: number): boolean {
  const before = text.slice(Math.max(0, start - 32), start);
  return isFieldSecret(text, start, end) && !isWords(text.slice(start, end)) && !/,[\s"'`]*$/.test(before) && !/model[ \t"'\\]*[:=][ \t"'\\]*$/i.test(before);
}

/** $NAME, ${...}, <your-key>, os.environ[...], getpass.getpass(): where the value comes from. */
const SOURCE = /^(?:\$(?:[A-Z_][A-Z0-9_]*$|[a-z_]+$|[{(])|<[\w-]*>?$|your[-_]|process\.env|os\.|[A-Za-z_][\w.]*\(\))/;

/** After PASSWORD= in capitals: anything that is no reference. A plain word stays hidden, people do choose those. */
export const isAssignedPassword = (text: string, start: number, end: number): boolean =>
  !SOURCE.test(text.slice(start, end)) && !isKnownShape(text.slice(start, end)) && !isOtherField(text, start, end);

/** After TOKEN=, API_KEY= and the like in capitals: not words or a name in code either. */
export const isAssignedSecret = (text: string, start: number, end: number): boolean => {
  const value = text.slice(start, end);
  const isPassword = /PASSW(?:OR)?D[ \t]*=[ \t]*["']?$/.test(text.slice(Math.max(0, start - 32), start));
  return isAssignedPassword(text, start, end) && (isPassword || (!isWords(value) && !isNameInCode(value)));
};

/** The gitleaks rule for Terraform takes any text in quotes after the word, also in a comparison or a list. */
export const isAssigned = (text: string, start: number): boolean => /=[ \t]*"?$/.test(text.slice(Math.max(0, start - 8), start));

/** Whether a value found once is hidden wherever it comes again: long, with letters and digits, so not an ordinary word such as localhost. */
export const isRecognizable = (value: string): boolean => value.length >= 8 && hasDigitAndLetter(value) && !standsForValue(value) && !isKnownShape(value) && !isNameInCode(value);
