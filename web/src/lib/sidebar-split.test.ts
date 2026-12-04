import { expect, it } from "vitest";
import {
  clampRatio,
  parseWeights,
  ratioAt,
  ratioBounds,
  resizePair,
  resolveWeights,
  SECTION_MIN,
} from "~/lib/sidebar-split";

it("keeps only the weights a section can have", () => {
  expect(parseWeights('{"folders":0.4,"chats":0.6}')).toEqual({
    folders: 0.4,
    chats: 0.6,
  });
  expect(
    parseWeights('{"folders":0,"chats":-1,"terminal":"1","x":null}'),
  ).toEqual({});
  for (const bad of [null, "", "nope", "[1]", "3", "null"]) {
    expect(Object.keys(parseWeights(bad))).toEqual([]);
  }
});

it("weighs an open section nobody sized as the others weigh on average, and is no choice until one is sized", () => {
  expect(resolveWeights(["a", "b"], {})).toBeNull();
  // Collapsed sections' weights don't count.
  expect(resolveWeights(["a", "c"], { b: 0.9 })).toBeNull();
  expect(resolveWeights(["a", "b", "c"], { a: 0.2, c: 0.6 })).toEqual([
    0.2, 0.4, 0.6,
  ]);
});

it("moves weight between two sections only, and stores weights that add up to one", () => {
  // Giving the lower of two sections half of what they weigh together.
  expect(resizePair([0.2, 0.2, 0.6], 0, 1, 0.5)).toEqual([0.2, 0.2, 0.6]);
  expect(resizePair([0.2, 0.2, 0.6], 0, 1, 0.75)).toEqual([0.1, 0.3, 0.6]);
  // Pixels work as weights too: the third keeps its proportion, scaled down to the total.
  expect(resizePair([100, 100, 200], 1, 2, 0.5)).toEqual([0.25, 0.375, 0.375]);
});

it("keeps each section at its minimum height, whichever way the divider is pushed", () => {
  const total = 600;
  expect(ratioBounds(total)).toEqual({
    min: SECTION_MIN / total,
    max: 1 - SECTION_MIN / total,
  });
  expect(clampRatio(0, total) * total).toBeCloseTo(SECTION_MIN, 0);
  expect(clampRatio(1, total) * total).toBeCloseTo(total - SECTION_MIN, 0);
  expect(clampRatio(0.25, total)).toBe(0.25);
});

it("halves a height too short for two minimums, and follows a divider dragged to a position", () => {
  expect(clampRatio(0.9, 100)).toBe(0.5);
  expect(clampRatio(0.1, 100)).toBe(0.5);
  expect(ratioAt(240, 600)).toBe(0.4);
  expect(ratioAt(5, 600)).toBe(clampRatio(0, 600));
  expect(ratioAt(10_000, 600)).toBe(clampRatio(1, 600));
  expect(ratioAt(10, 0)).toBe(0.5);
});
