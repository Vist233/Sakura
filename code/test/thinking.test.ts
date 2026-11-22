import assert from "node:assert/strict";
import { it } from "node:test";
import { STANDARD_THINKING_LEVELS, THINKING_LEVELS } from "../src/framework.ts";
import type { ThinkingLevel } from "../src/framework.ts";
import { resolveThinkingLevel } from "../src/thinking.ts";

const UP_TO_HIGH = STANDARD_THINKING_LEVELS;
const ALL = THINKING_LEVELS;
const NO_OFF: ThinkingLevel[] = ["low", "medium", "high"];
const NO_LOW: ThinkingLevel[] = ["off", "medium", "high", "max"];

it("keeps a level the model offers, and defaults to medium", () => {
  for (const level of ALL) assert.equal(resolveThinkingLevel(ALL, level), level);
  assert.equal(resolveThinkingLevel(UP_TO_HIGH, undefined), "medium");
  assert.equal(resolveThinkingLevel(["off", "high"], undefined), "off");
});

it("takes the nearest level above one the model lacks, else the model's highest", () => {
  const cases: Array<[readonly ThinkingLevel[], ThinkingLevel, ThinkingLevel]> = [
    [UP_TO_HIGH, "xhigh", "high"],
    [UP_TO_HIGH, "max", "high"],
    [NO_LOW, "low", "medium"],
    [NO_LOW, "xhigh", "max"],
    [NO_OFF, "off", "low"],
    [["off", "high"], "low", "high"],
  ];
  for (const [levels, wanted, expected] of cases) assert.equal(resolveThinkingLevel(levels, wanted), expected, `${wanted} on ${levels.join(",")}`);
});

it("a model without levels gets none, whatever was asked", () => {
  for (const level of [undefined, ...ALL]) assert.equal(resolveThinkingLevel([], level), undefined);
});
