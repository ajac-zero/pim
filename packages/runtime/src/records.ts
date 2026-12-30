/**
 * The rules about pi's records that do not depend on where they are stored, so the PostgreSQL and SQLite adapters
 * cannot drift apart: how a batch is split and checked before any database is asked, how scans page, and how a
 * document is read back from its base and deltas. It imports no database driver.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import { applyImmutableBatches } from "@earendil-works/chord/delta";
import type {
	ConversationRecord,
	Cursor,
	DocumentPoint,
	DocumentRecord,
	EntryRecord,
	Page,
	ScanOrder,
	StorageWrite,
	StoredDocument,
	SubmissionRecord,
	TaskRecord,
} from "@earendil-works/pi-durable";
import { StorageRejected } from "./errors.ts";

/**
 * An indexed string (a task or document kind, a document key, a request id) as it is stored: any JavaScript string,
 * lone surrogates included, becomes text a database accepts, and two different strings never become the same text.
 */
export const ident = (value: string): string => (value.isWellFormed() ? `w:${value}` : `j:${JSON.stringify(value)}`);
export const identOrNull = (value: string | undefined): string | null => (value === undefined ? null : ident(value));
export const parse = <T>(text: string): T => JSON.parse(text) as T;

export type AnyTask = TaskRecord<JsonValue, JsonValue, JsonValue>;
export type DocumentWrite = Extract<StorageWrite, { type: "document.create" | "document.copy" | "document.change" | "document.retire" }>;
export type DocContent = Extract<StorageWrite, { type: "document.change" }>["content"];
export type DocumentCopy = Extract<StorageWrite, { type: "document.copy" }>;

/** Whether a batch whose outcome was unknown had landed, and at which Seq. */
export type AmbiguousOutcome = { readonly committed: true; readonly seq: number } | { readonly committed: false };

// ---- scans ----

export function scanStart(requested: ScanOrder | undefined, cursor: Cursor | undefined, fallback: ScanOrder): { order: ScanOrder; after: number | undefined } {
	if (requested !== undefined && requested !== "ascending" && requested !== "descending") throw new TypeError(`Invalid scan order: ${String(requested)}`);
	if (cursor === undefined) return { order: requested ?? fallback, after: undefined };
	const { after, order: stored } = cursor;
	if (typeof after !== "number" || !Number.isSafeInteger(after)) throw new TypeError("Invalid storage cursor");
	if (stored !== undefined && stored !== "ascending" && stored !== "descending") throw new TypeError("Invalid storage cursor");
	const order = stored ?? fallback;
	if (requested !== undefined && requested !== order) throw new TypeError(`The cursor continues a ${order} scan; the query asks for ${requested}`);
	return { order, after };
}

/** A page from up to `limit + 1` values already in scan order. */
export function pageOf<T extends { id: number }>(values: T[], limit: number, order: ScanOrder): Page<T, Cursor> {
	if (values.length <= limit) return { items: values };
	const items = values.slice(0, limit);
	return { items, next: { after: items.at(-1)?.id ?? 0, order } };
}

// ---- documents ----

export function scopeIdOf(scope: DocumentRecord["scope"]): number | undefined {
	return scope.kind === "conversation" ? scope.conversationId : scope.kind === "task" ? scope.taskId : undefined;
}

export const isCurrentOnly = (record: { scope: { kind: string }; history?: string }): boolean => record.scope.kind !== "conversation" || record.history === "latest";

/** A stored document record with the two columns that live beside it. */
export function docRecord(row: { record: string; created_at: string | number; retired_at: string | number | null }): DocumentRecord {
	return { ...parse<Record<string, unknown>>(row.record), createdAt: Number(row.created_at), ...(row.retired_at === null ? {} : { retiredAt: Number(row.retired_at) }) } as unknown as DocumentRecord;
}

/** Whether an incarnation exists at `at`; throws for a historical read of a document that keeps only its latest content. */
export function aliveAt(record: DocumentRecord, at: DocumentPoint): boolean {
	if (at !== "current" && isCurrentOnly(record)) throw new Error(`Document ${record.id} does not retain historical content`);
	return at === "current" ? record.retiredAt === undefined : record.createdAt <= at && (record.retiredAt === undefined || at < record.retiredAt);
}

/** A document's value from its revisions: the newest base at or below the point, then the deltas after it, in Seq order. */
export function replayDocument(record: DocumentRecord, revisions: readonly { kind: "base" | "delta"; version: number | string; content: string }[]): StoredDocument {
	const base = revisions[0];
	if (base?.kind !== "base") throw new Error(`Document ${record.id} is missing a required base`);
	const deltas = revisions.slice(1);
	for (const delta of deltas) {
		if (delta.kind !== "delta" || Number(delta.version) !== Number(base.version)) throw new Error(`Document ${record.id} crosses a stored version boundary without a base`);
	}
	const value = applyImmutableBatches(parse(base.content) as never, (function* () {
		for (const delta of deltas) yield parse(delta.content) as never;
	})());
	return { record, version: Number(base.version), value: value as StoredDocument["value"], deltasSinceBase: deltas.length };
}

