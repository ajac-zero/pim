// The model a coding thread runs on. Every harness is started with one named explicitly, so no thread silently runs on whatever its harness or the deployment would pick.
import { ForgeError } from "./errors";

/** The reasoning levels pi-durable takes; the same words as an Amp or other harness's effort, where they are meant for a model that reasons. */
export const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/**
 * A thread's model as it is stored: the provider the model is of (an `own:` or `shared:` provider of the space for Pi, the vendor for a CLI or Amp) and the model's id; `thinking` (Pi) or `effort` (Amp)
 * is how hard it reasons, when the person says.
 */
export type CodingProfile = { providerId: string; model: string; thinking?: string; effort?: string };

const MAX = 200;

/** The thinking level a profile asks for, when it names one that pi-durable knows. */
export function thinkingLevelOf(profile: { thinking?: unknown; effort?: unknown } | null | undefined): ThinkingLevel | null {
	for (const asked of [profile?.thinking, profile?.effort]) {
		const level = typeof asked === "string" ? asked.trim().toLowerCase() : "";
		if ((THINKING_LEVELS as readonly string[]).includes(level)) return level as ThinkingLevel;
	}
	return null;
}

/**
 * The profile a start must carry, in the shape the thread stores: both a provider (`providerId`, or `provider` as the tools spell it) and a model, as non-empty words. A missing or half-given one is
 * refused with what is missing, never filled in with a default.
 */
export function codingProfile(input: unknown): CodingProfile {
	if (input === undefined || input === null) throw new ForgeError("invalid", "A coding thread needs a model: profile is required, as { providerId, model }");
	if (typeof input !== "object" || Array.isArray(input)) throw new ForgeError("invalid", "profile must be an object with a providerId and a model");
	const p = input as Record<string, unknown>;
	const word = (value: unknown) => (typeof value === "string" ? value.trim() : "");
	const providerId = word(p.providerId) || word(p.provider);
	const model = word(p.model);
	if (!providerId) throw new ForgeError("invalid", "profile.providerId is required: the provider the model is of");
	if (!model) throw new ForgeError("invalid", "profile.model is required: the model the thread runs on");
	if (providerId.length > MAX || model.length > MAX) throw new ForgeError("invalid", `profile.providerId and profile.model must be at most ${MAX} characters`);
	const extra: { thinking?: string; effort?: string } = {};
	for (const field of ["thinking", "effort"] as const) {
		const value = p[field];
		if (value === undefined || value === null) continue;
		if (typeof value !== "string" || value.trim().length > 50) throw new ForgeError("invalid", `profile.${field} must be a short word such as low, medium or high`);
		if (value.trim()) extra[field] = value.trim();
	}
	return { providerId, model, ...extra };
}
