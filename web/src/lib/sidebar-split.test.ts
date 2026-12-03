import { expect, it } from "vitest";
import {
  clampRatio,
  DEFAULT_RATIO,
  ratioAt,
  ratioBounds,
  SECTION_MIN,
  validRatio,
} from "~/lib/sidebar-split";

it("accepts only a ratio that leaves both sections some height", () => {
  expect(validRatio(0.3)).toBe(0.3);
  for (const bad of [0, 1, -0.2, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(validRatio(bad)).toBeNull();
  }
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
  expect(ratioAt(10, 0)).toBe(DEFAULT_RATIO);
});
