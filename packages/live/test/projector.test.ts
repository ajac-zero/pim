import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type OutboxSource, tableOutboxSource } from "../src/projections/outbox-source.ts";
import { MemoryEventLog } from "../src/server/log-store.ts";
import { Projector } from "../src/projections/projector.ts";
import type { Pulse } from "../src/server/pulse.ts";
import { sidebarPage, transcriptPage } from "../src/projections/snapshots.ts";
import { withOwner } from "../src/owner-tx.ts";
import { type Database, POSTGRES, startPostgres, describeWith } from "./support/infra.ts";
import { ADA, C1, C2, GRACE, Outbox, P1, P2, P3, assistant, entry, reset, user } from "./support/fixtures.ts";

const live = describeWith(!!POSTGRES);

live("projections over PostgreSQL", () => {
	let db: Database;
	let outbox: Outbox;
	beforeAll(async () => {
		db = await startPostgres();
		outbox = new Outbox(db.admin);
	});
	afterAll(() => db?.stop());
	beforeEach(async () => {
		await reset(db.admin);
		outbox.reset();
	});

	const views = async () => ({
		transcript: (await db.admin.query("SELECT owner_id, stream_kind, chat_id, entry_id, position, partial, message, ui_state FROM pim_projection.chat_transcript_projection ORDER BY owner_id, chat_id, position")).rows,
		sidebar: (await db.admin.query("SELECT owner_id, chat_id, title, busy, unread, stalled, updated_at, summary FROM pim_projection.sidebar_session_projection ORDER BY owner_id, chat_id")).rows,
		coding: (await db.admin.query("SELECT owner_id, thread_id, title, harness, state, running, unread, updated_at, summary FROM pim_projection.coding_thread_projection ORDER BY owner_id, thread_id")).rows,
	});

	async function history() {
		await outbox.entry(P1, ADA, C1, user(10, "hello"));
		await outbox.commit(P1, ADA, C1, "chat.meta", { title: "Greeting", busy: true, updatedAt: 5 });
		await outbox.entry(P1, ADA, C1, assistant(11, "Hi th"), true);
		await outbox.entry(P1, ADA, C1, assistant(11, "Hi there", [{ type: "toolCall", id: "call-1", name: "say", arguments: { a: 1 } }]));
		await outbox.entry(P1, ADA, C1, entry(12, "pi.message", { role: "toolResult", toolCallId: "call-1", toolName: "say", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 1012 }));
		await outbox.entry(P1, ADA, C1, entry(13, "pi.compaction", { role: "user", content: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nThey said hello.\n</summary>", timestamp: 1013 }));
		await outbox.commit(P1, ADA, C1, "chat.ui_state", { entryId: "11", block: "form", state: { picked: 2 } });
		await outbox.commit(P1, ADA, C1, "chat.meta", { busy: false, stalled: false, updatedAt: 9, summary: { agent: "Pim" } });
		await outbox.entry(P2, ADA, C2, user(20, "other chat"));
		await outbox.commit(P2, ADA, C2, "chat.meta", { title: "Second", updatedAt: 7 });
		await outbox.commit(P2, ADA, C2, "coding.thread", { threadId: "k1", title: "Fix bug", harness: "pi", state: "working", running: true, updatedAt: 8 });
		await outbox.commit(P2, ADA, C2, "chat.entry", { stream: "coding", threadId: "k1", entry: assistant(30, "patched") });
		await outbox.entry(P3, GRACE, C1, user(10, "grace's own c1"));
		await outbox.commit(P3, GRACE, C1, "runtime.something_else", { ignored: true });
	}

	it("projects messages with the shared transcript's fidelity, replacing a partial with its final message", async () => {
		await history();
		await new Projector(db.pool).drainAll();
		const page = await transcriptPage(db.pool, ADA, C1);
		expect(page.messages.map((message) => [message.id, message.role, message.partial])).toEqual([
			["10", "user", false],
			["11", "assistant", false],
			["12", "tool", false],
			["13", "notice", false],
		]);
		expect(page.messages[1]!.parts.map((part) => part.type)).toEqual(["text", "tool-call"]);
		expect((page.messages[1]!.parts[0] as { text: string }).text).toBe("Hi there");
		expect(page.messages[2]!.parts[0]).toMatchObject({ type: "tool-result", id: "call-1", error: false });
		expect(page.messages[3]).toMatchObject({ compaction: true, parts: [{ type: "text", text: "They said hello." }] });
		expect(page.messages[1]!.uiState).toEqual({ form: { picked: 2 } });
		// The same chat id under another owner is that owner's own.
		expect((await transcriptPage(db.pool, GRACE, C1)).messages.map((m) => (m.parts[0] as { text: string }).text)).toEqual(["grace's own c1"]);
		expect((await transcriptPage(db.pool, ADA, "k1", { kind: "coding" })).messages.map((m) => m.id)).toEqual(["30"]);
		// The page's cursor is the cursor of the topic's newest row, in the canonical form.
		expect(page.liveCursor).toBe(`${P1}:1:7`);
	});

	it("keeps the model an assistant message recorded, on the partial that shows it streaming and on the stored page, and none for one that recorded none", async () => {
		const recorded = (id: number, fields: Record<string, unknown>) => entry(id, "pi.message", { role: "assistant", content: [{ type: "text", text: "Hi" }], stopReason: "stop", timestamp: 1000 + id, ...fields });
		await outbox.entry(P1, ADA, C1, user(10, "hello"));
		await outbox.entry(P1, ADA, C1, recorded(-1, { provider: "ai-gateway", model: "gemini-4-neon" }), true);
		await outbox.entry(P1, ADA, C1, recorded(11, { provider: "openai", model: "gpt-6-sol", responseModel: "gpt-6-sol-2" }));
		await outbox.entry(P1, ADA, C1, recorded(12, {}));
		await new Projector(db.pool).drainAll();
		const page = await transcriptPage(db.pool, ADA, C1);
		expect(page.messages.map((message) => [message.id, message.model ?? null])).toEqual([
			["-1", { provider: "ai-gateway", model: "gemini-4-neon" }],
			["10", null],
			["11", { provider: "openai", model: "gpt-6-sol", served: "gpt-6-sol-2" }],
			["12", null],
		]);
	});

	it("keeps the provenance the server worked out with the message it is for, on the streaming partial and the stored message, so a page of older messages carries it as well as the newest", async () => {
		const neon = { provider: "ai-gateway", model: "gemini-4-neon" };
		const behind = { emitter: neon, contributors: [{ provider: "openai", model: "gpt-6-sol" }, neon], complete: true };
		const send = (id: number, call: string) => entry(id, "pi.message", { role: "assistant", content: [{ type: "toolCall", id: call, name: "say", arguments: { message: "Hi" } }], stopReason: "toolUse", timestamp: 1000 + id });
		await outbox.entry(P1, ADA, C1, user(10, "hello"));
		await outbox.commit(P1, ADA, C1, "chat.entry", { entry: send(-1, "c1"), partial: true, provenance: { c1: behind } });
		await outbox.commit(P1, ADA, C1, "chat.entry", { entry: send(11, "c1"), replaces: "-1", provenance: { c1: behind } });
		await outbox.entry(P1, ADA, C1, send(12, "c2"));
		await new Projector(db.pool).drainAll();
		const whole = (await transcriptPage(db.pool, ADA, C1)).messages;
		const provenance = (m: (typeof whole)[number]) => (m.role === "assistant" ? m.parts.map((part) => ("provenance" in part ? part.provenance : undefined))[0] : undefined);
		expect(whole.map((m) => [m.id, provenance(m) ?? null])).toEqual([
			["10", null],
			["11", behind],
			["12", null],
		]);
		// An older page reads it from the stored row, not from the newest messages around it.
		const newest = await transcriptPage(db.pool, ADA, C1, { limit: 2 });
		const older = await transcriptPage(db.pool, ADA, C1, { limit: 2, before: newest.nextBefore });
		expect(newest.messages.map((m) => [m.id, provenance(m) ?? null])).toEqual([
			["11", behind],
			["12", null],
		]);
		expect(older.messages.map((m) => [m.id, provenance(m) ?? null])).toEqual([["10", null]]);
	});

	it("keeps the provenance of a reply with the message it is the text of, and the mark that it was written in plain text", async () => {
		const neon = { provider: "ai-gateway", model: "gemini-4-neon" };
		const behind = { emitter: neon, contributors: [neon], complete: true };
		const said = (id: number) => entry(id, "pi.message", { role: "assistant", content: [{ type: "text", text: "Hi" }], stopReason: "stop", directReply: true, timestamp: 1000 + id });
		await outbox.entry(P1, ADA, C1, user(10, "hello"));
		await outbox.commit(P1, ADA, C1, "chat.entry", { entry: said(11), replyProvenance: behind });
		await outbox.entry(P1, ADA, C1, said(12));
		await new Projector(db.pool).drainAll();
		const whole = (await transcriptPage(db.pool, ADA, C1)).messages;
		expect(whole.map((m) => [m.id, m.role === "assistant" ? (m.directReply ?? null) : null, m.role === "assistant" ? (m.provenance ?? null) : null])).toEqual([
			["10", null, null],
			["11", true, behind],
			["12", true, null],
		]);
	});

	it("is idempotent: applying commits again, from one projector or two at once, changes nothing", async () => {
		await history();
		const events = new MemoryEventLog({ pool: db.pool });
		const a = new Projector(db.pool, { log: events });
		const b = new Projector(db.pool, { log: events });
		const applied = await Promise.all([a.drain(ADA, P1), b.drain(ADA, P1), a.drain(ADA, P2), b.drain(ADA, P2), a.drain(GRACE, P3)]);
		expect(applied.reduce((sum, n) => sum + n, 0)).toBe(14);
		const first = await views();
		const heads = async () => (await db.admin.query("SELECT sum(head_seq)::int AS n FROM pim_projection.live_stream_heads")).rows[0].n;
		const log = await heads();
		expect(await a.drainAll()).toBe(0);
		const rows = (await db.admin.query("SELECT * FROM pim_runtime.runtime_outbox WHERE partition_id = $1", [P1])).rows;
		for (const row of rows) {
			const again = await a.apply({ partitionId: row.partition_id, commitSeq: BigInt(row.commit_seq), projectionVersion: 1, ownerId: row.owner_id, publicChatId: row.public_chat_id, conversationId: 1, eventKind: row.event_kind, payload: row.payload, committedAt: row.committed_at.toISOString() });
			expect(again).toBe(false);
		}
		expect(await views()).toEqual(first);
		expect(await heads()).toBe(log);
		// Stream seqs are dense per topic, and the head row names the newest event's cursor.
		const seqs = (await events.read(ADA, `chat:${C1}`, 0, 1_000)).map((event) => event.seq);
		expect(seqs.length).toBeGreaterThan(0);
		expect(seqs).toEqual(seqs.map((_: number, index: number) => index + 1));
		const newest = (await events.read(ADA, `chat:${C1}`, 0, 1_000)).at(-1)!;
		expect((await db.admin.query("SELECT head_seq::int AS seq, partition_id, projection_version, commit_seq::text AS commit_seq FROM pim_projection.live_stream_heads WHERE owner_id = $1 AND topic = $2", [ADA, `chat:${C1}`])).rows).toEqual([{ seq: newest.seq, partition_id: newest.cursor.partitionId, projection_version: 1, commit_seq: newest.cursor.commitSeq.toString() }]);
	});

	it("reads the snapshot cursors of a chat and the sidebar from live_stream_heads, not from any event log", async () => {
		await outbox.entry(P1, ADA, C1, user(10, "hello"));
		await outbox.commit(P1, ADA, C1, "chat.meta", { title: "Greeting", updatedAt: 5 });
		await new Projector(db.pool).drainAll();
		expect((await transcriptPage(db.pool, ADA, C1)).liveCursor).toBe(`${P1}:1:1`);
		expect((await sidebarPage(db.pool, ADA)).liveCursor).toBe(`${P1}:1:2`);
		const head = (await db.admin.query("SELECT head_seq::int AS seq, partition_id, projection_version, commit_seq::int AS commit_seq FROM pim_projection.live_stream_heads WHERE owner_id = $1 AND topic = $2", [ADA, `chat:${C1}`])).rows;
		expect(head).toEqual([{ seq: 1, partition_id: P1, projection_version: 1, commit_seq: 1 }]);
		// A head row written before the cursor columns existed names no cursor, and so no snapshot position.
		await db.admin.query("UPDATE pim_projection.live_stream_heads SET partition_id = NULL, projection_version = NULL, commit_seq = NULL WHERE topic = 'sidebar'");
		expect((await sidebarPage(db.pool, ADA)).liveCursor).toBeNull();
	});

	it("keeps the projection when the event log cannot be written, and still publishes the hint", async () => {
		await outbox.entry(P1, ADA, C1, user(10, "hello"));
		const published: string[] = [];
		const pulse = { publish: async (topic: string) => void published.push(topic) } as unknown as Pulse;
		const failing = { append: async () => Promise.reject(new Error("nats is down")), bounds: async () => ({ head: 0, min: null }), read: async () => [], heads: async () => new Map(), resolve: async () => ({ missing: "expired" as const }) };
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await new Projector(db.pool, { pulse, log: failing }).drainAll()).toBe(1);
			expect(warn).toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
		expect((await views()).transcript).toHaveLength(1);
		expect(published).toContain(`chat:${C1}`);
		expect((await db.admin.query("SELECT head_seq::int AS seq FROM pim_projection.live_stream_heads WHERE topic = $1", [`chat:${C1}`])).rows).toEqual([{ seq: 1 }]);
	});

	it("clears the owner's event log when it rebuilds", async () => {
		await outbox.entry(P1, ADA, C1, user(10, "hello"));
		const events = new MemoryEventLog({ pool: db.pool });
		const projector = new Projector(db.pool, { log: events });
		await projector.drainAll();
		await events.append(ADA, { topic: "stale", seq: 7, cursor: { partitionId: P1, projectionVersion: 1, commitSeq: 99n }, kind: "x", replaceableKey: null, data: {} });
		await projector.rebuild(ADA);
		expect(await events.read(ADA, "stale", 0, 10)).toEqual([]);
		expect((await events.read(ADA, `chat:${C1}`, 0, 10)).map((e) => e.seq)).toEqual([1]);
	});

	it("rebuilds identical views from the outbox alone, with no effect repeated", async () => {
		await history();
		const projector = new Projector(db.pool);
		await projector.drainAll();
		const before = await views();
		const outboxRows = (await db.admin.query("SELECT * FROM pim_runtime.runtime_outbox ORDER BY partition_id, commit_seq")).rows;
		await db.admin.query("INSERT INTO pim_runtime.effects_ledger (what) VALUES ('model call billed once'), ('tool ran once')");
		// Truncate every projection table, as an operator would, then replay.
		await db.admin.query("TRUNCATE pim_projection.chat_transcript_projection, pim_projection.sidebar_session_projection, pim_projection.coding_thread_projection, pim_projection.live_stream_heads, pim_projection.projection_applied, pim_projection.projection_watermarks");
		expect(await views()).toEqual({ transcript: [], sidebar: [], coding: [] });
		await projector.drainAll();
		expect(await views()).toEqual(before);
		// The rebuild command does the same, owner by owner, as the Live role, with no TRUNCATE.
		expect(await projector.rebuild(ADA)).toBe(12);
		expect(await projector.rebuild(GRACE)).toBe(2);
		expect(await views()).toEqual(before);
		expect((await db.admin.query("SELECT * FROM pim_runtime.runtime_outbox ORDER BY partition_id, commit_seq")).rows).toEqual(outboxRows);
		expect((await db.admin.query("SELECT what FROM pim_runtime.effects_ledger ORDER BY id")).rows.map((row) => row.what)).toEqual(["model call billed once", "tool ran once"]);
	});

	it("rebuilds without deadlocking when another projector drains the same owner concurrently", async () => {
		await history();
		const a = new Projector(db.pool);
		const b = new Projector(db.pool);
		await a.drainAll();
		const expected = await views();
		let draining = true;
		const drainer = (async () => {
			while (draining) await b.drainAll();
		})();
		try {
			for (let round = 0; round < 10; round++) {
				await a.rebuild(ADA);
			}
		} finally {
			draining = false;
			await drainer;
		}
		await a.drainAll();
		expect(await views()).toEqual(expected);
	});

	it("stops a stale drain batch when a rebuild resets the watermark mid-batch from mark 0 or a non-zero mark", async () => {
		const deferred = () => {
			let resolve!: () => void;
			const promise = new Promise<void>((r) => (resolve = r));
			return { promise, resolve };
		};
		const pauseOn = (cursorSuffix: string, reached: ReturnType<typeof deferred>, gate: ReturnType<typeof deferred>): Pulse => ({
			async publish(_topic, hint) {
				if (hint.cursor.endsWith(cursorSuffix)) {
					reached.resolve();
					await gate.promise;
				}
			},
			subscribe: () => () => {},
			async publishRevocation() {},
			onRevocation: () => () => {},
			async publishNotice() {},
			subscribeNotices: () => () => {},
			async publishSay() {},
			onSay: () => () => {},
			async close() {},
		});

		// Case 1: batch starts at mark 0, applies commit 1, then rebuild clears projections before commit 2 runs.
		await outbox.entry(P1, ADA, C1, user(1, "c1"));
		await outbox.entry(P1, ADA, C1, user(2, "c2"));
		await outbox.entry(P1, ADA, C1, user(3, "c3"));
		const hit1 = deferred();
		const resume2 = deferred();
		const staleFromZero = new Projector(db.pool, { pulse: pauseOn(":1", hit1, resume2) });
		const drainingZero = staleFromZero.drain(ADA, P1);
		await hit1.promise;
		// Interleave rebuild's delete phase (holding rebuild's own drain paused before applying commit 1).
		const holdRebuildSource = tableOutboxSource(db.pool);
		const rebuildReadyToDrain = deferred();
		const allowRebuildDrain = deferred();
		const rebuilderZero = new Projector(db.pool, {
			source: {
				...holdRebuildSource,
				partitionsOf: async (owner, version) => {
					rebuildReadyToDrain.resolve();
					await allowRebuildDrain.promise;
					return holdRebuildSource.partitionsOf(owner, version);
				},
			},
		});
		const rebuildingZero = rebuilderZero.rebuild(ADA);
		await rebuildReadyToDrain.promise;
		// Watermark is now cleared (0); resuming stale commit 2 must detect the reset and stop instead of applying commit 2 ahead of commit 1.
		resume2.resolve();
		expect(await drainingZero).toBe(1);
		expect((await db.admin.query("SELECT commit_seq FROM pim_projection.projection_applied WHERE owner_id = $1 ORDER BY commit_seq", [ADA])).rows).toEqual([]);
		expect((await db.admin.query("SELECT projected_seq FROM pim_projection.projection_watermarks WHERE owner_id = $1", [ADA])).rows).toEqual([]);
		allowRebuildDrain.resolve();
		expect(await rebuildingZero).toBe(3);
		expect((await transcriptPage(db.pool, ADA, C1)).messages.map((m) => m.id)).toEqual(["1", "2", "3"]);

		// Case 2: batch starts at non-zero mark (2), applies commits 3 and 4, then rebuild resets and drains only through 2 before stale commit 5 resumes.
		await reset(db.admin);
		outbox.reset();
		for (let i = 1; i <= 5; i++) await outbox.entry(P1, ADA, C1, user(i, `m${i}`));
		// Project only commits 1..2 initially.
		const table = tableOutboxSource(db.pool);
		const seedTwo = new Projector(db.pool, {
			source: { ...table, commitsAfter: async (owner, partition, version, after, limit) => (await table.commitsAfter(owner, partition, version, after, limit)).filter((c) => Number(c.commitSeq) <= 2) },
		});
		expect(await seedTwo.drain(ADA, P1)).toBe(2);
		const hit4 = deferred();
		const resume5 = deferred();
		const staleFromTwo = new Projector(db.pool, { pulse: pauseOn(":4", hit4, resume5) });
		const drainingFromTwo = staleFromTwo.drain(ADA, P1);
		await hit4.promise;
		// Rebuild resets to 0 and pauses after re-applying commits 1..2 (watermark back at 2 == initial batch mark, but behind expected predecessor 4).
		const rebuildAt2 = deferred();
		const allowRebuildRest = deferred();
		const rebuilderTwo = new Projector(db.pool, { pulse: pauseOn(":2", rebuildAt2, allowRebuildRest) });
		const rebuildingTwo = rebuilderTwo.rebuild(ADA);
		await rebuildAt2.promise;
		// Resuming stale commit 5 must see current watermark 2 < expected predecessor 4 and stop without jumping the watermark to 5 or skipping 3..4.
		resume5.resolve();
		expect(await drainingFromTwo).toBe(2);
		expect((await db.admin.query("SELECT commit_seq::int FROM pim_projection.projection_applied WHERE owner_id = $1 ORDER BY commit_seq", [ADA])).rows.map((r) => r.commit_seq)).toEqual([1, 2]);
		expect((await db.admin.query("SELECT projected_seq::int FROM pim_projection.projection_watermarks WHERE owner_id = $1", [ADA])).rows[0]?.projected_seq).toBe(2);
		allowRebuildRest.resolve();
		expect(await rebuildingTwo).toBe(5);
		expect((await transcriptPage(db.pool, ADA, C1)).messages.map((m) => m.id)).toEqual(["1", "2", "3", "4", "5"]);
	});

	it("waits at a gap in a partition's commits instead of skipping it", async () => {
		await outbox.commit(P1, ADA, C1, "chat.meta", { title: "a" });
		await db.admin.query("INSERT INTO pim_runtime.runtime_outbox (partition_id, commit_seq, projection_version, owner_id, public_chat_id, conversation_id, event_kind, payload) VALUES ($1, 3, 1, $2, $3, 1, 'chat.meta', '{\"title\":\"c\"}')", [P1, ADA, C1]);
		const projector = new Projector(db.pool);
		expect(await projector.drainAll()).toBe(1);
		expect((await projector.lag())[0]).toMatchObject({ projectedSeq: 1, maxCommitSeq: 3, lagCommits: 2 });
		await db.admin.query("INSERT INTO pim_runtime.runtime_outbox (partition_id, commit_seq, projection_version, owner_id, public_chat_id, conversation_id, event_kind, payload) VALUES ($1, 2, 1, $2, $3, 1, 'chat.meta', '{\"title\":\"b\"}')", [P1, ADA, C1]);
		expect(await projector.drainAll()).toBe(2);
		expect((await views()).sidebar[0]!.title).toBe("c");
	});

	it("a projector scoped to one owner projects only that owner's commits, in drainAll, drain, apply, lag and rebuild", async () => {
		await outbox.entry(P1, ADA, C1, user(10, "ada's message"));
		await outbox.entry(P3, GRACE, C1, user(10, "grace's message"));
		const scoped = new Projector(db.pool, { ownerId: ADA });
		expect(await scoped.drainAll()).toBe(1);
		// Grace's commit is untouched: no projection, no watermark, and lag does not report it.
		expect(JSON.stringify((await transcriptPage(db.pool, ADA, C1)).messages)).toContain("ada's message");
		expect((await transcriptPage(db.pool, GRACE, C1)).messages).toEqual([]);
		expect((await scoped.lag()).map((row) => row.ownerId)).toEqual([ADA]);
		// Direct drains and applies for the other owner are no-ops.
		expect(await scoped.drain(GRACE, P3)).toBe(0);
		const [graceRow] = (await db.admin.query("SELECT * FROM pim_runtime.runtime_outbox WHERE owner_id = $1", [GRACE])).rows;
		expect(await scoped.apply({ partitionId: graceRow.partition_id, commitSeq: BigInt(graceRow.commit_seq), projectionVersion: 1, ownerId: graceRow.owner_id, publicChatId: graceRow.public_chat_id, conversationId: 1, eventKind: graceRow.event_kind, payload: graceRow.payload, committedAt: graceRow.committed_at.toISOString() })).toBe(false);
		expect(await scoped.rebuild(GRACE)).toBe(0);
		expect((await transcriptPage(db.pool, GRACE, C1)).messages).toEqual([]);
		// An unscoped projector still projects Grace's commit afterwards.
		expect(await new Projector(db.pool).drainAll()).toBe(1);
		expect(JSON.stringify((await transcriptPage(db.pool, GRACE, C1)).messages)).toContain("grace's message");
	});

	it("projects text with a NUL, which jsonb refuses, and a partition that fails does not hold back the others", async () => {
		// The runtime keeps records as text, which holds a NUL; this fixture's outbox is jsonb, so the source puts the NULs back in.
		await outbox.entry(P1, ADA, C1, entry(10, "pi.message", { role: "toolResult", toolCallId: "call-1", toolName: "shell", content: [{ type: "text", text: "page<NUL>1" }], isError: false, timestamp: 1010 }));
		await outbox.commit(P1, ADA, C1, "chat.meta", { title: "a<NUL>b", busy: false, summary: { last: "<NUL>" } });
		await outbox.commit(P2, ADA, C2, "chat.meta", { title: "unreadable" });
		await outbox.entry(P3, GRACE, C1, user(10, "after the broken partition"));
		const table = tableOutboxSource(db.pool);
		const source: OutboxSource = {
			...table,
			commitsAfter: async (owner, partition, version, after, limit) => {
				if (partition === P2) throw new Error("unreadable commit");
				const commits = await table.commitsAfter(owner, partition, version, after, limit);
				return commits.map((c) => ({ ...c, events: c.events.map((e) => ({ ...e, payload: JSON.parse(JSON.stringify(e.payload).replaceAll("<NUL>", "\\u0000")) })) }));
			},
		};
		await expect(new Projector(db.pool, { source }).drainAll()).rejects.toThrow("unreadable commit");
		const { transcript, sidebar } = await views();
		expect(transcript.map((row) => [row.owner_id, JSON.stringify(row.message)])).toEqual([
			[ADA, expect.stringContaining('"page1"')],
			[GRACE, expect.stringContaining("after the broken partition")],
		]);
		expect(sidebar.map((row) => row.title)).toEqual(["ab"]);
	});

	it("keeps an owner's rows from every other owner, and from a connection that set none, by row-level security", async () => {
		await history();
		await new Projector(db.pool).drainAll();
		const count = (owner: string | null) =>
			db.pool.connect().then(async (client) => {
				try {
					await client.query("BEGIN");
					if (owner) await client.query("SELECT set_config('pim.owner_id', $1, true)", [owner]);
					const rows = await client.query("SELECT (SELECT count(*) FROM pim_projection.chat_transcript_projection)::int AS t, (SELECT count(*) FROM pim_projection.live_stream_heads)::int AS l");
					await client.query("ROLLBACK");
					return rows.rows[0] as { t: number; l: number };
				} finally {
					client.release();
				}
			});
		expect(await count(null)).toEqual({ t: 0, l: 0 });
		expect((await count(GRACE)).t).toBe(1);
		expect((await count(ADA)).t).toBe(6);
		// Writing another owner's row fails, whatever the statement says.
		await expect(withOwner(db.pool, GRACE, (client) => client.query("INSERT INTO pim_projection.live_stream_heads (owner_id, topic, head_seq) VALUES ($1, 'sidebar', 1)", [ADA]))).rejects.toThrow(/row-level security/);
	});

	it("reports projection lag in commits and in age", async () => {
		let now = Date.parse("2026-01-01T00:00:10Z");
		const projector = new Projector(db.pool, { now: () => now });
		await outbox.commit(P1, ADA, C1, "chat.meta", { title: "a" }, "2026-01-01T00:00:01Z");
		for (let i = 0; i < 8; i++) await outbox.commit(P1, ADA, C1, "chat.meta", { title: "b" }, "2026-01-01T00:00:04Z");
		const [first] = (await db.admin.query("SELECT * FROM pim_runtime.runtime_outbox WHERE commit_seq = 1")).rows;
		await projector.apply({ partitionId: first.partition_id, commitSeq: 1n, projectionVersion: 1, ownerId: first.owner_id, publicChatId: first.public_chat_id, conversationId: 1, eventKind: "chat.meta", payload: first.payload, committedAt: first.committed_at.toISOString() });
		expect(await projector.lag()).toEqual([{ ownerId: ADA, partitionId: P1, maxCommitSeq: 9, projectedSeq: 1, lagCommits: 8, oldestUnprojectedAgeMs: 6000 }]);
		now += 1000;
		await projector.drainAll();
		expect(await projector.lag()).toEqual([{ ownerId: ADA, partitionId: P1, maxCommitSeq: 9, projectedSeq: 9, lagCommits: 0, oldestUnprojectedAgeMs: 0 }]);
	});

	it("pages the sidebar and transcripts, and a page's liveCursor is the newest row it reflects", async () => {
		for (let index = 0; index < 7; index++) await outbox.commit(P1, ADA, `00000000-0000-4000-8000-00000000000${index}`, "chat.meta", { title: `Chat ${index}`, updatedAt: 100 + (index % 3) });
		for (let id = 1; id <= 5; id++) await outbox.entry(P2, ADA, C2, user(id, `m${id}`));
		await new Projector(db.pool).drainAll();
		const seen: string[] = [];
		let after: string | null = null;
		let pages = 0;
		do {
			const page = await sidebarPage(db.pool, ADA, { after, limit: 3 });
			seen.push(...page.sessions.map((row) => row.chatId));
			after = page.nextAfter;
			expect(page.liveCursor).toBe(`${P1}:1:7`);
			pages++;
		} while (after);
		expect(pages).toBe(3);
		expect(new Set(seen).size).toBe(7);
		expect((await sidebarPage(db.pool, ADA, { limit: 1 })).sessions[0]!.updatedAt).toBe(102);
		const newest = await transcriptPage(db.pool, ADA, C2, { limit: 2 });
		expect(newest.messages.map((m) => m.id)).toEqual(["4", "5"]);
		expect(newest.liveCursor).toBe(`${P2}:1:5`);
		const older = await transcriptPage(db.pool, ADA, C2, { limit: 2, before: newest.nextBefore });
		expect(older.messages.map((m) => m.id)).toEqual(["2", "3"]);
		expect((await transcriptPage(db.pool, ADA, C2, { limit: 2, before: older.nextBefore })).nextBefore).toBeNull();
		// A topic with no events has no cursor: a client subscribes from the start.
		expect((await transcriptPage(db.pool, GRACE, C2)).liveCursor).toBeNull();
	});

	it("projects a commit with several events in one transaction: one log row per topic, a final message replacing its partial", async () => {
		const at = (commitSeq: bigint, events: { eventKind: string; payload: Record<string, unknown> }[]) => ({
			commitSeq,
			committedAt: new Date(),
			events: events.map((e) => ({ partitionId: P1, commitSeq, projectionVersion: 1, ownerId: ADA, publicChatId: C1, conversationId: 1, committedAt: new Date().toISOString(), ...e })),
		});
		const commits = [
			at(1n, [{ eventKind: "chat.entry", payload: { entry: entry(-1, "pi.assistant", { role: "assistant", content: [{ type: "text", text: "Hel" }], stopReason: "pending", timestamp: 1 }), partial: true, position: 11 } }]),
			at(2n, [
				{ eventKind: "chat.entry", payload: { entry: assistant(11, "Hello"), replaces: "-1" } },
				{ eventKind: "chat.entry", payload: { entry: entry(12, "pi.message", { role: "toolResult", toolCallId: "c", toolName: "t", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 12 }) } },
				{ eventKind: "chat.meta", payload: { busy: false, updatedAt: 5 } },
			]),
			at(3n, []),
		];
		const source = {
			partitions: async () => [{ ownerId: ADA, partitionId: P1 }],
			partitionsOf: async () => [P1],
			commitsAfter: async (_o: string, _p: string, _v: number, after: number) => commits.filter((c) => Number(c.commitSeq) > after),
			heads: async () => [{ ownerId: ADA, partitionId: P1, maxSeq: 3 }],
			oldestAfter: async () => null,
		};
		const events = new MemoryEventLog({ pool: db.pool });
		const projector = new Projector(db.pool, { source, log: events });
		expect(await projector.drainAll()).toBe(3);
		const page = await transcriptPage(db.pool, ADA, C1);
		expect(page.messages.map((m) => [m.id, m.partial])).toEqual([["11", false], ["12", false]]);
		const held = [...(await events.read(ADA, `chat:${C1}`, 0, 100)), ...(await events.read(ADA, "sidebar", 0, 100))];
		const log = held.map((e) => ({ topic: e.topic, commit_seq: e.cursor.commitSeq.toString(), event_kind: e.kind, replaceable_key: e.replaceableKey })).sort((x, y) => Number(x.commit_seq) - Number(y.commit_seq) || x.topic.localeCompare(y.topic));
		expect(log).toEqual([
			{ topic: `chat:${C1}`, commit_seq: "1", event_kind: "message.partial", replaceable_key: "entry:-1" },
			{ topic: `chat:${C1}`, commit_seq: "2", event_kind: "batch", replaceable_key: null },
			{ topic: "sidebar", commit_seq: "2", event_kind: "sidebar.summary", replaceable_key: `chat:${C1}` },
		]);
		const batch = held.find((e) => e.cursor.commitSeq === 2n && e.topic === `chat:${C1}`)!.data as { events: { kind: string; data: { replaces?: string } }[] };
		expect(batch.events.map((e: { kind: string; data: { replaces?: string } }) => [e.kind, e.data.replaces])).toEqual([["message", "-1"], ["message", undefined]]);
		// A commit with no events still moves the watermark, so the next one is not waiting on a hole.
		expect((await projector.lag())[0]).toMatchObject({ projectedSeq: 3, lagCommits: 0 });
		expect(await projector.rebuild(ADA)).toBe(3);
		expect((await transcriptPage(db.pool, ADA, C1)).messages.map((m) => m.id)).toEqual(["11", "12"]);
	});

	it("removes a deleted chat from the sidebar and transcript projections, and says so in the log", async () => {
		await outbox.entry(P1, ADA, C1, user(10, "hello"));
		await outbox.commit(P1, ADA, C1, "chat.meta", { title: "Greeting", updatedAt: 5 });
		const events = new MemoryEventLog({ pool: db.pool });
		await new Projector(db.pool, { log: events }).drainAll();
		expect((await views()).sidebar.map((row) => row.chat_id)).toEqual([C1]);
		expect((await sidebarPage(db.pool, ADA)).sessions.map((s) => s.chatId)).toEqual([C1]);

		await outbox.commit(P1, ADA, C1, "chat.deleted", {});
		await new Projector(db.pool, { log: events }).drainAll();
		const after = await views();
		expect(after.sidebar).toEqual([]);
		expect(after.transcript).toEqual([]);
		expect((await sidebarPage(db.pool, ADA)).sessions).toEqual([]);
		const log = (await events.read(ADA, "sidebar", 0, 100)).filter((e) => e.kind === "sidebar.deleted");
		expect(log.map((e) => [e.topic, e.kind, e.data])).toEqual([["sidebar", "sidebar.deleted", { chatId: C1 }]]);
	});

	describe("forks", () => {
		const F1 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		const F2 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
		const ids = async (chat: string, options: { before?: string | null; limit?: number } = {}) => (await transcriptPage(db.pool, ADA, chat, options)).messages.map((m) => m.id);

		async function parent() {
			for (const [id, text] of [[10, "q1"], [11, "a1"], [12, "q2"], [13, "a2"]] as const) await outbox.entry(P1, ADA, C1, id % 2 === 0 ? user(id, text) : assistant(id, text));
			await outbox.commit(P1, ADA, C1, "chat.meta", { title: "parent" });
		}

		it("projects a fork, and a fork of a fork, as links: no ancestor row is copied and the transcript reads in order", async () => {
			await parent();
			await outbox.commit(P1, ADA, F1, "chat.fork", { parentChatId: C1, parentAt: 11 });
			await outbox.entry(P1, ADA, F1, user(20, "f1 q"));
			await outbox.commit(P1, ADA, F2, "chat.fork", { parentChatId: F1, parentAt: 20 });
			await outbox.entry(P1, ADA, F2, assistant(30, "f2 a"));
			const events = new MemoryEventLog({ pool: db.pool });
			await new Projector(db.pool, { log: events }).drainAll();

			expect((await db.admin.query("SELECT chat_id, count(*)::int AS n FROM pim_projection.chat_transcript_projection GROUP BY chat_id ORDER BY chat_id")).rows).toEqual([
				{ chat_id: C1, n: 4 }, { chat_id: F1, n: 1 }, { chat_id: F2, n: 1 },
			]);
			expect((await db.admin.query("SELECT chat_id, parent_chat_id, parent_at::int AS parent_at FROM pim_projection.chat_fork_links ORDER BY chat_id")).rows).toEqual([
				{ chat_id: F1, parent_chat_id: C1, parent_at: 11 }, { chat_id: F2, parent_chat_id: F1, parent_at: 20 },
			]);
			// The fork's log holds a small link event, not the parent's history.
			expect((await events.read(ADA, `chat:${F2}`, 0, 100)).map((e) => [e.kind, JSON.stringify(e.data).length < 200])).toEqual([["chat.fork", true], ["message", true]]);
			expect(await ids(C1)).toEqual(["10", "11", "12", "13"]);
			expect(await ids(F1)).toEqual(["10", "11", "20"]);
			expect(await ids(F2)).toEqual(["10", "11", "20", "30"]);
			// Pagination across the ancestor boundary.
			const newest = await transcriptPage(db.pool, ADA, F2, { limit: 2 });
			expect(newest.messages.map((m) => m.id)).toEqual(["20", "30"]);
			const older = await transcriptPage(db.pool, ADA, F2, { limit: 2, before: newest.nextBefore });
			expect(older.messages.map((m) => m.id)).toEqual(["10", "11"]);
			expect(older.nextBefore).toBeNull();
			// Projecting the same fork again changes nothing.
			await outbox.commit(P1, ADA, F1, "chat.fork", { parentChatId: C1, parentAt: 11 });
			await new Projector(db.pool).drainAll();
			expect((await db.admin.query("SELECT count(*)::int AS n FROM pim_projection.chat_fork_links")).rows[0].n).toBe(2);
		});

		it("keeps a fork readable after its parent is deleted, and drops the parent's rows with the last fork", async () => {
			await parent();
			await outbox.commit(P1, ADA, F1, "chat.fork", { parentChatId: C1, parentAt: 11 });
			await outbox.entry(P1, ADA, F1, user(20, "f1 q"));
			await outbox.commit(P1, ADA, F1, "chat.meta", { title: "fork" });
			await outbox.commit(P1, ADA, C1, "chat.deleted", {});
			await new Projector(db.pool).drainAll();
			expect((await sidebarPage(db.pool, ADA)).sessions.map((s) => s.chatId)).toEqual([F1]);
			expect(await ids(F1)).toEqual(["10", "11", "20"]);
			expect(await ids(C1)).toEqual(["10", "11", "12", "13"]);

			await outbox.commit(P1, ADA, F1, "chat.deleted", {});
			await new Projector(db.pool).drainAll();
			expect((await views()).transcript).toEqual([]);
			expect((await db.admin.query("SELECT 1 FROM pim_projection.chat_fork_links")).rowCount).toBe(0);
		});

		it("hides an ancestor entry a fork took back, and reads chats with no link as they always did", async () => {
			await parent();
			await outbox.commit(P1, ADA, F1, "chat.fork", { parentChatId: C1, parentAt: 13 });
			await outbox.entry(P1, ADA, F1, { ...user(20, "again"), edits: [{ action: "omit", target: 12 }] } as never);
			await new Projector(db.pool).drainAll();
			expect(await ids(F1)).toEqual(["10", "11", "13", "20"]);
			expect(await ids(C1)).toEqual(["10", "11", "12", "13"]);
		});

		describe("parent omit tombstones", () => {
			const F3 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
			const resolved = async (chat: string) => (await withOwner(db.pool, ADA, (c) => c.query<{ entry_id: string; position: string }>("SELECT entry_id, position FROM pim_projection.chat_transcript_resolved($1, $2) ORDER BY position", [ADA, chat]))).rows.map((r) => r.entry_id);
			const both = async (chat: string) => {
				const page = await ids(chat);
				expect(await resolved(chat)).toEqual(page);
				return page;
			};
			const rows = async (chat: string) => (await db.admin.query("SELECT entry_id, omitted_at_seq FROM pim_projection.chat_transcript_projection WHERE chat_id = $1 ORDER BY position", [chat])).rows;
			const retry = (id: number, target: number) => outbox.entry(P1, ADA, C1, { ...user(id, "retry"), edits: [{ action: "omit", target }] } as never);

			it("keeps an entry the parent omits after a fork branched, and hides it from the parent", async () => {
				await parent();
				await outbox.commit(P1, ADA, F1, "chat.fork", { parentChatId: C1, parentAt: 13 });
				await retry(14, 12);
				await new Projector(db.pool).drainAll();
				expect(await both(C1)).toEqual(["10", "11", "13", "14"]);
				expect(await both(F1)).toEqual(["10", "11", "12", "13"]);
				expect((await rows(C1)).find((r) => r.entry_id === "12")!.omitted_at_seq).not.toBeNull();
			});

			it("hides an omitted entry from a fork made after the omit", async () => {
				await parent();
				await outbox.commit(P1, ADA, F1, "chat.fork", { parentChatId: C1, parentAt: 13 });
				await retry(14, 12);
				await outbox.commit(P1, ADA, F2, "chat.fork", { parentChatId: C1, parentAt: 14 });
				await new Projector(db.pool).drainAll();
				expect(await both(F2)).toEqual(["10", "11", "13", "14"]);
				expect(await both(F1)).toEqual(["10", "11", "12", "13"]);
			});

			it("keeps the entry for every level when the grandparent omits it after both forked, but not for a fork made later", async () => {
				await parent();
				await outbox.commit(P1, ADA, F1, "chat.fork", { parentChatId: C1, parentAt: 13 });
				await outbox.entry(P1, ADA, F1, user(20, "f1 q"));
				await outbox.commit(P1, ADA, F2, "chat.fork", { parentChatId: F1, parentAt: 20 });
				await retry(14, 12);
				await outbox.commit(P1, ADA, F3, "chat.fork", { parentChatId: F1, parentAt: 20 });
				await new Projector(db.pool).drainAll();
				expect(await both(C1)).toEqual(["10", "11", "13", "14"]);
				expect(await both(F1)).toEqual(["10", "11", "12", "13", "20"]);
				expect(await both(F2)).toEqual(["10", "11", "12", "13", "20"]);
				// F3 branched from F1 after the grandparent's omit, but F1 itself branched before it: F1's view of the entry decides.
				expect(await both(F3)).toEqual(["10", "11", "12", "13", "20"]);
			});

			it("hard-deletes an omitted entry of a chat nothing forked from", async () => {
				await parent();
				await retry(14, 12);
				await new Projector(db.pool).drainAll();
				expect(await both(C1)).toEqual(["10", "11", "13", "14"]);
				expect((await rows(C1)).map((r) => r.entry_id)).toEqual(["10", "11", "13", "14"]);
				expect((await db.admin.query("SELECT 1 FROM pim_projection.chat_transcript_projection WHERE omitted_at_seq IS NOT NULL")).rowCount).toBe(0);
			});

			it("removes the tombstoned row once the last fork that needed it is deleted", async () => {
				await parent();
				await outbox.commit(P1, ADA, F1, "chat.fork", { parentChatId: C1, parentAt: 13 });
				await outbox.commit(P1, ADA, F2, "chat.fork", { parentChatId: C1, parentAt: 13 });
				await outbox.commit(P1, ADA, F1, "chat.meta", { title: "f1" });
				await retry(14, 12);
				await new Projector(db.pool).drainAll();
				expect((await rows(C1)).map((r) => r.entry_id)).toEqual(["10", "11", "12", "13", "14"]);
				await outbox.commit(P1, ADA, F1, "chat.deleted", {});
				await new Projector(db.pool).drainAll();
				expect((await rows(C1)).map((r) => r.entry_id)).toEqual(["10", "11", "12", "13", "14"]);
				await outbox.commit(P1, ADA, F2, "chat.deleted", {});
				await new Projector(db.pool).drainAll();
				expect((await rows(C1)).map((r) => r.entry_id)).toEqual(["10", "11", "13", "14"]);
			});
		});

		it("copies one ancestor message into the fork to keep its own ui state", async () => {
			await parent();
			await outbox.commit(P1, ADA, F1, "chat.fork", { parentChatId: C1, parentAt: 13 });
			await outbox.commit(P1, ADA, F1, "chat.ui_state", { entryId: "11", block: "form", state: { picked: 1 } });
			await new Projector(db.pool).drainAll();
			const states = async (chat: string) => (await transcriptPage(db.pool, ADA, chat)).messages.filter((m) => m.id === "11").map((m) => m.uiState);
			expect(await states(F1)).toEqual([{ form: { picked: 1 } }]);
			expect(await states(C1)).toEqual([{}]);
			expect(await ids(F1)).toEqual(["10", "11", "12", "13"]);
		});
	});

	describe("backoff", () => {
		it("skips a failing partition while it cools down, without stalling others, and resets on recovery", async () => {
			await outbox.commit(P1, ADA, C1, "chat.meta", { title: "healthy" });
			await outbox.commit(P2, ADA, C2, "chat.meta", { title: "broken" });
			let now = 1_000_000;
			let failing = true;
			const table = tableOutboxSource(db.pool);
			let reads = 0;
			const source: OutboxSource = {
				...table,
				commitsAfter: async (owner, partition, version, after, limit) => {
					if (partition === P2) {
						reads++;
						if (failing) throw new Error("boom");
					}
					return table.commitsAfter(owner, partition, version, after, limit);
				},
			};
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const projector = new Projector(db.pool, { source, now: () => now });
			await expect(projector.drainAll()).rejects.toThrow("boom");
			expect(reads).toBe(1);
			expect(JSON.parse(warn.mock.calls[0]![0] as string)).toMatchObject({ partitionId: P2, attempts: 1, commitSeq: "1", nextRetryAt: new Date(now + 1000).toISOString() });
			// In the cooldown: P2 is not read, and the pass does not fail.
			await db.admin.query("INSERT INTO pim_runtime.runtime_outbox (partition_id, commit_seq, projection_version, owner_id, public_chat_id, conversation_id, event_kind, payload) VALUES ($1, 2, 1, $2, $3, 1, 'chat.meta', '{\"title\":\"later\"}')", [P1, ADA, C1]);
			now += 500;
			expect(await projector.drainAll()).toBe(1);
			expect(reads).toBe(1);
			// After the wait it is tried again and backs off for twice as long.
			now += 600;
			await expect(projector.drainAll()).rejects.toThrow("boom");
			expect(reads).toBe(2);
			expect(JSON.parse(warn.mock.calls[1]![0] as string)).toMatchObject({ attempts: 2, nextRetryAt: new Date(now + 2000).toISOString() });
			// Recovery clears it.
			failing = false;
			now += 2001;
			expect(await projector.drainAll()).toBe(1);
			expect((await views()).sidebar.map((row) => row.title)).toEqual(["later", "broken"]);
			warn.mockRestore();
		});
	});
});
