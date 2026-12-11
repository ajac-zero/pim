/**
 * Whether a chat's prompt cache is probably still warm, and what a cold one costs. Providers don't say whether a prefix is still cached, so this estimates from the time since the
 * chat's model last answered and how long that provider keeps a prefix: a request after that misses the cache and pays cache-write rates for the prefix it writes again.
 */

export type CacheFamily = "anthropic" | "gemini" | "openai" | "other";
export type CacheState = "warm" | "cooling" | "cold";

/** Minutes after the last call that the cache is warm until, and that it is cooling until; after that it is cold. */
const MINUTES: Record<CacheFamily, { warm: number; cold: number }> = {
  anthropic: { warm: 4, cold: 5 },
  gemini: { warm: 3, cold: 5 },
  openai: { warm: 5, cold: 10 },
  other: { warm: 4, cold: 5 },
};

/** A chat whose next message would re-read this much, in dollars, is worth compacting first when its cache is cold. */
export const MEANINGFUL_COLD_COST = 0.25;
/** Or this much context, when the model's price isn't known. */
export const MEANINGFUL_COLD_TOKENS = 100_000;
/** A cold miss cheaper than this is not worth saying. */
export const SHOWN_COLD_COST = 0.05;

/** The provider family of a model, from its id (which a gateway may prefix with the provider) and then the provider's own name. */
export function cacheFamily(provider: string, model: string): CacheFamily {
  const families: [CacheFamily, RegExp][] = [
    ["anthropic", /claude|anthropic/],
    ["gemini", /gemini|google|vertex/],
    ["openai", /(^|[/-])(gpt|o[134])(\b|-)|openai/],
  ];
  for (const text of [model.toLowerCase(), provider.toLowerCase()])
    for (const [family, pattern] of families)
      if (pattern.test(text)) return family;
  return "other";
}

/**
 * The cache's state `ageMs` after the chat's model last answered. Gemini's implicit caching is the least predictable, so its answers are estimates (`likely`): a warm one is
 * "likely warm" and a cold one "likely cold".
 */
export function cacheWarmth(
  provider: string,
  model: string,
  ageMs: number,
): { state: CacheState; likely: boolean } {
  const family = cacheFamily(provider, model);
  const minutes = Math.max(0, ageMs) / 60_000;
  const { warm, cold } = MINUTES[family];
  const state = minutes < warm ? "warm" : minutes <= cold ? "cooling" : "cold";
  return { state, likely: family === "gemini" && state !== "cooling" };
}

/** What the next message would cost over its cached price if the whole context had to be read again, in dollars; null when the price or the size is unknown. */
export function coldMissCost(
  contextTokens: number | undefined,
  inputPricePerM: number | null | undefined,
): number | null {
  if (contextTokens === undefined || !inputPricePerM) return null;
  return (contextTokens / 1_000_000) * inputPricePerM;
}

/** Whether a cold cache makes compacting worth pointing out: a re-read that costs real money, or one so large that it does. */
export function compactWouldSave(
  state: CacheState,
  contextTokens: number | undefined,
  cost: number | null,
): boolean {
  return (
    state === "cold" &&
    ((cost !== null && cost >= MEANINGFUL_COLD_COST) ||
      (contextTokens !== undefined && contextTokens >= MEANINGFUL_COLD_TOKENS))
  );
}
