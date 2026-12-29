/**
 * The run watchdog, as the PostgreSQL Runner (`./runner.ts`) and a conversation family's object (`@pim/worker`) both apply it: a run whose tasks and live document have not
 * changed for `stallMs` is stopped, and the chat says why. A run parked for an approval, a retry or a sleep is not stalled.
 */
import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { type Conversation, type ConversationId, type Harness, LiveDoc } from "@earendil-works/pi-durable";
import { sleepUntil } from "./quiescence.ts";

export const DEFAULT_STALL_MS = 600_000;
export const DEFAULT_ABORT_GRACE_MS = 10_000;

/** What one owner of a partition has seen of its running work. A new owner starts over. */
export class RunWatch {
	#watch: { fingerprint: string; since: number } | undefined;
	#watchedAt = 0;

	/** 0 turns the watchdog off. */
	constructor(readonly stallMs: number) {}

	/** The conversations whose runs have made no progress for `stallMs`, and since when. It looks at most every `stallMs / 4`, and at least every 5 s. */
	async check(harness: Harness, context: Context, now: number): Promise<{ readonly conversationIds: number[]; readonly since: number } | undefined> {
		const { stallMs } = this;
		if (stallMs <= 0 || now - this.#watchedAt < Math.min(stallMs / 4, 5_000)) return;
		this.#watchedAt = now;
		const inspection = await harness.inspect(context);
		const running = inspection.tasks.filter((t) => ["running", "pending", "completing"].includes(t.state.kind) && !((sleepUntil(t.record.state.checkpoint) ?? 0) > now));
		if (running.length === 0) {
			this.#watch = undefined;
			return;
		}
		const conversationIds = [...new Set(running.map((t) => t.record.conversationId as number))].sort((a, b) => a - b);
		const parts: unknown[] = running.map((t) => [t.record.id, t.state.kind]);
		for (const id of conversationIds) parts.push(await harness.snapshot(LiveDoc, id as ConversationId, context));
		const fingerprint = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
		if (this.#watch?.fingerprint !== fingerprint) {
			this.#watch = { fingerprint, since: now };
			return;
		}
		const { since } = this.#watch;
		if (now - since < stallMs) return;
		this.#watch = undefined;
		return { conversationIds, since };
	}
}

/** Whether `work` settled within `ms`. Work that did not is left to itself. */
export async function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const settled = await Promise.race([work.then(() => true), new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms)))]);
	clearTimeout(timer);
	return settled;
}

/** Abort a conversation's run and wait for it to end, but for no longer than `graceMs`: false when the run ignored the abort. */
export function abortWithin(conversation: Conversation, context: Context, graceMs: number): Promise<boolean> {
	const aborted = conversation.abort(context);
	aborted.catch(() => {});
	return settledWithin(aborted, graceMs);
}

/**
 * How a person learns why their chat stopped: an error answer, which the model's context leaves out as it does any failed request. The key names the stall, so the note is
 * written once, whoever writes it.
 */
export function stallNote(conversationId: number, since: number, stallMs: number, at: number): { readonly key: string; readonly entry: { readonly kind: "pi.assistant"; readonly model: readonly unknown[] } } {
	const message = {
		role: "assistant",
		content: [],
		api: "pim",
		provider: "pim",
		model: "watchdog",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "error",
		errorMessage: `Pim stopped this turn: nothing had happened in it for ${stallMs >= 60_000 ? `${Math.round(stallMs / 60_000)} minutes` : `${Math.round(stallMs / 1000)} seconds`}, so a tool or the model was stuck. Send your message again to retry.`,
		timestamp: at,
	};
	return { key: `stalled:${conversationId}:${since}`, entry: { kind: "pi.assistant", model: [message] } };
}
