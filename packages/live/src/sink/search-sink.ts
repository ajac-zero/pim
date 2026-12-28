/**
 * One owner's search read model: chat titles and message texts in SQLite FTS5, built from `FamilyBatch`es. It is derived
 * data, so it can be thrown away and rebuilt from a snapshot and the batches after it.
 *
 * It runs on any synchronous SQLite with transactions: a Durable Object's storage in workerd, `node:sqlite` in tests.
 *
 * A rebuild fills a new generation of a family's rows beside the live one, and committing it changes which one searches
 * read. Rows of a generation nothing reads any more are never found. `reclaim` deletes them a chunk at a time, and then
 * merges the text index step by step until their words are out of it too.
 *
 * The index may be behind the source of truth, so nothing it holds is shown on its own word. `search` finds candidates,
 * asks the caller's guard what each of them is now, and returns titles and snippets only for those whose current revision
 * is the one indexed.
 */
import { randomUUID } from "node:crypto";
import { type Change, type FamilyBatch, SinkContractError, chatRevision, isId, messageRevision, parseChanges, parseFamilyBatch, parseFamilyId, parseOwnerId, sha256 } from "./contract.ts";

type Value = string | number | null;

/** What the sink needs of its database: a Durable Object's `ctx.storage` has both. */
export interface SinkStorage {
	readonly sql: { exec<T = Record<string, unknown>>(query: string, ...bindings: Value[]): { toArray(): T[] } };
	transactionSync<T>(callback: () => T): T;
}

export type Rejection = {
	readonly status: "rejected";
	/** `batch_conflict`: the sequence was already received with other content. `chat_family_conflict`: another family owns the chat. */
	readonly reason: "invalid" | "owner_mismatch" | "batch_conflict" | "chat_family_conflict" | "unknown_rebuild" | "rebuild_not_sealed";
	readonly detail: string;
};

/**
 * What became of a delivered batch, and what its transport does with it. `seq` is the family's live watermark: a batch is
 * acknowledged only once the live rows cover it.
 *
 * - `ack` (`applied`, `duplicate`): done with.
 * - `retry` (`staged`): only the rebuild under way holds it, and a rebuild can be replaced. Keep it and deliver it again;
 *   it is acknowledged once the live rows have caught up or the rebuild has committed.
 * - `retry` (`gap`): nothing changed. Send the family's batches again from `replayFrom`, in order.
 * - `set_aside` (`rejected`): sending it again cannot help.
 */
export type ApplyResult =
	| { readonly status: "applied" | "duplicate"; readonly delivery: "ack"; readonly seq: number }
	| { readonly status: "staged"; readonly delivery: "retry"; readonly seq: number }
	| { readonly status: "gap"; readonly delivery: "retry"; readonly seq: number; readonly replayFrom: number }
	| (Rejection & { readonly delivery: "set_aside" });

export type BeginRebuildResult = { readonly status: "ok"; readonly rebuildId: string } | Rejection;
export type StageResult = { readonly status: "ok" } | Rejection;
/** Send the batches from `replayFrom` through at least `through` (the live watermark) to `apply`, then commit. */
export type SealResult = { readonly status: "ok"; readonly replayFrom: number; readonly through: number } | Rejection;
export type CommitResult = { readonly status: "committed"; readonly seq: number } | { readonly status: "behind"; readonly replayFrom: number; readonly through: number } | Rejection;

export type SearchRequest = { readonly query: string; readonly limit?: number; readonly cursor?: string | null };

/** A chat (no `messageId`) or one of its messages, by id and content revision only. */
export type SearchCandidate = { readonly chatId: string; readonly messageId?: string; readonly chatRevision: string; readonly messageRevision?: string };

/**
 * The gateway's trusted check. Returns the candidates the searching principal may see now, each with the revisions of its
 * current content read from the source of truth (`chatRevision`, `messageRevision`), never copied from the candidate.
 * Leaving one out hides it.
 */
export type SearchGuard = (candidates: SearchCandidate[]) => Promise<readonly SearchCandidate[]>;

export type SearchHit = {
	readonly chatId: string;
	readonly agentId: string;
	/** Plain text: render it as text, never as markup. */
	readonly title: string;
	readonly archived: boolean;
	readonly updatedAt: number;
	/** The app's path to the chat, or to the message in it. */
	readonly href: string;
	/** Present on a message's hit, with `role` and `snippet`. */
	readonly messageId?: string;
	readonly role?: "user" | "assistant";
	readonly snippet?: string;
};

