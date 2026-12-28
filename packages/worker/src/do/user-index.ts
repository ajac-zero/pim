import { DurableObject } from "cloudflare:workers";
import { type FamilyBatch, SinkContractError, parseFamilyBatch } from "@pim/live/sink/contract";
import { type ApplyResult, SearchSink, type SinkStorage } from "@pim/live/sink/search-sink";
import type { WorkerEnv } from "../env.ts";

const PREFIX = "search:";

/** The one object that holds an owner's search index (`search:<ownerId>`). */
export const userIndexName = (ownerId: string): string => `${PREFIX}${ownerId}`;

/**
 * One owner's search read model (`@pim/live/sink/search-sink`) in a SQLite-backed Durable Object. The object belongs to
 * the owner its name says, or else to the first one written to it; that is stored, and every call naming another is
 * refused.
 *
 * It is reached only by RPC from trusted code and has no `fetch`: whoever calls passes the owner of an authenticated
 * principal, and `search` takes the guard that decides what may be shown. No binding or route leads here yet.
 */
export class UserIndexDO extends DurableObject<WorkerEnv> {
	readonly #sink: SearchSink;

	constructor(ctx: WorkerDOState, env: WorkerEnv) {
		super(ctx, env);
		const name = ctx.id?.name;
		// A name of another shape is nobody's: no owner's id is empty.
		const ownerId = name?.startsWith(PREFIX) ? name.slice(PREFIX.length) : "";
		this.#sink = new SearchSink(ctx.storage as unknown as SinkStorage, name === undefined ? {} : { ownerId });
	}

	apply(...args: Parameters<SearchSink["apply"]>) {
		return this.#sink.apply(...args);
	}
	search(...args: Parameters<SearchSink["search"]>) {
		return this.#sink.search(...args);
	}
	beginRebuild(...args: Parameters<SearchSink["beginRebuild"]>) {
		return this.#sink.beginRebuild(...args);
	}
	stageSnapshot(...args: Parameters<SearchSink["stageSnapshot"]>) {
		return this.#sink.stageSnapshot(...args);
	}
	sealRebuild(...args: Parameters<SearchSink["sealRebuild"]>) {
		return this.#sink.sealRebuild(...args);
	}
	commitRebuild(...args: Parameters<SearchSink["commitRebuild"]>) {
		return this.#sink.commitRebuild(...args);
	}
}

type Method = "apply" | "search" | "beginRebuild" | "stageSnapshot" | "sealRebuild" | "commitRebuild";

/** `UserIndexDO` as its caller sees it over RPC. */
export type UserIndexStub = { [K in Method]: (...args: Parameters<SearchSink[K]>) => Promise<Awaited<ReturnType<SearchSink[K]>>> };

export interface UserIndexNamespace {
	getByName(name: string): UserIndexStub;
}

/**
 * The transport's consumer: delivers one batch to its owner's index. `applied`, `staged` and `duplicate` are to be
 * acknowledged; a `gap` retried once the batches from `replayFrom` are sent; a `rejected` one set aside, since sending it
 * again cannot help. A failure to reach the object is thrown, and worth retrying. Malformed input never creates an object.
 */
export async function consumeFamilyBatch(index: UserIndexNamespace, message: unknown): Promise<ApplyResult> {
	let batch: FamilyBatch;
	try {
		batch = parseFamilyBatch(message);
	} catch (error) {
		if (error instanceof SinkContractError) return { status: "rejected", reason: "invalid", detail: error.message };
		throw error;
	}
	return index.getByName(userIndexName(batch.ownerId)).apply(batch);
}
