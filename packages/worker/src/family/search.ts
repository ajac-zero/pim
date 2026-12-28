/**
 * What a conversation family's Durable Object does for its owner's search, beside running the agent: it tells the exporter
 * what the application says of the family's chats, carries the exporter's rounds, and reports how complete the family is
 * to the owner's index. Everything here may fail or be late without the chat noticing: it reads only the object's SQLite
 * and PostgreSQL, keeps what is owed in SQLite, and says by `deadline` when the object's alarm should try again.
 *
 * Without the `USER_INDEX` and `SEARCH_QUEUE` bindings nothing is exported. A chat's deletion is still learned, so its
 * run is stopped.
 */
import type { App } from "@pim/app/app";
import { type DurableSqliteStorage, rows, type SqlValue } from "@pim/runtime/sqlite-db";
import { type UserIndexOwnerStub, userIndexName } from "../do/user-index.ts";
import type { WorkerEnv } from "../env.ts";
import { runtimeOf } from "../runtime.ts";
import { type ChatMetadata, type ExportHealth, FamilySearchExporter } from "../sink/exporter.ts";
import type { MessageRef } from "../sink/family-truth.ts";
import type { DeliveryReport, SearchQueueMessage } from "../sink/transport.ts";
import type { FamilyScope } from "./store.ts";

const SCHEMA = [
	// Chats the application changed that have not been read again. A change while one is read gives it a new generation.
	"CREATE TABLE IF NOT EXISTS pim_host_changed (public_chat_id TEXT PRIMARY KEY, generation INTEGER NOT NULL)",
	"CREATE TABLE IF NOT EXISTS pim_host_deleted (public_chat_id TEXT PRIMARY KEY)",
	// The status the owner's index last took.
	"CREATE TABLE IF NOT EXISTS pim_host_search (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), reported TEXT)",
	"INSERT INTO pim_host_search (singleton, reported) VALUES (1, NULL) ON CONFLICT DO NOTHING",
];

/** Chats read from PostgreSQL in one round. */
const CHATS = 100;
const MAX_HOLD_MS = 5 * 60_000;

const backoff = (failures: number) => Date.now() + Math.min(MAX_HOLD_MS, 1_000 * 2 ** Math.min(failures, 20));
/** Only the error's name: its message may quote what a chat says. */
const report = (problem: string, error: unknown) => console.error("family search", problem, (error as Error)?.name);

type ChatRecord = {
	id: string;
	title: string | null;
	agent_id: string | null;
	temporary: boolean;
	archived: boolean;
	deleted: boolean;
	updated_at: Date;
	version: string | null;
};

export type FamilySearchHooks = {
	/** The application no longer has this chat. Called once for each, until it succeeds. */
	deleted(publicChatId: string): Promise<void>;
};

export class FamilySearch {
	readonly #env: WorkerEnv;
	readonly #db: DurableSqliteStorage;
	readonly #scope: () => FamilyScope | undefined;
	readonly #hooks: FamilySearchHooks;
	#exporter: FamilySearchExporter | undefined;
	#round: Promise<void> | undefined;
	/** After failures, nothing is tried before these. They die with the isolate, which only means an earlier retry. */
	#readHold = { failures: 0, until: 0 };
	#reportHold = { failures: 0, until: 0 };
	#roundHold = { failures: 0, until: 0 };

	constructor(env: WorkerEnv, storage: DurableSqliteStorage, scope: () => FamilyScope | undefined, hooks: FamilySearchHooks) {
		this.#env = env;
		this.#db = storage;
		this.#scope = scope;
		this.#hooks = hooks;
		for (const statement of SCHEMA) storage.sql.exec(statement);
	}

	get enabled(): boolean {
		return this.#env.USER_INDEX !== undefined && this.#env.SEARCH_QUEUE !== undefined;
	}