/** A page may hold fewer than `limit` hits, or none, and still have a `nextCursor`: the guard hid the rest. */
export type SearchResult = { readonly status: "ok"; readonly hits: SearchHit[]; readonly nextCursor: string | null } | Rejection;

export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 50;
export const MAX_QUERY_LENGTH = 200;
const MAX_TITLE_CHARS = 200;
const MAX_SNIPPET_CHARS = 300;
/** The most rows, and about the most text, one `reclaim` deletes, to stay well inside one request's CPU limit. */
export const RECLAIM_ROWS = 200;
export const RECLAIM_TEXT_BYTES = 2 * 1024 * 1024;
/** About how many pages of the text index one merge step writes. */
const PURGE_PAGES = 500;
/** How many of a family's newest batch digests are kept to tell a retry from a sequence reused with other content. */
const KEPT_DIGESTS = 1000;

const SCHEMA = [
	"CREATE TABLE IF NOT EXISTS sink_owner (one INTEGER PRIMARY KEY CHECK (one = 1), owner_id TEXT NOT NULL)",
	// `seq` is the watermark of the rows of `generation`, which searches read. A rebuild fills `rebuild_generation` beside it.
	// Numbers up to `last_generation` are used up.
	`CREATE TABLE IF NOT EXISTS sink_family (
		family_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, generation INTEGER NOT NULL, last_generation INTEGER NOT NULL,
		rebuild_id TEXT, rebuild_generation INTEGER, rebuild_seq INTEGER, rebuild_sealed INTEGER)`,
	"CREATE TABLE IF NOT EXISTS sink_batch (family_id TEXT NOT NULL, seq INTEGER NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (family_id, seq))",
	// A chat is the row with no message id. A deleted row is a tombstone: ids only, and nothing brings it back.
	`CREATE TABLE IF NOT EXISTS sink_doc (
		id INTEGER PRIMARY KEY, family_id TEXT NOT NULL, generation INTEGER NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
		deleted INTEGER NOT NULL, revision TEXT, agent_id TEXT, role TEXT, archived INTEGER, updated_at INTEGER, sort_key TEXT NOT NULL, bytes INTEGER NOT NULL,
		UNIQUE (family_id, generation, chat_id, message_id))`,
	"CREATE INDEX IF NOT EXISTS sink_doc_chat ON sink_doc (chat_id, message_id)",
	// Which generations hold rows of a chat. It counts only while its generation is read or being rebuilt.
	"CREATE TABLE IF NOT EXISTS sink_claim (chat_id TEXT NOT NULL, family_id TEXT NOT NULL, generation INTEGER NOT NULL, PRIMARY KEY (chat_id, family_id, generation))",
	"CREATE INDEX IF NOT EXISTS sink_claim_generation ON sink_claim (family_id, generation)",
	// Generations nothing reads any more, until their rows are gone.
	"CREATE TABLE IF NOT EXISTS sink_obsolete (family_id TEXT NOT NULL, generation INTEGER NOT NULL, PRIMARY KEY (family_id, generation))",
	// The text, under the doc's id as rowid: a chat's title or a message's text.
	"CREATE VIRTUAL TABLE IF NOT EXISTS sink_fts USING fts5 (body, tokenize = 'unicode61 remove_diacritics 2')",
	// Set while reclaimed rows' words may still be in the text index; `started` once the first merge step has run.
	"CREATE TABLE IF NOT EXISTS sink_purge (one INTEGER PRIMARY KEY CHECK (one = 1), started INTEGER NOT NULL)",
];

/** A match `d` in its family's current generation, with its chat `c`, which must exist and not be deleted. */
const MATCHES = `FROM sink_fts
	JOIN sink_doc d ON d.id = sink_fts.rowid
	JOIN sink_family f ON f.family_id = d.family_id AND f.generation = d.generation
	JOIN sink_doc c ON c.family_id = d.family_id AND c.generation = d.generation AND c.chat_id = d.chat_id AND c.message_id = '' AND c.deleted = 0
	WHERE sink_fts MATCH ? AND d.deleted = 0`;