/** A copy as the creation it stands for, from the source as it was committed before the batch. */
export function copyAsCreate(write: DocumentCopy, stored: StoredDocument | undefined): DocumentWrite {
	if (stored === undefined) throw new Error(`Fork source document ${write.source.id} cannot be read`);
	const a = stored.record;
	const b = write.record;
	if (a.scope.kind !== "conversation" || b.scope.kind !== "conversation" || a.kind !== b.kind || a.key !== b.key || a.history !== b.history || a.fork !== b.fork) {
		throw new Error(`Fork source document ${write.source.id} does not match the copied record`);
	}
	return { type: "document.create", record: write.record, content: { kind: "base", version: stored.version, value: stored.value } };
}

/** The ids whose documents a batch changes: a copy may not read one of them. */
export function changedDocumentIds(writes: readonly DocumentWrite[]): Set<number> {
	return new Set(writes.map((write) => (write.type === "document.create" || write.type === "document.copy" ? write.record.id : write.id)));
}

export type DocAction = { create?: DocumentWrite & { type: "document.create" }; content?: DocContent; retire: boolean };

/** One batch's writes per document, copies already resolved; a second content command or retirement refuses the batch. */
export function documentActions(writes: readonly DocumentWrite[]): Map<number, DocAction> {
	const actions = new Map<number, DocAction>();
	for (const write of writes) {
		const id = write.type === "document.create" ? write.record.id : (write as { id: number }).id;
		let action = actions.get(id);
		if (action === undefined) {
			action = { retire: false };
			actions.set(id, action);
		}
		if (write.type === "document.create") {
			if (action.create !== undefined || action.content !== undefined) throw new StorageRejected(`Document ${id} has more than one content command`);
			action.create = write;
			action.content = write.content;
		} else if (write.type === "document.change") {
			if (action.content !== undefined) throw new StorageRejected(`Document ${id} has more than one content command`);
			action.content = write.content;
		} else if (write.type === "document.retire") {
			if (action.retire) throw new StorageRejected(`Document ${id} is retired more than once`);
			action.retire = true;
		}
	}
	return actions;
}

// ---- commit preparation ----

export type Batch = {
	count: number;
	conversations: ConversationRecord[];
	entries: EntryRecord[];
	tasks: AnyTask[];
	submissions: SubmissionRecord[];
	documents: DocumentWrite[];
	changes: unknown[];
	/** The largest record id the batch writes. */
	maxId: number;
};

/** Split a batch by record type, keeping the last write of a task or submission written twice, and check what needs no database. */
export function prepareBatch(writes: readonly StorageWrite[]): Batch {
	const batch: Batch = { count: writes.length, conversations: [], entries: [], tasks: [], submissions: [], documents: [], changes: [], maxId: 0 };
	const tasks = new Map<number, AnyTask>();
	const submissions = new Map<number, SubmissionRecord>();
	const claimed = new Map<number, string>();
	const claim = (id: number, table: string): void => {
		if (id > batch.maxId) batch.maxId = id;
		const earlier = claimed.get(id);
		if (table === "conversation" || table === "entry" || table === "document") {
			if (earlier !== undefined) throw new StorageRejected(`ID ${id} is written more than once`);
		} else if (earlier !== undefined && earlier !== table) {
			throw new StorageRejected(`ID ${id} is written as two record types`);
		}
		claimed.set(id, table);
	};
	for (const write of writes) {
		switch (write.type) {
			case "conversation":
				claim(write.value.id, "conversation");
				batch.conversations.push(write.value);
				batch.changes.push({ type: "conversation", id: write.value.id, conversationId: write.value.id });
				break;
			case "entry":
				claim(write.value.id, "entry");
				batch.entries.push(write.value);
				batch.changes.push({ type: "entry", id: write.value.id, conversationId: write.value.conversationId, kind: write.value.kind });
				break;
			case "task":
				claim(write.value.id, "task");
				tasks.set(write.value.id, write.value);
				batch.changes.push({ type: "task", id: write.value.id, conversationId: write.value.conversationId, kind: write.value.kind, status: write.value.state.status });
				break;
			case "submission":
				claim(write.value.id, "submission");
				submissions.set(write.value.id, write.value);
				batch.changes.push({ type: "submission", id: write.value.id, conversationId: write.value.conversationId, status: write.value.status });
				break;
			case "document.create":
			case "document.copy":
				claim(write.record.id, "document");
				batch.documents.push(write);
				batch.changes.push({ type: write.type, id: write.record.id, ...(write.record.scope.kind === "conversation" ? { conversationId: write.record.scope.conversationId } : {}) });
				break;
			case "document.change":
			case "document.retire":
				batch.documents.push(write);
				batch.changes.push({ type: write.type, id: write.id });
				break;
		}
	}
	batch.tasks = [...tasks.values()];
	batch.submissions = [...submissions.values()];
	return batch;
}