	/** The family's exporter, once pi's tables exist. */
	exporter(): FamilySearchExporter | undefined {
		if (this.#exporter || !this.enabled) return this.#exporter;
		const scope = this.#scope();
		if (!scope || this.#rows("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pim_rt_partition'").length === 0) return undefined;
		if (this.#rows("SELECT 1 FROM pim_rt_partition").length === 0) return undefined;
		this.#exporter = FamilySearchExporter.open(this.#db, { ownerId: scope.ownerId, familyId: scope.partitionId });
		return this.#exporter;
	}

	#index(ownerId: string): UserIndexOwnerStub {
		return this.#env.USER_INDEX!.getByName(userIndexName(ownerId)) as unknown as UserIndexOwnerStub;
	}

	/** The application changed these chats: read them again. Stored before this returns. */
	changed(publicChatIds: readonly string[]): void {
		for (const id of publicChatIds) {
			this.#exec("INSERT INTO pim_host_changed (public_chat_id, generation) VALUES (?, 1) ON CONFLICT (public_chat_id) DO UPDATE SET generation = generation + 1", id);
		}
		this.#readHold = { failures: 0, until: 0 };
	}

	isDeleted(publicChatId: string): boolean {
		return this.#rows("SELECT 1 FROM pim_host_deleted WHERE public_chat_id = ?", publicChatId).length > 0;
	}

	/** Says again how complete the family is, for an index that has not heard. */
	forgetReport(): void {
		this.#exec("UPDATE pim_host_search SET reported = NULL");
		this.#reportHold = { failures: 0, until: 0 };
	}

	/** One bounded round: read the changed chats, carry the export on, report. It never throws. One runs at a time. */
	round(): Promise<void> {
		this.#round ??= this.#run().finally(() => {
			this.#round = undefined;
		});
		return this.#round;
	}

