/**
 * The search Sink's v1 contract: what a producer exports of one conversation family, and what the authenticated gateway
 * compares a search candidate with before it shows any of it. The search lane owns this file.
 *
 * A family's exported batches are numbered `seq` = 1, 2, 3, … with no holes. That number counts exported batches only; it is
 * not pi's commit cursor. A sequence names one immutable batch, the same on every retry. A chat belongs to one family for
 * good, and a chat or message id is never used again after its delete.
 *
 * `text` is finalized text the owner may read, and nothing else: no partials, hidden content, tool calls or secrets. A fork's
 * entries are exported under the fork's own `chatId`. A batch too large for its transport travels as an authenticated,
 * immutable reference that the consumer resolves before `apply`; the sink only ever sees the whole batch.
 */
import { createHash } from "node:crypto";
import { OwnerId } from "@pim/contracts/identity";

/** Times are Unix milliseconds. */
export type Change =
	| { readonly type: "chat.upsert"; readonly chatId: string; readonly agentId: string; readonly title: string; readonly archived: boolean; readonly updatedAt: number }
	| { readonly type: "chat.delete"; readonly chatId: string }
	| { readonly type: "message.upsert"; readonly chatId: string; readonly messageId: string; readonly role: "user" | "assistant"; readonly text: string; readonly updatedAt: number }
	| { readonly type: "message.delete"; readonly chatId: string; readonly messageId: string };

export type FamilyBatch = {
	readonly v: 1;
	readonly ownerId: string;
	readonly familyId: string;
	readonly seq: number;
	readonly changes: readonly Change[];
};

/** The most changes one batch or snapshot page holds. */
export const MAX_CHANGES = 1000;
/** The longest title or message text, in UTF-8 bytes, to fit a Durable Object's SQLite row. The producer cuts longer text before it exports it, and before it computes a revision. */
export const MAX_TEXT_BYTES = 1024 * 1024;
/** The most text one batch or snapshot page holds in all, to fit in one RPC call (32 MiB serialized). The producer splits a larger export. */
export const MAX_BATCH_TEXT_BYTES = 8 * 1024 * 1024;

export class SinkContractError extends Error {
	override readonly name = "SinkContractError";
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;

const fail = (what: string): never => {
	throw new SinkContractError(what);
};

function record(value: unknown, keys: readonly string[], at: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return fail(`${at} is not an object`);
	// An unknown field is refused rather than dropped: it may be content the producer should never have sent.
	const unknown = Object.keys(value).find((key) => !keys.includes(key));
	if (unknown !== undefined) return fail(`${at} has the unknown field ${JSON.stringify(unknown.slice(0, 40))}`);
	return value as Record<string, unknown>;
}

export const isId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const id = (value: unknown, at: string): string => (isId(value) ? value : fail(`${at} is not an id`));

export function parseOwnerId(value: unknown): string {
	const parsed = OwnerId.safeParse(value);
	return parsed.success && parsed.data.length <= 128 ? parsed.data : fail("ownerId is not an owner's id");
}

export const parseFamilyId = (value: unknown): string => id(value, "familyId");

const text = (value: unknown, at: string): string => {
	if (typeof value !== "string") return fail(`${at} is not a string`);
	if (Buffer.byteLength(value) > MAX_TEXT_BYTES) return fail(`${at} is longer than ${MAX_TEXT_BYTES} bytes`);
	return value;
};

const time = (value: unknown, at: string): number => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : fail(`${at} is not a time`));

const FIELDS = {
	"chat.upsert": ["type", "chatId", "agentId", "title", "archived", "updatedAt"],
	"chat.delete": ["type", "chatId"],
	"message.upsert": ["type", "chatId", "messageId", "role", "text", "updatedAt"],
	"message.delete": ["type", "chatId", "messageId"],
} as const;

/** Checks one change and returns it with its fields in a fixed order, so equal changes serialize the same. */
function parseChange(value: unknown, at: string): Change {
	const type = (value as { type?: unknown } | null)?.type;
	if (typeof type !== "string" || !Object.hasOwn(FIELDS, type)) return fail(`${at}.type is not a change`);
	const kind = type as Change["type"];
	const change = record(value, FIELDS[kind], at);
	const chatId = id(change.chatId, `${at}.chatId`);
	switch (kind) {
		case "chat.upsert":
			return {
				type: kind,
				chatId,
				agentId: id(change.agentId, `${at}.agentId`),
				title: text(change.title, `${at}.title`),
				archived: typeof change.archived === "boolean" ? change.archived : fail(`${at}.archived is not a boolean`),
				updatedAt: time(change.updatedAt, `${at}.updatedAt`),
			};
		case "chat.delete":
			return { type: kind, chatId };
		case "message.upsert":
			return {
				type: kind,
				chatId,
				messageId: id(change.messageId, `${at}.messageId`),
				role: change.role === "user" || change.role === "assistant" ? change.role : fail(`${at}.role is not user or assistant`),
				text: text(change.text, `${at}.text`),
				updatedAt: time(change.updatedAt, `${at}.updatedAt`),
			};
		case "message.delete":
			return { type: kind, chatId, messageId: id(change.messageId, `${at}.messageId`) };
	}
}

export function parseChanges(value: unknown): Change[] {
	if (!Array.isArray(value) || value.length > MAX_CHANGES) return fail(`changes is not a list of at most ${MAX_CHANGES}`);
	const changes = value.map((change, index) => parseChange(change, `changes[${index}]`));
	const bytes = changes.reduce((sum, change) => sum + Buffer.byteLength(change.type === "chat.upsert" ? change.title : change.type === "message.upsert" ? change.text : ""), 0);
	return bytes <= MAX_BATCH_TEXT_BYTES ? changes : fail(`changes hold more than ${MAX_BATCH_TEXT_BYTES} bytes of text`);
}

export function parseFamilyBatch(value: unknown): FamilyBatch {
	const batch = record(value, ["v", "ownerId", "familyId", "seq", "changes"], "batch");
	if (batch.v !== 1) return fail("batch.v is not 1");
	if (!Number.isSafeInteger(batch.seq) || (batch.seq as number) < 1) return fail("batch.seq is not a positive safe integer");
	return { v: 1, ownerId: parseOwnerId(batch.ownerId), familyId: parseFamilyId(batch.familyId), seq: batch.seq as number, changes: parseChanges(batch.changes) };
}

export const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

/** A chat's content revision. The gateway computes it from current source truth, mapped as the producer maps it. */
export const chatRevision = (chat: { agentId: string; title: string; archived: boolean }): string => sha256(JSON.stringify([chat.agentId, chat.title, chat.archived]));

/** A message's content revision, computed as `chatRevision` is. */
export const messageRevision = (message: { role: "user" | "assistant"; text: string }): string => sha256(JSON.stringify([message.role, message.text]));
