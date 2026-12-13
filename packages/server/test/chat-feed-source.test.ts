import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { chatFeedPartitionId, chatFeedSource } from "../src/chat-feed-source.ts";

const OWNER = "o_ada";
const CHAT = "11111111-1111-4111-8111-111111111111";

/** A pool stand-in answering the feed function with the rows given, no server needed. */
function fakePool(rows: Record<string, unknown>[]) {
	return {
		query: async () => ({ rows }),
	} as unknown as Pool;
}

const base = {
	owner_seq: "7",
	announced_at: new Date("2026-01-01T00:00:07Z"),
	chat_id: CHAT,
	title: "Greeting",
	unread: false,
	updated_at: new Date("2026-01-01T00:00:06Z"),
	created_at: new Date("2026-01-01T00:00:00Z"),
	response_at: null,
	archived: false,
	agent_id: null,
	agent_name: null,
	model: null,
};

describe("chatFeedSource", () => {
	it("announces a listed chat as chat.meta", async () => {
		const source = chatFeedSource(fakePool([{ ...base, found: true, deleted: false }]));
		const commits = await source.commitsAfter(OWNER, chatFeedPartitionId(OWNER), 1, 0, 10);
		expect(commits).toHaveLength(1);
		expect(commits[0]!.commitSeq).toBe(7n);
		expect(commits[0]!.events).toHaveLength(1);
		expect(commits[0]!.events[0]).toMatchObject({ eventKind: "chat.meta", publicChatId: CHAT, payload: { title: "Greeting" } });
	});

	it("announces a deleted chat as chat.deleted, so its sidebar row is removed instead of ghosted", async () => {
		const source = chatFeedSource(fakePool([{ ...base, found: true, deleted: true }]));
		const commits = await source.commitsAfter(OWNER, chatFeedPartitionId(OWNER), 1, 0, 10);
		expect(commits[0]!.events).toHaveLength(1);
		expect(commits[0]!.events[0]).toMatchObject({ eventKind: "chat.deleted", publicChatId: CHAT, commitSeq: 7n });
	});

	it("announces a vanished chat (not found) as chat.deleted too", async () => {
		const source = chatFeedSource(fakePool([{ ...base, found: false, deleted: false, title: null }]));
		const commits = await source.commitsAfter(OWNER, chatFeedPartitionId(OWNER), 1, 0, 10);
		expect(commits[0]!.events[0]).toMatchObject({ eventKind: "chat.deleted", publicChatId: CHAT });
	});
});
