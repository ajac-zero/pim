import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DIRECT_REPLY, projectEntries } from "@pim/shared/transcript";
import { Projector } from "@pim/live/projections/projector";
import { MemoryEventLog } from "@pim/live/server/log-store";
import { transcriptPage } from "@pim/live/projections/snapshots";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { contextTokens, runtimeOutboxSource } from "../src/runtime-source.ts";
import { onlyNative, provenanceOfEntry } from "../src/send-provenance.ts";
import { readTranscript, waitFor } from "../../runtime/test/support/rig.ts";
import { createStack, type Stack } from "./support/stack.ts";
import { ADA, createTurnRig, fauxAssistantMessage, fauxToolCall, LEAD } from "./support/turn.ts";

type Rig = Awaited<ReturnType<typeof createTurnRig>>;

describe("Live's projector over the runtime's own tables", () => {
	let stack: Stack;
	let rig: Rig;
	let projector: Projector;
	let events: MemoryEventLog;
	let stopLoop: (() => Promise<void>) | undefined;

	beforeAll(async () => {
		stack = await createStack();
		rig = await createTurnRig(stack);
		events = new MemoryEventLog({ pool: stack.live });
		projector = new Projector(stack.live, { log: events, source: runtimeOutboxSource(stack.live) });
		let running = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let inflight: Promise<void> = Promise.resolve();
		const tick = () => {
			if (!running) return;
			inflight = projector.drainAll().then(() => undefined, () => undefined).finally(() => {
				if (running) timer = setTimeout(tick, 40);
			});
		};
		tick();
		stopLoop = async () => {
			running = false;
			if (timer) clearTimeout(timer);
			await inflight;
		};
	});
	afterAll(async () => {
		await stopLoop?.();
		await rig?.runner.stop();
		await stack?.drop();
	});

	it("projects a Runner's turn: streamed partials, the tool call, and a final answer that replaces its partial; a rebuild repeats nothing", async () => {
		rig.faux.setResponses([fauxAssistantMessage("Hello, Ada.")]);
		await rig.submit("c1", "hi");
		const chat = await waitFor("the home conversation's public id", () => rig.chatId());
		await waitFor("the first answer", async () => (await transcriptPage(stack.live, ADA, chat)).messages.some((m) => m.role === "assistant" && !m.partial));
		rig.scriptTurn();
		await rig.submit("c2", "please echo ping");
		await waitFor("the final answer", async () => (await transcriptPage(stack.live, ADA, chat)).messages.some((m) => !m.partial && m.parts.some((p) => "text" in p && p.text?.includes("All done"))), 30_000);
		await waitFor("the projector to catch up", async () => ((await projector.lag()).every((l) => l.lagCommits === 0) ? true : undefined));

		// What the log says happened: partials of one answer that grow, then the answer, which names the partial it replaces.
		const log = await events.read(ADA, `chat:${chat}`, 0, 1_000);
		const flat = log.flatMap((row) => (row.kind === "batch" ? (row.data as { events: unknown[] }).events : [{ kind: row.kind, data: row.data }])) as { kind: string; data: { message: { role: string; parts: { text?: string }[] }; partial: boolean; replaces?: string } }[];
		const partialTexts = flat.filter((e) => e.kind === "message.partial").map((e) => e.data.message.parts.map((p) => p.text ?? "").join(""));
		// The scripted answer streams in steps: its partials are ever longer prefixes of it, and never ahead of it.
		const steps = partialTexts.filter((t) => t.length > 0 && LEAD.startsWith(t)).map((t) => t.length);
		expect(steps.length).toBeGreaterThan(1);
		expect(steps).toEqual([...steps].sort((x, y) => x - y));
		expect(new Set(steps).size).toBeGreaterThan(1);
		const finals = flat.filter((e) => e.kind === "message" && e.data.message.role !== "user").map((e) => e.data.message.role);
		expect(finals).toEqual(["assistant", "assistant", "tool", "assistant"]);
		expect(flat.filter((e) => e.kind === "message" && e.data.replaces !== undefined)).toHaveLength(3);
		expect(rig.echoRuns).toEqual(["ping"]);

		// The sidebar row says how large the context is and who answered, without bumping updated_at from intermediate runtime commits.
		const sidebarRow = (await stack.admin.query("SELECT summary, updated_at FROM pim_projection.sidebar_session_projection WHERE chat_id = $1", [chat])).rows[0];
		expect(sidebarRow.summary.contextTokens).toBeGreaterThan(0);
		expect(sidebarRow.summary.contextModel).toEqual({ provider: "faux", id: "m" });
		expect(Number(sidebarRow.updated_at)).toBe(0);

		// The projection is the runtime's committed transcript, with no partial left, and the sidebar is idle.
		const committed = projectEntries(await readTranscript(stack.runtime, ADA, rig.home, 1)).map((m) => m.id);
		const shown = await transcriptPage(stack.live, ADA, chat);
		expect(shown.messages.some((m) => m.partial)).toBe(false);
		expect(shown.messages.map((m) => m.id)).toEqual(committed);

		// Rebuilding from the runtime's tables alone gives the same views, and runs no tool again.
		const entries = (await stack.admin.query("SELECT count(*) AS n FROM pim_runtime.entries")).rows[0].n;
		await projector.rebuild(ADA);
		expect(JSON.stringify((await transcriptPage(stack.live, ADA, chat)).messages)).toBe(JSON.stringify(shown.messages));
		expect((await stack.admin.query("SELECT count(*) AS n FROM pim_runtime.entries")).rows[0].n).toBe(entries);
		expect(rig.echoRuns).toEqual(["ping"]);
	});

	it("clears sidebar busy when an entry-only write follows a turn-ending pi.live commit in the same batch (e.g. watchdog stalled note or passive write)", async () => {
		rig.faux.setResponses([fauxAssistantMessage("Done before note.")]);
		await rig.submit("c_before_note", "hello");
		const chat = await waitFor("the home conversation's public id", () => rig.chatId());
		await waitFor(
			"the answer before passive write",
			async () => (await transcriptPage(stack.live, ADA, chat)).messages.some((m) => !m.partial && m.parts.some((p) => "text" in p && p.text?.includes("Done before note."))),
			30_000,
		);
		// A passive write commits an entry without changing pi.live, matching what the run watchdog does when it writes its stalled note right after aborting a run.
		await rig.runner.inbox.enqueueCommand({
			commandId: "c_passive_note",
			ownerId: ADA,
			partitionId: rig.home,
			conversationId: 1,
			publicChatId: chat,
			piRequestId: "pimreq_passive_note",
			kind: "user_message",
			payload: { text: "Pim stopped this turn: passive note.", write: true },
			submittedAt: new Date().toISOString(),
		});
		await waitFor(
			"the passive write to project",
			async () => (await transcriptPage(stack.live, ADA, chat)).messages.some((m) => !m.partial && m.parts.some((p) => "text" in p && p.text?.includes("Pim stopped this turn: passive note."))),
			30_000,
		);
		await waitFor("the projector to catch up", async () => ((await projector.lag()).every((l) => l.lagCommits === 0) ? true : undefined));
		// Rebuilding reads the turn-ending pi.live commit and the trailing entry-only commit in the same batch.
		await projector.rebuild(ADA);
		const row = (await stack.admin.query("SELECT busy FROM pim_projection.sidebar_session_projection WHERE chat_id = $1", [chat])).rows[0];
		expect(row?.busy).toBe(false);
	});

	it("keeps with each reply the models behind it, worked out from the conversation's own entries: the answer that wrote it and the requests of the turn before it; a rebuild gives the same", async () => {
		rig.faux.setResponses([
			fauxAssistantMessage([{ type: "text", text: "Looking." }, fauxToolCall("echo", { text: "pong" })], { stopReason: "toolUse" }),
			// This rig has no agent host, which is what marks an answer as written in plain text (`DIRECT_REPLY`): the scripted answer is marked as it would be.
			{ ...fauxAssistantMessage("It said pong."), [DIRECT_REPLY]: true } as never,
		]);
		await rig.submit("c3", "say pong");
		const chat = await waitFor("the home conversation's public id", () => rig.chatId());
		const faux = { provider: "faux", model: "m" };
		const replies = async () => (await transcriptPage(stack.live, ADA, chat)).messages.filter((m) => !m.partial && m.role === "assistant" && m.parts.some((p) => p.type === "text" && ["Looking.", "It said pong."].includes(p.text))).map((m) => ({ text: m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""), provenance: m.provenance ?? null, tools: m.parts.some((p) => p.type === "tool-call") }));
		await waitFor("the reply's provenance", async () => ((await replies()).some((m) => m.text === "It said pong." && m.provenance) ? true : undefined), 30_000);
		// Its own request and the one before it that called a tool; the faux model is `m` for both, so the list is one model. The note beside the tool call is no reply and carries none.
		expect(await replies()).toEqual([
			{ text: "Looking.", provenance: null, tools: true },
			{ text: "It said pong.", provenance: { emitter: faux, contributors: [faux], complete: true }, tools: false },
		]);
		await waitFor("the projector to catch up", async () => ((await projector.lag()).every((l) => l.lagCommits === 0) ? true : undefined));
		const before = JSON.stringify((await transcriptPage(stack.live, ADA, chat)).messages);
		await projector.rebuild(ADA);
		expect(JSON.stringify((await transcriptPage(stack.live, ADA, chat)).messages)).toBe(before);
	});

	it("reads an entry the runtime did not commit itself, as an import from the Cloudflare version is stored (verbatim, with no commit receipt), as recording no model, so no identity of it reaches a message", async () => {
		const client = await stack.admin.connect();
		try {
			await client.query("BEGIN");
			const read = (sql: string, params: unknown[]) => client.query(sql, params);
			const entries = (await client.query("SELECT id, record FROM pim_runtime.entries WHERE owner_id = $1 AND conversation_id = 1 ORDER BY id", [ADA])).rows;
			const echo = entries.find((row) => row.record.includes('"name":"echo"') && row.record.includes('"pong"'));
			const answers = (list: { record: string }[]) => list.flatMap((row) => (JSON.parse(row.record).model ?? []).filter((m: { role: string }) => m.role === "assistant").map((m: { provider: string; model: string }) => `${m.provider}/${m.model}`));
			// As written by the runtime, the turn's request that called a tool recorded its model, and a reply after it names it among the contributors, as does a `send_to_user` call of the old way.
			const send = { id: 1_000_000_000, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: "z", name: "send_to_user", arguments: { message: "x" } }], provider: "faux", model: "m", stopReason: "toolUse", timestamp: 1 }] } as never;
			const reply = { id: 1_000_000_001, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "x" }], directReply: true, provider: "faux", model: "m", stopReason: "stop", timestamp: 1 }] } as never;
			const before = await provenanceOfEntry(read, ADA, 1, send);
			expect(before.calls.z).toMatchObject({ emitter: { provider: "faux", model: "m" }, contributors: [{ provider: "faux", model: "m" }], complete: true });
			expect((await provenanceOfEntry(read, ADA, 1, reply)).reply).toMatchObject({ emitter: { provider: "faux", model: "m" }, contributors: [{ provider: "faux", model: "m" }], complete: true });
			// Take away the receipts of the commits that wrote the turn, as an import has none: what it recorded is not read.
			await client.query("DELETE FROM pim_runtime.commit_receipts WHERE owner_id = $1 AND commit_seq IN (SELECT commit_seq FROM pim_runtime.entries WHERE owner_id = $1 AND id >= $2)", [ADA, echo.id]);
			const after = await provenanceOfEntry(read, ADA, 1, send);
			expect(after.calls.z).toMatchObject({ emitter: { provider: "faux", model: "m" }, contributors: [{ provider: "faux", model: "m" }], complete: false });
			expect((await provenanceOfEntry(read, ADA, 1, reply)).reply).toMatchObject({ emitter: { provider: "faux", model: "m" }, contributors: [{ provider: "faux", model: "m" }], complete: false });
			const kept = await onlyNative(read, ADA, entries.map((row) => JSON.parse(row.record)));
			expect(answers(kept.map((entry) => ({ record: JSON.stringify(entry) })))).toContain("/");
			expect(answers(entries)).not.toContain("/");
		} finally {
			await client.query("ROLLBACK");
			client.release();
		}
	});

	it("counts a conversation's context as pi-durable does: the newest answer's own count after the last marker, and an estimate of what came after it", () => {
		const usage = (total: number) => ({ input: total - 50, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: total, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
		const user = (id: number, text: string) => ({ id, kind: "pi.user", model: [{ role: "user", content: text, timestamp: 0 }] }) as unknown as EntryRecord;
		const answer = (id: number, total: number, stopReason = "stop") => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "ok" }], usage: usage(total), stopReason, timestamp: 0 }] }) as unknown as EntryRecord;
		const long = "x".repeat(400);
		const said = estimateMessageTokens({ role: "user", content: long, timestamp: 0 });
		expect(said).toBeGreaterThan(90);
		// The newest answer says how large its request was, and the messages after it are estimated.
		expect(contextTokens([user(1, long), answer(2, 5_000), user(3, long)], { whole: true })).toBe(5_000 + said);
		// A failed answer is not in the context, so it measures nothing, and the newest good one does.
		expect(contextTokens([answer(1, 7_000), answer(2, 9_000, "error")])).toBe(7_000);
		// An answer at or before the marker was measured against a context that has since been compacted: only what is after it counts, and the kept entries are estimated.
		const kept = answer(5, 90_000);
		expect(contextTokens([kept, user(6, long), user(7, long)], { after: 7, whole: true })).toBe(estimateMessageTokens(kept.model![0]!) + 2 * said);
		expect(contextTokens([answer(5, 90_000), user(6, long), answer(8, 3_000)], { after: 7, whole: true })).toBe(3_000);
		// A few entries of a commit with no answer in them say nothing of the whole.
		expect(contextTokens([user(1, long)])).toBeUndefined();
	});

	it("lets Live read only what projection needs, and only as one owner", async () => {
		await expect(stack.live.query("SELECT count(*) FROM pim_runtime.entries")).resolves.toMatchObject({ rows: [{ count: "0" }] });
		await expect(stack.live.query("INSERT INTO pim_runtime.commit_receipts (owner_id, partition_id, batch_id, commit_seq, holder_id, epoch, write_count) VALUES ('o_x', gen_random_uuid(), gen_random_uuid(), 1, 'h', 1, 1)")).rejects.toThrow(/permission denied/);
		await expect(stack.live.query("SELECT * FROM pim_runtime.command_inbox")).rejects.toThrow(/permission denied/);
		const asOwner = async (owner: string) => {
			const client = await stack.live.connect();
			try {
				await client.query("BEGIN");
				await client.query("SELECT set_config('pim.owner_id', $1, true)", [owner]);
				return Number((await client.query("SELECT count(*) AS n FROM pim_runtime.entries")).rows[0].n);
			} finally {
				await client.query("ROLLBACK");
				client.release();
			}
		};
		expect(await asOwner("o_ada")).toBeGreaterThan(0);
		expect(await asOwner("o_grace")).toBe(0);
		// Discovery names partitions and the newest commit, and reaches nothing else of `partitions`.
		const client = await stack.live.connect();
		try {
			await client.query("BEGIN");
			const found = await client.query("SELECT owner_id, last_seq FROM pim_runtime.live_partitions()");
			expect(found.rows.map((r) => r.owner_id)).toEqual(["o_ada"]);
			await expect(client.query("SELECT count(*) FROM pim_runtime.partitions")).rejects.toThrow(/permission denied/);
		} finally {
			await client.query("ROLLBACK");
			client.release();
		}
	});
});
