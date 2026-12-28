import { DurableObject } from "cloudflare:workers";
import { type FamilyBatch, SinkContractError, parseFamilyBatch } from "@pim/live/sink/contract";
import { type ApplyResult, type BeginRebuildResult, type CommitResult, SearchSink, type SealResult, type SearchResult, type SinkStorage, type StageResult } from "@pim/live/sink/search-sink";
import type { WorkerEnv } from "../env.ts";
import type { ExportHealth } from "../sink/exporter.ts";

const PREFIX = "search:";
const ERASED = "erased";
/** What anything asked of an erased owner's index answers. */
const GONE = { status: "rejected", reason: "owner_mismatch", detail: "The owner's account was erased" } as const;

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
 * principal, and `search` takes the guard that decides what may be shown (the `/api/search` route and the search queue's
 * consumer). It also keeps what each of the owner's conversation families last reported of its export, so a search can say
 * how complete it is. Once the owner's account is erased it holds nothing and takes nothing, whatever is still in flight.
 *
 * What a rebuild or a chat's delete leaves behind is reclaimed one bounded step per alarm, so requests are served in
 * between and a step that is cut short is done again.
 */
export class UserIndexDO extends DurableObject<WorkerEnv> {
	readonly #sink: SearchSink;
	#erased = false;

	constructor(ctx: WorkerDOState, env: WorkerEnv) {
		super(ctx, env);
		const name = ctx.id?.name;
		// A name of another shape is nobody's: no owner's id is empty.
		const ownerId = name?.startsWith(PREFIX) ? name.slice(PREFIX.length) : "";
		this.#sink = new SearchSink(ctx.storage as unknown as SinkStorage, name === undefined ? {} : { ownerId });
		// Should an alarm ever be lost, the next wake arms another.
		ctx.blockConcurrencyWhile(async () => {
			this.#erased = (await ctx.storage.get<boolean>(ERASED)) === true;
			await this.#scheduleReclaim();
		}).catch(() => undefined);
	}

	async alarm(): Promise<void> {
		if (this.#erased) return;
		this.#sink.reclaim();
		await this.#scheduleReclaim();
	}

	/** Arms the next step, unless an alarm still ahead will. A reported time that has come may be a dropped one, so it is replaced. */
	async #scheduleReclaim(): Promise<void> {
		if (this.#erased || !this.#sink.reclaimPending()) return;
		const armed = await this.ctx.storage.getAlarm();
		const now = Date.now();
		if (armed === null || armed <= now) await this.ctx.storage.setAlarm(now + RECLAIM_DELAY_MS);
	}

	/** A delivered batch can delete a chat or abandon another family's rebuild, so it too may leave rows to reclaim. */
	async apply(...args: Parameters<SearchSink["apply"]>): Promise<ApplyResult> {
		if (this.#erased) return { ...GONE, delivery: "set_aside" };
		const result = this.#sink.apply(...args);
		await this.#scheduleReclaim();
		return result;
	}
	async search(...args: Parameters<SearchSink["search"]>): Promise<SearchResult> {
		return this.#erased ? GONE : this.#sink.search(...args);
	}
	async beginRebuild(...args: Parameters<SearchSink["beginRebuild"]>): Promise<BeginRebuildResult> {
		if (this.#erased) return GONE;
		const result = this.#sink.beginRebuild(...args);
		await this.#scheduleReclaim();
		return result;
	}
	async stageSnapshot(...args: Parameters<SearchSink["stageSnapshot"]>): Promise<StageResult> {
		return this.#erased ? GONE : this.#sink.stageSnapshot(...args);
	}
	async sealRebuild(...args: Parameters<SearchSink["sealRebuild"]>): Promise<SealResult> {
		return this.#erased ? GONE : this.#sink.sealRebuild(...args);
	}
	async commitRebuild(...args: Parameters<SearchSink["commitRebuild"]>): Promise<CommitResult> {
		if (this.#erased) return GONE;
		const result = this.#sink.commitRebuild(...args);
		await this.#scheduleReclaim();
		return result;
	}

	/** Takes what a family says of its export. */
	async reportFamily(ownerId: string, familyId: string, status: ExportHealth["status"]): Promise<void> {
		this.#own(ownerId);
		if (this.#erased) return;
		this.#families();
		this.#sql.exec("INSERT INTO pim_search_families (family_id, status) VALUES (?, ?) ON CONFLICT (family_id) DO UPDATE SET status = excluded.status", familyId, status);
	}

	/** What each family last reported. */
	async familyStatuses(ownerId: string): Promise<{ familyId: string; status: ExportHealth["status"] }[]> {
		this.#own(ownerId);
		if (this.#erased) return [];
		this.#families();
		return this.#sql.exec<{ familyId: string; status: ExportHealth["status"] }>("SELECT family_id AS familyId, status FROM pim_search_families").toArray();
	}

	/** The owner's account is erased: everything here goes, and nothing is taken again. */
	async erase(ownerId: string): Promise<void> {
		this.#own(ownerId);
		this.#erased = true;
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
		await this.ctx.storage.put(ERASED, true);
	}

	get #sql(): SqlStorage {
		return (this.ctx.storage as unknown as { sql: SqlStorage }).sql;
	}

	#families(): void {
		this.#sql.exec("CREATE TABLE IF NOT EXISTS pim_search_families (family_id TEXT PRIMARY KEY, status TEXT NOT NULL)");
	}

	#own(ownerId: string): void {
		const name = this.ctx.id?.name;
		if (name !== undefined && name !== userIndexName(ownerId)) throw new Error("This index is another owner's");
	}
}

type Method = "apply" | "search" | "beginRebuild" | "stageSnapshot" | "sealRebuild" | "commitRebuild";

/** `UserIndexDO` as its caller sees it over RPC. */
export type UserIndexStub = { [K in Method]: (...args: Parameters<SearchSink[K]>) => Promise<Awaited<ReturnType<SearchSink[K]>>> };

/** What the Worker's own code asks of the object beside the index. */
export type UserIndexOwnerStub = UserIndexStub & Pick<UserIndexDO, "reportFamily" | "familyStatuses" | "erase">;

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
