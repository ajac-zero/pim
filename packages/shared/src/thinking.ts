/**
 * The reasoning effort ("thinking level") a person can choose for a chat. A model takes some of these natively, which pi-ai's catalog says (`getSupportedThinkingLevels`); the
 * server sends the web app that list for each model it offers, and the chat keeps the person's choice. These are the names, in order from least to most effort.
 */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const isThinkingLevel = (value: unknown): value is ThinkingLevel => THINKING_LEVELS.includes(value as ThinkingLevel);

/** What a chat thinks at until its person chooses another: Pim's own default, so that a reasoning model reasons a little before it answers. */
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "low";

/**
 * The level a chat thinks at on a model that takes `levels`: the one its person chose when the model takes it, else the default level, or the nearest the model takes
 * (the first at or above it, else the one just below), as pi-ai moves a level the model lacks. Undefined for a model with none to choose from.
 */
export function thinkingLevelFor(levels: readonly string[], chosen: string | null | undefined): ThinkingLevel | undefined {
	if (levels.length === 0) return undefined;
	if (isThinkingLevel(chosen) && levels.includes(chosen)) return chosen;
	const start = THINKING_LEVELS.indexOf(DEFAULT_THINKING_LEVEL);
	const above = THINKING_LEVELS.slice(start).find((level) => levels.includes(level));
	return above ?? THINKING_LEVELS.slice(0, start).reverse().find((level) => levels.includes(level));
}
