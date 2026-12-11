// The small TOML reader of the settings file, by the rules of TOML: strings and their escapes, arrays over several lines, comments, and what is refused.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseToml, TomlError } from "../src/toml.ts";

const refuses = (text: string, said?: RegExp) =>
  assert.throws(
    () => parseToml(text),
    (error) => error instanceof TomlError && (said ? said.test(error.message) : true),
    text,
  );

describe("strings", () => {
  it('a basic string has the escapes \\n \\t \\" \\\\ and \\uXXXX, and a character that is not one is refused', () => {
    assert.deepEqual(parseToml('a = "line1\\nline2\\ttab \\"q\\" back\\\\slash \\u00e9"'), { a: 'line1\nline2\ttab "q" back\\slash é' });
    refuses('a = "bad \\q escape"');
  });
  it("a quote closes only a string of its own kind: an apostrophe inside double quotes and a double quote inside single quotes are text", () => {
    assert.deepEqual(parseToml(`a = "it's fine"\nb = 'say "hello"'`), { a: "it's fine", b: 'say "hello"' });
  });
  it("a comment starts at a # that is not inside a string", () => {
    assert.deepEqual(parseToml("a = \"has # inside\" # a comment\nb = 'also # inside'"), { a: "has # inside", b: "also # inside" });
  });
  it("a string that is not closed is refused", () => {
    refuses('a = "never closed');
    refuses("a = 'never closed");
  });
  it("a unicode escape needs four hex digits", () => {
    assert.deepEqual(parseToml('a = "\\u0041\\u0042"'), { a: "AB" });
    refuses('a = "\\u00"');
  });
});

describe("arrays", () => {
  it("one line, several lines, with comments between, and a comma after the last", () => {
    assert.deepEqual(parseToml('a = ["x", "y"]'), { a: ["x", "y"] });
    assert.deepEqual(parseToml('a = [\n  "x", # first\n  "y",\n  "z",\n]\nb = 1'), { a: ["x", "y", "z"], b: 1 });
    assert.deepEqual(parseToml("a = []"), { a: [] });
  });
  it("numbers, booleans and nested arrays inside", () => {
    assert.deepEqual(parseToml("a = [1, 2_000, true, [3, 4]]"), { a: [1, 2000, true, [3, 4]] });
  });
  it("a missing comma, an array that is not closed, and a value that is not a value are refused, with the words of the problem", () => {
    refuses('a = ["x" "y"]', /expected , or \] in array/);
    refuses('a = ["x", "y"', /./);
    refuses("a = [1, ]x", /./);
  });
});

describe("spaces and the shape of a line", () => {
  it("any number of spaces around the equals sign and inside the line", () => {
    assert.deepEqual(parseToml('a    =     "x"\nb=1\n   c   =   2   '), { a: "x", b: 1, c: 2 });
  });
  it("a table header with dots and quotes, and a key that repeats is refused", () => {
    assert.deepEqual(parseToml('[a."b c".d]\nk = 1'), { a: { "b c": { d: { k: 1 } } } });
    refuses("a = 1\na = 2");
  });
  it("a line that is not a key and a value is refused", () => {
    refuses("just words");
    refuses("= 1");
  });
});

describe("more exact edges of the reader", () => {
  it("false is false, and true is true (not the other way round, not text)", () => {
    assert.deepEqual(parseToml("a = false\nb = true"), { a: false, b: true });
    assert.deepEqual(parseToml("a = [false, true]"), { a: [false, true] });
  });
  it("nested arrays over several lines, with a closing bracket inside a string and an escaped quote inside a string", () => {
    assert.deepEqual(parseToml('a = [\n  [1,\n   2],\n  ["x]y", "q\\"z"],\n  [3]\n]\nb = 9'), { a: [[1, 2], ["x]y", 'q"z'], [3]], b: 9 });
  });
  it("a unicode escape takes four digits and no more: the characters after it stay", () => {
    assert.deepEqual(parseToml('a = "\\u0041BCD"'), { a: "ABCD" });
    assert.deepEqual(parseToml('a = "\\u00e9\\u00e9"'), { a: "éé" });
  });
  it("one space, many spaces and a tab-free line: a comma with spaces around it", () => {
    assert.deepEqual(parseToml("a = [ 1 , 2 ,3 ,  4 ]"), { a: [1, 2, 3, 4] });
    assert.deepEqual(parseToml('a = [ "x"  ,"y" ]'), { a: ["x", "y"] });
  });
  it("an escaped quote and a backslash before the end of a string do not end it early", () => {
    assert.deepEqual(parseToml('a = "ends with a backslash \\\\"\nb = "x"'), { a: "ends with a backslash \\", b: "x" });
  });
  it("a line that continues an array in the middle of a string that holds a bracket does not confuse the lines", () => {
    assert.deepEqual(parseToml('a = ["[", "]",\n "{", "}"]'), { a: ["[", "]", "{", "}"] });
  });
});