	async #run(): Promise<void> {
		const scope = this.#scope();
		if (!scope) return;
		try {
			const exporter = this.exporter();
			// What the source has shown is what may be waiting to be described.
			exporter?.capture();
			await this.#readChats(scope, exporter);
			if (exporter) {
				await exporter.tick({ send: (message: SearchQueueMessage) => this.#env.SEARCH_QUEUE!.send(message), index: this.#index(scope.ownerId) });
				await this.#report(scope, exporter);
			}
			this.#roundHold = { failures: 0, until: 0 };
		} catch (error) {
			report("round", error);
			const failures = this.#roundHold.failures + 1;
			this.#roundHold = { failures, until: backoff(failures) };
		}
	}

	async #readChats(scope: FamilyScope, exporter: FamilySearchExporter | undefined): Promise<void> {
		if (Date.now() < this.#readHold.until) return;
		const changed = new Map(this.#rows<{ public_chat_id: string; generation: number }>("SELECT public_chat_id, generation FROM pim_host_changed ORDER BY public_chat_id LIMIT ?", CHATS).map((row) => [row.public_chat_id, row.generation]));
		const ids = [...new Set([...changed.keys(), ...(exporter?.chatsAwaitingMetadata(CHATS) ?? [])])];
		if (ids.length === 0) return;
		try {
			const found = new Map((await this.#chatRecords(runtimeOf(this.#env).app, scope.ownerId, ids)).map((row) => [row.id, row]));
			for (const id of ids) {
				const row = found.get(id);
				const deleted = !row || row.deleted;
				if (deleted && !this.isDeleted(id)) {
					await this.#hooks.deleted(id);
					this.#exec("INSERT INTO pim_host_deleted (public_chat_id) VALUES (?) ON CONFLICT DO NOTHING", id);
				}
				exporter?.acceptChatMetadata(metadataOf(scope.ownerId, id, row));
				const generation = changed.get(id);
				if (generation !== undefined) this.#exec("DELETE FROM pim_host_changed WHERE public_chat_id = ? AND generation = ?", id, generation);
			}
			this.#readHold = { failures: 0, until: 0 };
		} catch (error) {
			report("chats", error);
			const failures = this.#readHold.failures + 1;
			this.#readHold = { failures, until: backoff(failures) };
		}
	}

	/** What the application holds of these chats now. One statement, so a chat's fields and its version are one moment's. */
	#chatRecords(app: App, ownerId: string, ids: string[]): Promise<ChatRecord[]> {
		return app.db.owner(ownerId, async (tx) =>
			(
				await tx.query<ChatRecord>(
					`SELECT c.public_chat_id::text AS id, c.title, c.agent_id, c.ephemeral_agent IS NOT NULL AS temporary, c.archived_at IS NOT NULL AS archived, c.deleted_at IS NOT NULL AS deleted, c.updated_at,
						(SELECT max(f.owner_seq) FROM pim_app.chat_feed f WHERE f.owner_id = c.owner_id AND f.chat_id = c.public_chat_id) AS version
					 FROM pim_app.conversations c WHERE c.owner_id = $1 AND c.public_chat_id = ANY($2::uuid[])`,
					[ownerId, ids],
				)
			).rows,
		);
	}

	/** How complete the family is, as search would be told it now. */
	health(): (ExportHealth & { changed: number }) | null {
		const exporter = this.exporter();
		if (!exporter) return null;
		const changed = this.#rows<{ n: number }>("SELECT count(*) AS n FROM pim_host_changed")[0]!.n;
		const health = exporter.health();
		return { ...health, status: changed > 0 && health.status === "ok" ? "incomplete" : health.status, changed };
	}

	#unreported(): boolean {
		const health = this.health();
		return health !== null && health.status !== this.#rows<{ reported: string | null }>("SELECT reported FROM pim_host_search")[0]!.reported;
	}

	async #report(scope: FamilyScope, exporter: FamilySearchExporter): Promise<void> {
		if (Date.now() < this.#reportHold.until || !this.#unreported()) return;
		const { status } = this.health()!;
		try {
			await this.#index(scope.ownerId).reportFamily(scope.ownerId, exporter.familyId, status);
			this.#exec("UPDATE pim_host_search SET reported = ?", status);
			this.#reportHold = { failures: 0, until: 0 };
		} catch (error) {
			report("status", error);
			const failures = this.#reportHold.failures + 1;
			this.#reportHold = { failures, until: backoff(failures) };
		}
	}

	/** When there is next something to do, or null. */
	deadline(): number | null {
		if (!this.#scope()) return null;
		const now = Date.now();
		const times: number[] = [];
		const exporter = this.exporter();
		const waiting = this.#rows("SELECT 1 FROM pim_host_changed LIMIT 1").length > 0 || (exporter?.chatsAwaitingMetadata(1).length ?? 0) > 0;
		if (waiting) times.push(Math.max(now, this.#readHold.until));
		const next = exporter?.nextDeadline();
		if (next != null) times.push(next);
		if (exporter && this.#unreported()) times.push(Math.max(now, this.#reportHold.until));
		return times.length === 0 ? null : Math.max(this.#roundHold.until, Math.min(...times));
	}

	/** How far the source outbox has been read for search; null when search reads none of it. */
	sourceCursor(): number | null {
		return this.enabled ? (this.exporter()?.sourceCursor() ?? 0) : null;
	}

	async readBatch(ref: Parameters<FamilySearchExporter["readSearchBatch"]>[0]) {
		return (await this.exporter()?.readSearchBatch(ref)) ?? null;
	}

	async delivered(report: DeliveryReport): Promise<void> {
		const exporter = this.exporter();
		const scope = this.#scope();
		if (!exporter || !scope) return;
		await exporter.searchDelivered(report);
		await this.#report(scope, exporter);
	}

	visibleMessages(refs: readonly MessageRef[]) {
		return this.exporter()?.visibleMessages(refs) ?? [];
	}

	#rows<T>(query: string, ...bindings: SqlValue[]): T[] {
		return rows<T>(this.#db, query, ...bindings);
	}

	#exec(query: string, ...bindings: SqlValue[]): void {
		this.#db.sql.exec(query, ...bindings).toArray();
	}
}

function metadataOf(ownerId: string, chatId: string, row: ChatRecord | undefined): ChatMetadata {
	return {
		ownerId,
		chatId,
		// Each change is announced in the owner's chat feed, so a chat's newest sequence there rises with it.
		version: Math.max(1, Number(row?.version ?? 1)),
		deleted: !row || row.deleted,
		agentId: row?.agent_id ?? null,
		temporaryAgent: row?.temporary ?? false,
		title: row?.title ?? null,
		archived: row?.archived ?? false,
		updatedAt: Math.max(0, row?.updated_at.getTime() ?? 0),
	};
}