type Family = { seq: number; generation: number; last_generation: number; rebuild_id: string | null; rebuild_generation: number | null; rebuild_seq: number | null; rebuild_sealed: number | null };
const NO_REBUILD = { rebuild_id: null, rebuild_generation: null, rebuild_seq: null, rebuild_sealed: null };
const NEW_FAMILY: Family = { seq: 0, generation: 0, last_generation: 0, ...NO_REBUILD };
type CandidateRow = { chat_id: string; message_id: string; revision: string; chat_revision: string; updated_at: number; sort_key: string };
type HitRow = { agent_id: string; title: string; archived: number; updated_at: number; role: "user" | "assistant" | null; snippet: string };

/** Rolls a transaction back with the answer to give instead. */
class Refused extends Error {
	readonly result: Rejection;
	constructor(result: Rejection) {
		super(result.detail);
		this.result = result;
	}
}

const rejected = (reason: Rejection["reason"], detail: string): Rejection => ({ status: "rejected", reason, detail });

/** Words to find, all of them, taken literally: none of FTS5's operators are read from the query. Null when it holds no word. */
function literalMatch(query: string): string | null {
	const words = query.replaceAll("\0", " ").split(/\s+/u).filter((word) => /[\p{L}\p{N}]/u.test(word));
	return words.length > 0 ? words.map((word) => `"${word.replaceAll('"', '""')}"`).join(" ") : null;
}

