import { expect, it } from "vitest";
import {
  cacheFamily,
  cacheWarmth,
  coldMissCost,
  compactWouldSave,
} from "~/lib/cache-warmth";

const min = (n: number) => n * 60_000;

it.each([
  // Anthropic: warm under 4 minutes, cooling through 5, then cold.
  ["anthropic", "claude-sonnet-5-5", 3.9, "warm", false],
  ["anthropic", "claude-sonnet-5-5", 4, "cooling", false],
  ["anthropic", "claude-sonnet-5-5", 5, "cooling", false],
  ["anthropic", "claude-sonnet-5-5", 5.1, "cold", false],
  // Gemini: the same shape on 3 and 5, and its warm and cold are only likely.
  ["google", "gemini-4-neon", 2.9, "warm", true],
  ["google", "gemini-4-neon", 3, "cooling", false],
  ["google", "gemini-4-neon", 5, "cooling", false],
  ["google", "gemini-4-neon", 5.1, "cold", true],
  // OpenAI keeps a prefix longer: 5 and 10.
  ["openai", "gpt-6.1-sol", 4.9, "warm", false],
  ["openai", "gpt-6.1-sol", 5, "cooling", false],
  ["openai", "gpt-6.1-sol", 10, "cooling", false],
  ["openai", "gpt-6.1-sol", 10.1, "cold", false],
  // Anything else is judged as Anthropic's are.
  ["own:x", "deepseek-v4-pro", 4, "cooling", false],
  ["own:x", "deepseek-v4-pro", 6, "cold", false],
])(
  "%s %s after %d minutes is %s",
  (provider, model, minutes, state, likely) => {
    expect(cacheWarmth(provider, model, min(minutes))).toEqual({
      state,
      likely,
    });
  },
);

it("finds a model's family by its id before its provider, so a gateway's models keep theirs", () => {
  expect(cacheFamily("gateway", "claude-opus-5-5")).toBe("anthropic");
  expect(cacheFamily("gateway", "anthropic/claude-haiku-5-5")).toBe(
    "anthropic",
  );
  expect(cacheFamily("own:ai-gateway", "gemini-3.8-flash")).toBe("gemini");
  expect(cacheFamily("vertex", "some-model")).toBe("gemini");
  for (const id of ["gpt-5.5", "o3", "o4-mini", "openai/gpt-6-luna"])
    expect(cacheFamily("gateway", id)).toBe("openai");
  expect(cacheFamily("openai", "custom")).toBe("openai");
  // "o" in other names is not an o-series model.
  expect(cacheFamily("own:x", "llama-3-70b")).toBe("other");
  expect(cacheFamily("own:x", "kimi-k3")).toBe("other");
});

it("prices a cold miss as the context's tokens at the model's input price, or says it does not know", () => {
  expect(coldMissCost(450_000, 3)).toBeCloseTo(1.35, 9);
  expect(coldMissCost(100_000, 0.5)).toBeCloseTo(0.05, 9);
  expect(coldMissCost(450_000, null)).toBeNull();
  expect(coldMissCost(450_000, 0)).toBeNull();
  expect(coldMissCost(undefined, 3)).toBeNull();
});

it("points to compacting only for a cold cache with a meaningful re-read, by price or, with none, by size", () => {
  expect(compactWouldSave("cold", 90_000, 0.25)).toBe(true);
  expect(compactWouldSave("cold", 90_000, 0.24)).toBe(false);
  expect(compactWouldSave("cold", 100_000, null)).toBe(true);
  expect(compactWouldSave("cold", 99_999, null)).toBe(false);
  // A cheap model's big context is large but costs little; the size alone still counts, as the rule says.
  expect(compactWouldSave("cold", 150_000, 0.01)).toBe(true);
  for (const state of ["warm", "cooling"] as const)
    expect(compactWouldSave(state, 500_000, 5)).toBe(false);
});
