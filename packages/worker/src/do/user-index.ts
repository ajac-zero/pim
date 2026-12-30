import { DurableObject } from "cloudflare:workers";
import { type FamilyBatch, SinkContractError, parseFamilyBatch } from "@pim/live/sink/contract";
import { type ApplyResult, SearchSink, type SinkStorage } from "@pim/live/sink/search-sink";
import type { WorkerEnv } from "../env.ts";

const PREFIX = "search:";

/**
 * How far ahead a cleanup alarm is set. It must not be the time of the alarm that is running: workerd drops that rearm,
 * and `getAlarm` goes on reporting it though nothing will fire.
 */
const RECLAIM_DELAY_MS = 10;

/** The one object that holds an owner's search index (`search:<ownerId>`). */
export const userIndexName = (ownerId: string): string => `${PREFIX}${ownerId}`;

/**
 * One owner's search read model (`@pim/live/sink/search-sink`) in a SQLite-backed Durable Object. The object belongs to
 * the owner its name says, or else to the first one written to it; that is stored, and every call naming another is
 * refused.
 *
 * It is reached only by RPC from trusted code and has no `fetch`: whoever calls passes the owner of an authenticated
 * principal, and `search` takes the guard that decides what may be shown. No binding or route leads here yet.
 *
 * What a rebuild or a chat's delete leaves behind is reclaimed one bounded step per alarm, so requests are served in
 * between and a step that is cut short is done again.
 */
export class UserIndexDO extends DurableObject<WorkerEnv> {
	readonly #sink: SearchSink;

	constructor(ctx: WorkerDOState, env: WorkerEnv) {
		super(ctx, env);
		const name = ctx.id?.name;
		// A name of another shape is nobody's: no owner's id is empty.
		const ownerId = name?.startsWith(PREFIX) ? name.slice(PREFIX.length) : "";
		this.#sink = new SearchSink(ctx.storage as unknown as SinkStorage, name === undefined ? {} : { ownerId });
		// Should an alarm ever be lost, the next wake arms another.
		ctx.blockConcurrencyWhile(() => this.#scheduleReclaim()).catch(() => undefined);
	}

	async alarm(): Promise<void> {
		this.#sink.reclaim();
		await this.#scheduleReclaim();
	}

	/** Arms the next step, unless an alarm still ahead will. A reported time that has come may be a dropped one, so it is replaced. */
	async #scheduleReclaim(): Promise<void> {
		if (!this.#sink.reclaimPending()) return;
		const armed = await this.ctx.storage.getAlarm();
		const now = Date.now();
		if (armed === null || armed <= now) await this.ctx.storage.setAlarm(now + RECLAIM_DELAY_MS);
	}

	/** A delivered batch can delete a chat or abandon another family's rebuild, so it too may leave rows to reclaim. */
	async apply(...args: Parameters<SearchSink["apply"]>) {
		const result = this.#sink.apply(...args);
		await this.#scheduleReclaim();
		return result;
	}
	search(...args: Parameters<SearchSink["search"]>) {
		return this.#sink.search(...args);
	}
	async beginRebuild(...args: Parameters<SearchSink["beginRebuild"]>) {
		const result = this.#sink.beginRebuild(...args);
		await this.#scheduleReclaim();
		return result;
	}
	stageSnapshot(...args: Parameters<SearchSink["stageSnapshot"]>) {
		return this.#sink.stageSnapshot(...args);
	}
	sealRebuild(...args: Parameters<SearchSink["sealRebuild"]>) {
		return this.#sink.sealRebuild(...args);
	}
	async commitRebuild(...args: Parameters<SearchSink["commitRebuild"]>) {
		const result = this.#sink.commitRebuild(...args);
		await this.#scheduleReclaim();
		return result;
	}
}

type Method = "apply" | "search" | "beginRebuild" | "stageSnapshot" | "sealRebuild" | "commitRebuild";

/** `UserIndexDO` as its caller sees it over RPC. */
export type UserIndexStub = { [K in Method]: (...args: Parameters<SearchSink[K]>) => Promise<Awaited<ReturnType<SearchSink[K]>>> };

export interface UserIndexNamespace {
	getByName(name: string): UserIndexStub;
}

/**
 * The transport's consumer: delivers one batch to its owner's index, and says by `delivery` what to do with the message
 * (`ApplyResult`). Only `ack` may remove it. A `retry` must not count towards a limit that drops or dead-letters it: a
 * rebuild can hold a batch `staged` for as long as it runs. A failure to reach the object is thrown, and is a retry too.
 * Malformed input never creates an object.
 */
export async function consumeFamilyBatch(index: UserIndexNamespace, message: unknown): Promise<ApplyResult> {
	let batch: FamilyBatch;
	try {
		batch = parseFamilyBatch(message);
	} catch (error) {
		if (error instanceof SinkContractError) return { status: "rejected", reason: "invalid", detail: error.message, delivery: "set_aside" };
		throw error;
	}
	return index.getByName(userIndexName(batch.ownerId)).apply(batch);
}