/** One bounded line of text, without control characters or the ones that reorder what is read. */
function plain(value: string, max: number): string {
	const line = value.replace(/[\s\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();
	const characters = Array.from(line.slice(0, max * 2 + 2));
	return characters.length > max ? `${characters.slice(0, max).join("")}…` : line;
}

const keyOf = (chatId: string, messageId: string) => `${chatId}\n${messageId}`;

export class SearchSink {
	readonly #storage: SinkStorage;
	readonly #ownerId: string | undefined;

	/** `ownerId` is the one the host says this index is for; without it, the first write binds the index. Either way the binding is stored. */
	constructor(storage: SinkStorage, options: { ownerId?: string } = {}) {
		this.#storage = storage;
		this.#ownerId = options.ownerId;
		storage.transactionSync(() => {
			for (const statement of SCHEMA) storage.sql.exec(statement);
		});
	}

	/** Applies the family's next batch: the index and the watermark change together or not at all. */
	apply(input: FamilyBatch): ApplyResult {
		const result = this.#answer(() => {
			const batch = parseFamilyBatch(input);
			const { ownerId, familyId, seq } = batch;
			const digest = sha256(JSON.stringify(batch));
			return this.#write(ownerId, (): Exclude<ApplyResult, { status: "rejected" }> | Rejection => {
				const family = this.#family(familyId) ?? NEW_FAMILY;
				const rebuildSeq = family.rebuild_sealed ? family.rebuild_seq : null;
				const known = this.#one<{ digest: string }>("SELECT digest FROM sink_batch WHERE family_id = ? AND seq = ?", familyId, seq);
				if (known && known.digest !== digest) return rejected("batch_conflict", `seq ${seq} of family ${familyId} was already received with other changes`);
				const live = seq === family.seq + 1;
				const staged = rebuildSeq !== null && seq === rebuildSeq + 1;
				if (live || staged) {
					this.#bind(ownerId);
					if (live) this.#applyChanges(familyId, family.generation, batch.changes, true);
					if (staged) this.#applyChanges(familyId, family.rebuild_generation!, batch.changes, true);
					this.#saveFamily(familyId, { ...family, seq: live ? seq : family.seq, rebuild_seq: staged ? seq : family.rebuild_seq });
					this.#exec("INSERT INTO sink_batch (family_id, seq, digest) VALUES (?, ?, ?) ON CONFLICT (family_id, seq) DO NOTHING", familyId, seq, digest);
					this.#exec("DELETE FROM sink_batch WHERE family_id = ? AND seq <= ?", familyId, seq - KEPT_DIGESTS);
				}
				if (live) return { status: "applied", delivery: "ack", seq };
				if (seq <= family.seq) return { status: "duplicate", delivery: "ack", seq: family.seq };
				// The rebuild covers it, now or from before, and the live rows do not yet.
				if (rebuildSeq !== null && seq <= rebuildSeq + 1) return { status: "staged", delivery: "retry", seq: family.seq };
				return { status: "gap", delivery: "retry", seq: family.seq, replayFrom: Math.min(family.seq, rebuildSeq ?? family.seq) + 1 };
			});
		});
		return result.status === "rejected" ? { ...result, delivery: "set_aside" } : result;
	}

	/** Whether `reclaim` has work left. */
	reclaimPending(): boolean {
		return this.#one("SELECT 1 AS found FROM sink_obsolete UNION ALL SELECT 1 FROM sink_purge LIMIT 1") !== undefined;
	}

	/**
	 * One bounded step, in one transaction: deletes a chunk of an obsolete generation or, with none left, merges part of
	 * the text index to purge what was deleted. The host calls it until nothing is pending; stopping anywhere loses nothing.
	 */
	reclaim(): { readonly pending: boolean } {
		return this.#storage.transactionSync(() => {
			const next = this.#one<{ family_id: string; generation: number }>("SELECT family_id, generation FROM sink_obsolete ORDER BY family_id, generation LIMIT 1");
			if (!next) {
				this.#purge();
				return { pending: this.reclaimPending() };
			}
			const { family_id: familyId, generation } = next;
			const rows = this.#all<{ id: number; bytes: number }>("SELECT id, bytes FROM sink_doc WHERE family_id = ? AND generation = ? LIMIT ?", familyId, generation, RECLAIM_ROWS);
			let text = 0;
			for (const row of rows) {
				this.#exec("DELETE FROM sink_fts WHERE rowid = ?", row.id);
				this.#exec("DELETE FROM sink_doc WHERE id = ?", row.id);
				text += row.bytes;
				if (text >= RECLAIM_TEXT_BYTES) break;
			}
			if (rows.length > 0) {
				// The merge starts over, to take these rows' words with it.
				this.#exec("INSERT OR REPLACE INTO sink_purge (one, started) VALUES (1, 0)");
			} else {
				this.#exec("DELETE FROM sink_claim WHERE rowid IN (SELECT rowid FROM sink_claim WHERE family_id = ? AND generation = ? LIMIT ?)", familyId, generation, RECLAIM_ROWS);
				if (!this.#one("SELECT 1 AS found FROM sink_claim WHERE family_id = ? AND generation = ? LIMIT 1", familyId, generation)) {
					this.#exec("DELETE FROM sink_obsolete WHERE family_id = ? AND generation = ?", familyId, generation);
				}
			}
			return { pending: this.reclaimPending() };
		});
	}

	/** A step of FTS5's incremental 'optimize': a negative page count begins it, and it is over when a step changes nothing. */
	#purge(): void {
		const purge = this.#one<{ started: number }>("SELECT started FROM sink_purge");
		if (!purge) return;
		const changes = () => this.#one<{ n: number }>("SELECT total_changes() AS n")!.n;
		const before = changes();
		this.#exec("INSERT INTO sink_fts (sink_fts, rank) VALUES ('merge', ?)", purge.started ? PURGE_PAGES : -PURGE_PAGES);
		if (changes() - before < 2) this.#exec("DELETE FROM sink_purge");
		else this.#exec("UPDATE sink_purge SET started = 1");
	}

	/**
	 * Starts rebuilding a family from a snapshot of the source that holds at least everything through `snapshotSeq`,
	 * replacing any rebuild under way. Searches and `apply` carry on against the current rows until `commitRebuild`.
	 */
	beginRebuild(ownerId: string, familyId: string, snapshotSeq: number): BeginRebuildResult {
		return this.#answer<BeginRebuildResult>(() => {
			const owner = parseOwnerId(ownerId);
			parseFamilyId(familyId);
			if (!Number.isSafeInteger(snapshotSeq) || snapshotSeq < 0) return rejected("invalid", "snapshotSeq is not a safe integer from 0");
			return this.#write(owner, () => {
				this.#bind(owner);
				const family = this.#family(familyId) ?? NEW_FAMILY;
				if (family.rebuild_generation !== null) this.#retire(familyId, family.rebuild_generation);
				const rebuildId = randomUUID();
				const generation = family.last_generation + 1;
				this.#saveFamily(familyId, { ...family, last_generation: generation, rebuild_id: rebuildId, rebuild_generation: generation, rebuild_seq: snapshotSeq, rebuild_sealed: 0 });
				return { status: "ok", rebuildId };
			});
		});
	}

	/** Adds a page of the snapshot, as changes: an upsert for everything there is, and a delete for everything deleted. */
	stageSnapshot(ownerId: string, familyId: string, rebuildId: string, changes: readonly Change[]): StageResult {
		return this.#answer<StageResult>(() => {
			const page = parseChanges(changes);
			return this.#rebuilding(ownerId, familyId, rebuildId, (family) => {
				if (family.rebuild_sealed) return rejected("unknown_rebuild", "the snapshot is already sealed");
				this.#applyChanges(familyId, family.rebuild_generation!, page, false);
				return { status: "ok" };
			});
		});
	}

	/** Says the snapshot is whole. From here `apply` also takes the rebuild's next batch. */
	sealRebuild(ownerId: string, familyId: string, rebuildId: string): SealResult {
		return this.#answer<SealResult>(() =>
			this.#rebuilding(ownerId, familyId, rebuildId, (family) => {
				this.#saveFamily(familyId, { ...family, rebuild_sealed: 1 });
				return { status: "ok", replayFrom: family.rebuild_seq! + 1, through: family.seq };
			}),
		);
	}

	/** Swaps the rebuilt rows in, once they have caught up with the live watermark. */
	commitRebuild(ownerId: string, familyId: string, rebuildId: string): CommitResult {
		return this.#answer<CommitResult>(() =>
			this.#rebuilding(ownerId, familyId, rebuildId, (family) => {
				if (!family.rebuild_sealed) return rejected("rebuild_not_sealed", "seal the snapshot before committing it");
				const seq = family.rebuild_seq!;
				if (seq < family.seq) return { status: "behind", replayFrom: seq + 1, through: family.seq };
				this.#retire(familyId, family.generation);
				this.#saveFamily(familyId, { ...family, ...NO_REBUILD, seq, generation: family.rebuild_generation! });
				return { status: "committed", seq };
			}),
		);
	}

	/**
	 * Chats whose titles, and messages whose texts, hold every word of the query, newest first. `ownerId` is the
	 * authenticated principal's. Nothing of a match is returned unless `guard` vouches for it.
	 */
	async search(ownerId: string, request: SearchRequest, guard: SearchGuard): Promise<SearchResult> {
		if (!this.#admits(ownerId)) return rejected("owner_mismatch", "this index is another owner's");
		const limit = request?.limit ?? DEFAULT_SEARCH_LIMIT;
		if (typeof request?.query !== "string" || request.query.length > MAX_QUERY_LENGTH) return rejected("invalid", `query is not a string of at most ${MAX_QUERY_LENGTH} characters`);
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) return rejected("invalid", `limit is not between 1 and ${MAX_SEARCH_LIMIT}`);
		if (typeof guard !== "function") return rejected("invalid", "search needs a guard");
		const cursor = request.cursor == null ? null : /^(\d{1,16}):([0-9a-f]{32})$/.exec(String(request.cursor));
		if (request.cursor != null && !cursor) return rejected("invalid", "cursor is not one this search gave");
		const match = literalMatch(request.query);
		if (match === null) return { status: "ok", hits: [], nextCursor: null };

		const rows = this.#all<CandidateRow>(
			`SELECT d.chat_id, d.message_id, d.revision, c.revision AS chat_revision, d.updated_at, d.sort_key ${MATCHES}
				${cursor ? "AND (d.updated_at, d.sort_key) < (?, ?)" : ""}
				ORDER BY d.updated_at DESC, d.sort_key DESC LIMIT ?`,
			match,
			...(cursor ? [Number(cursor[1]), cursor[2]!] : []),
			limit + 1,
		);
		const page = rows.slice(0, limit);
		const last = page.at(-1);
		const nextCursor = rows.length > limit && last ? `${last.updated_at}:${last.sort_key}` : null;
		if (page.length === 0) return { status: "ok", hits: [], nextCursor };

		const answer = await guard(
			page.map((row) => ({ chatId: row.chat_id, chatRevision: row.chat_revision, ...(row.message_id ? { messageId: row.message_id, messageRevision: row.revision } : {}) })),
		);
		const approved = new Map<string, SearchCandidate>();
		for (const one of Array.isArray(answer) ? (answer as SearchCandidate[]) : []) {
			if (isId(one?.chatId) && (one.messageId === undefined || isId(one.messageId))) approved.set(keyOf(one.chatId, one.messageId ?? ""), one);
		}
		// Read again, by the approved revisions: the index may have changed while the guard ran.
		const hits = page.flatMap((row) => {
			const current = approved.get(keyOf(row.chat_id, row.message_id));
			const revision = row.message_id ? current?.messageRevision : current?.chatRevision;
			return current && revision !== undefined ? this.#hit(match, row.chat_id, row.message_id, current.chatRevision, revision) : [];
		});
		return { status: "ok", hits, nextCursor };
	}

	#hit(match: string, chatId: string, messageId: string, chatRevisionNow: string, revisionNow: string): SearchHit[] {
		const row = this.#one<HitRow>(
			`SELECT c.agent_id, (SELECT body FROM sink_fts WHERE rowid = c.id) AS title, c.archived, d.updated_at, d.role, snippet(sink_fts, 0, '', '', '…', 32) AS snippet
				${MATCHES} AND sink_fts.rowid IN (SELECT id FROM sink_doc WHERE chat_id = ? AND message_id = ?) AND d.revision = ? AND c.revision = ?`,
			match,
			chatId,
			messageId,
			revisionNow,
			chatRevisionNow,
		);
		if (!row) return [];
		const href = `/chat/${chatId}`;
		const chat = { chatId, agentId: row.agent_id, title: plain(row.title, MAX_TITLE_CHARS), archived: row.archived === 1, updatedAt: row.updated_at };
		return [messageId ? { ...chat, messageId, role: row.role!, snippet: plain(row.snippet, MAX_SNIPPET_CHARS), href: `${href}#message-${messageId}` } : { ...chat, href }];
	}

	/**
	 * A chat is one family's. Another family's live rows refuse the write; rows nothing reads any more count for nothing.
	 * Another family's rebuild that holds the chat refuses a snapshot page, but is itself abandoned by a delivered batch: a
	 * rebuild that may never commit must not turn a live write away.
	 */
	#claim(familyId: string, generation: number, chatId: string, delivered: boolean): void {
		const others = this.#all<{ family_id: string; generation: number; live: number; rebuild: number | null }>(
			`SELECT k.family_id, k.generation, f.generation AS live, f.rebuild_generation AS rebuild
				FROM sink_claim k JOIN sink_family f ON f.family_id = k.family_id WHERE k.chat_id = ? AND k.family_id <> ?`,
			chatId,
			familyId,
		);
		for (const other of others) {
			const rebuilding = other.generation === other.rebuild;
			if (other.generation !== other.live && !rebuilding) continue;
			if (!rebuilding || !delivered) throw new Refused(rejected("chat_family_conflict", `chat ${chatId} belongs to another family than ${familyId}`));
			this.#retire(other.family_id, other.generation);
			this.#saveFamily(other.family_id, { ...this.#family(other.family_id)!, ...NO_REBUILD });
		}
		this.#exec("INSERT OR IGNORE INTO sink_claim (chat_id, family_id, generation) VALUES (?, ?, ?)", chatId, familyId, generation);
	}

	#applyChanges(familyId: string, generation: number, changes: readonly Change[], delivered: boolean): void {
		for (const change of changes) {
			const { chatId } = change;
			this.#claim(familyId, generation, chatId, delivered);
			const deleted = (messageId: string) =>
				this.#one<{ deleted: number }>("SELECT deleted FROM sink_doc WHERE family_id = ? AND generation = ? AND chat_id = ? AND message_id = ?", familyId, generation, chatId, messageId)?.deleted === 1;
			if (deleted("")) continue;
			const put = (messageId: string, doc: { revision: string | null; agentId?: string; role?: string; archived?: boolean; updatedAt?: number }, body: string | null) => {
				const row = this.#one<{ id: number }>(
					`INSERT INTO sink_doc (family_id, generation, chat_id, message_id, deleted, revision, agent_id, role, archived, updated_at, sort_key, bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
						ON CONFLICT (family_id, generation, chat_id, message_id) DO UPDATE SET deleted = excluded.deleted, revision = excluded.revision, agent_id = excluded.agent_id, role = excluded.role, archived = excluded.archived, updated_at = excluded.updated_at, bytes = excluded.bytes
						RETURNING id`,
					familyId,
					generation,
					chatId,
					messageId,
					body === null ? 1 : 0,
					doc.revision,
					doc.agentId ?? null,
					doc.role ?? null,
					doc.archived === undefined ? null : Number(doc.archived),
					doc.updatedAt ?? null,
					// Orders matches of one instant the same way in every rebuild, without putting ids in the cursor.
					sha256(keyOf(chatId, messageId)).slice(0, 32),
					Buffer.byteLength(body ?? ""),
				)!;
				this.#exec("DELETE FROM sink_fts WHERE rowid = ?", row.id);
				if (body !== null) this.#exec("INSERT INTO sink_fts (rowid, body) VALUES (?, ?)", row.id, body.replaceAll("\0", " "));
			};
			switch (change.type) {
				case "chat.upsert":
					put("", { revision: chatRevision(change), agentId: change.agentId, archived: change.archived, updatedAt: change.updatedAt }, change.title);
					break;
				case "chat.delete":
					this.#exec("DELETE FROM sink_fts WHERE rowid IN (SELECT id FROM sink_doc WHERE family_id = ? AND generation = ? AND chat_id = ?)", familyId, generation, chatId);
					this.#exec("DELETE FROM sink_doc WHERE family_id = ? AND generation = ? AND chat_id = ?", familyId, generation, chatId);
					put("", { revision: null }, null);
					break;
				case "message.upsert":
					if (!deleted(change.messageId)) put(change.messageId, { revision: messageRevision(change), role: change.role, updatedAt: change.updatedAt }, change.text);
					break;
				case "message.delete":
					put(change.messageId, { revision: null }, null);
					break;
			}
		}
	}

	/** Nothing reads this generation from here on, and its number is not used again. Its rows wait for `reclaim`. */
	#retire(familyId: string, generation: number): void {
		this.#exec("INSERT OR IGNORE INTO sink_obsolete (family_id, generation) VALUES (?, ?)", familyId, generation);
	}

	#family(familyId: string): Family | undefined {
		return this.#one<Family>("SELECT seq, generation, last_generation, rebuild_id, rebuild_generation, rebuild_seq, rebuild_sealed FROM sink_family WHERE family_id = ?", familyId);
	}

	#saveFamily(familyId: string, family: Family): void {
		this.#exec(
			"INSERT OR REPLACE INTO sink_family (family_id, seq, generation, last_generation, rebuild_id, rebuild_generation, rebuild_seq, rebuild_sealed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			familyId,
			family.seq,
			family.generation,
			family.last_generation,
			family.rebuild_id,
			family.rebuild_generation,
			family.rebuild_seq,
			family.rebuild_sealed,
		);
	}

	#rebuilding<T>(ownerId: string, familyId: string, rebuildId: string, run: (family: Family) => T): T | Rejection {
		const owner = parseOwnerId(ownerId);
		parseFamilyId(familyId);
		return this.#write(owner, () => {
			const family = this.#family(familyId);
			return family?.rebuild_id && family.rebuild_id === rebuildId ? run(family) : rejected("unknown_rebuild", "no such rebuild of this family: it was replaced or committed");
		});
	}

	#admits(ownerId: string): boolean {
		const stored = this.#one<{ owner_id: string }>("SELECT owner_id FROM sink_owner")?.owner_id;
		return (this.#ownerId === undefined || ownerId === this.#ownerId) && (stored === undefined || ownerId === stored);
	}

	#bind(ownerId: string): void {
		this.#exec("INSERT OR IGNORE INTO sink_owner (one, owner_id) VALUES (1, ?)", ownerId);
	}

	/** One transaction on behalf of an owner the index admits. */
	#write<T>(ownerId: string, run: () => T): T | Rejection {
		return this.#storage.transactionSync(() => (this.#admits(ownerId) ? run() : rejected("owner_mismatch", "this index is another owner's")));
	}

	/** Turns bad input, and a refusal that rolled a transaction back, into answers. Anything else is a failure and is thrown. */
	#answer<T>(run: () => T): T | Rejection {
		try {
			return run();
		} catch (error) {
			if (error instanceof SinkContractError) return rejected("invalid", error.message);
			if (error instanceof Refused) return error.result;
			throw error;
		}
	}

	#all<T>(query: string, ...bindings: Value[]): T[] {
		return this.#storage.sql.exec<T>(query, ...bindings).toArray();
	}

	#one<T>(query: string, ...bindings: Value[]): T | undefined {
		return this.#all<T>(query, ...bindings)[0];
	}

	#exec(query: string, ...bindings: Value[]): void {
		this.#all(query, ...bindings);
	}
}
