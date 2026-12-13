// A fallback that answers a chat's request becomes the chat's selected model: saved on the conversation (runner_promote_fallback, migration 0729) in the shape
// PUT /api/sessions/:id/model stores it, clamped like that route, and applied to the resident conversation at once, so the next message does not bounce back to the
// model that just failed and the rest of the turn already reads the fallback's context window.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc } from "@earendil-works/pi-durable";
import { App } from "@pim/app/app";
import { KeyringCrypto } from "@pim/app/crypto";
import { connect as connectApp } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import { PartitionDirectory } from "@pim/runtime/directory";
import { Runner } from "@pim/runtime/runner";
import { OwnerId, type PartitionId, type PublicChatId } from "@pim/contracts/identity";
import { createAgentHost } from "../src/agent-host.ts";
import { readTranscript, waitFor } from "../../runtime/test/support/rig.ts";
import { createStack, type Stack } from "./support/stack.ts";

describe("a fallback that answers becomes the chat's model", () => {
	let stack: Stack;
	let app: App;
	let ownerId: OwnerId;
	let runner: Runner | undefined;
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m", contextWindow: 272_000 }, { id: "n", contextWindow: 1_048_576 }], tokensPerSecond: 4000 });
	let home: PartitionId;
	let chat: PublicChatId;
	let commandSeq = 0;

	const promote = async (chatId: string, provider: string, id: string, fromProvider: string, fromId: string, levels: string[] | null = []) =>
		(await stack.runtime.read<{ ok: boolean }>(ownerId, "SELECT pim_app.runner_promote_fallback($1, $2, $3, $4, $5, $6, $7) AS ok", [ownerId, chatId, provider, id, fromProvider, fromId, levels])).rows[0]!.ok;
	const conversation = async (chatId: string) =>
		(await stack.admin.query("SELECT model, thinking_level, deleted_at FROM pim_app.conversations WHERE public_chat_id = $1", [chatId])).rows[0] as { model: unknown; thinking_level: string | null; deleted_at: unknown } | undefined;
	let fixtureSeq = 900;
	const newChatRow = async (model: unknown, thinkingLevel: string | null, deleted = false): Promise<string> => {
		const id = randomUUID();
		await stack.admin.query(
			"INSERT INTO pim_app.conversations (public_chat_id, owner_id, partition_id, conversation_id, agent_id, title, kind, model, thinking_level, deleted_at) VALUES ($1, $2, $3, $4, 'a1', 'Fixture', 'normal', $5, $6, $7)",
			[id, ownerId, (await stack.admin.query("SELECT partition_id FROM pim_app.partitions WHERE owner_id = $1 AND home", [ownerId])).rows[0].partition_id, fixtureSeq++, model ? JSON.stringify(model) : null, thinkingLevel, deleted ? new Date() : null],
		);
		return id;
	};

	beforeAll(async () => {
		stack = await createStack();
		const crypto = new KeyringCrypto("t1", { t1: new Uint8Array(randomBytes(32)) });
		app = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore(), { crypto });
		const ada = await app.identity.register({ username: "ada", bootstrap: await app.identity.issueClaim("bootstrap", null, 3_600_000) });
		ownerId = ada.ownerId;
		// Registration made the owner's home partition, which the conversation rows hang off.
		await stack.admin.query("INSERT INTO pim_app.agents (id, owner_id, name, instructions, config) VALUES ('a1', $1, 'Ada''s agent', '', $2)", [
			ownerId,
			JSON.stringify({ model: { provider: "faux", id: "m" }, fallbacks: [{ provider: "faux", id: "n" }] }),
		]);
		home = (await new PartitionDirectory(stack.runtime).createPartition(ownerId, { kind: "home" })) as PartitionId;

		const runnerRef: { current?: Runner } = {};
		const host = createAgentHost({
			db: stack.runtime,
			env: {},
			crypto,
			cooldowns: { transientMs: 10, authMs: 10 },
			providers: () => [faux.provider],
			applyPromotedModel: (o, c, m, t) => runnerRef.current?.configureAgentModel(o, c, m, t).then(() => {}, () => {}) ?? undefined,
		});
		runner = new Runner({
			db: stack.runtime,
			harnessOptions: host.harnessOptions,
			homeRoot: host.homeRoot,
			chatAgent: host.chatAgent,
			listen: false,
			ownerFilter: ownerId,
			pollMs: 40,
			idleUnloadMs: 600_000,
			steward: { holderId: "runner-1", leaseTtlMs: 8_000 },
		});
		runnerRef.current = runner;
		await runner.start();
		// The home conversation's public id is the runtime's own, read from its directory once the partition has opened.
		chat = (await waitFor("the home conversation's public id", async () =>
			(await stack.admin.query("SELECT public_chat_id FROM pim_runtime.conversation_partitions WHERE owner_id = $1 AND conversation_id = 1", [ownerId])).rows[0]?.public_chat_id ?? undefined,
		10000)) as PublicChatId;
		await stack.admin.query(
			"INSERT INTO pim_app.conversations (public_chat_id, owner_id, partition_id, conversation_id, agent_id, title, kind, model, thinking_level) VALUES ($1, $2, $3, 1, 'a1', 'Main', 'normal', $4, 'high')",
			[chat, ownerId, (await stack.admin.query("SELECT partition_id FROM pim_app.partitions WHERE owner_id = $1 AND home", [ownerId])).rows[0].partition_id, JSON.stringify({ provider: "faux", id: "m" })],
		);
	}, 120_000);

	afterAll(async () => {
		await runner?.stop();
		await app?.db.end();
		await stack?.drop();
	});

	const submit = (text: string) =>
		runner!.inbox.enqueueCommand({
			commandId: `promote-${++commandSeq}`,
			ownerId,
			partitionId: home,
			conversationId: 1,
			publicChatId: chat,
			piRequestId: `pi:promote-${commandSeq}`,
			kind: "user_message",
			payload: { content: text },
			submittedAt: new Date().toISOString(),
		});
	const answers = async () =>
		(await readTranscript(stack.runtime, ownerId, home, 1)).flatMap((e) => ((e as { model?: any[] }).model ?? []).filter((m) => m?.role === "assistant" && m.stopReason === "stop"));

	it("runner_promote_fallback stores a built-in model bare and an own provider with the own: prefix, clamps thinking, and never overwrites a hand choice", async () => {
		await stack.admin.query("INSERT INTO pim_app.providers (id, owner_id, kind, config) VALUES ('ownprov', $1, 'openai_compatible', $2)", [
			ownerId,
			JSON.stringify({ name: "Own", baseUrl: "https://example.test/v1", models: [{ id: "x" }, { id: "y" }] }),
		]);

		// No model of its own: the fallback is saved, an own provider as `own:<id>` (Runner: bare), and an unsupported thinking level goes back to the default (null).
		const own = await newChatRow(null, "high");
		expect(await promote(own, "ownprov", "x", "faux", "m")).toBe(true);
		expect(await conversation(own)).toMatchObject({ model: { provider: "own:ownprov", id: "x" }, thinking_level: null });
		// Already promoted counts, without change.
		expect(await promote(own, "ownprov", "x", "faux", "m")).toBe(true);
		expect(await conversation(own)).toMatchObject({ model: { provider: "own:ownprov", id: "x" } });

		// A built-in (here gateway) model is stored bare, and a supported thinking level is kept.
		const builtIn = await newChatRow({ provider: "faux", id: "m" }, "high");
		expect(await promote(builtIn, "gateway", "big", "faux", "m", ["low", "high"])).toBe(true);
		expect(await conversation(builtIn)).toMatchObject({ model: { provider: "gateway", id: "big" }, thinking_level: "high" });

		// A model the person chose by hand while the turn ran (stored `own:`) is not the one the request ran on, so it stands.
		const manual = await newChatRow({ provider: "own:ownprov", id: "y" }, "low");
		expect(await promote(manual, "faux", "n", "ownprov", "x")).toBe(false);
		expect(await conversation(manual)).toMatchObject({ model: { provider: "own:ownprov", id: "y" }, thinking_level: "low" });

		// No such chat, and a deleted one, are not promoted.
		expect(await promote(randomUUID(), "faux", "n", "faux", "m")).toBe(false);
		const gone = await newChatRow(null, null, true);
		expect(await promote(gone, "faux", "n", "faux", "m")).toBe(false);
	}, 60_000);

	it("a chat request that fails over saves the fallback as its model, clamps thinking, applies it at once, and does not ping-pong back", async () => {
		faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 usage limit reached" }), fauxAssistantMessage("from n")] as never);
		await submit("first");
		await waitFor("the fallback's answer", async () => ((await answers()).some((m) => m.model === "n") ? true : undefined), 60_000);

		// Saved as the chat's selected model (bare provider: faux is not one of the owner's own providers), thinking clamped (n takes no levels here).
		expect(await conversation(chat)).toMatchObject({ model: { provider: "faux", id: "n" }, thinking_level: null });
		// The diagnostic says the fallback is kept for this chat, not the next message.
		const event = (await stack.admin.query("SELECT detail FROM pim_app.diagnostic_events WHERE owner_id = $1 AND kind = 'failover' ORDER BY id DESC LIMIT 1", [ownerId])).rows[0]?.detail;
		expect(event).toMatchObject({ provider: "faux", model: "n", from: "faux/m", until: "this chat" });
		// The resident conversation already runs on the fallback, so this turn's later rounds (and compaction) read its window.
		const resident = runner!.residents.find((r) => r.ownerId === ownerId);
		const agent = await resident!.harness.snapshot(AgentDoc, 1 as never, resident!.context);
		expect(agent?.model).toMatchObject({ provider: "faux", modelId: "n" });

		// The next message starts on n: one scripted answer, asked of n, with nothing told again.
		faux.setResponses([fauxAssistantMessage("second from n")] as never);
		await submit("again");
		await waitFor("the second answer", async () => ((await answers()).some((m) => m.model === "n" && JSON.stringify(m.content).includes("second from n")) ? true : undefined), 60_000);
		const notices = (await answers()).flatMap((m) => (m.modelNotices ?? []) as unknown[]);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toMatchObject({ kind: "fallback", from: "m", to: "n" });
		expect(await conversation(chat)).toMatchObject({ model: { provider: "faux", id: "n" } });
	}, 120_000);

	it("a hand choice after a promotion stands, and a promoted fallback can still fail over along the chain", async () => {
		// The person chooses m by hand; the next turn runs on m again.
		await stack.admin.query("UPDATE pim_app.conversations SET model = $2 WHERE public_chat_id = $1", [chat, JSON.stringify({ provider: "faux", id: "m" })]);
		faux.setResponses([fauxAssistantMessage("hand-picked m")] as never);
		await submit("by hand");
		await waitFor("the hand-picked answer", async () => ((await answers()).some((m) => m.model === "m" && JSON.stringify(m.content).includes("hand-picked m")) ? true : undefined), 60_000);
		expect(await conversation(chat)).toMatchObject({ model: { provider: "faux", id: "m" } });

		// Promoted again (m fails, n answers and is saved), then n itself failing on a later turn still falls over
		// along the remaining chain (to m, the agent's model), which is then promoted in its place.
		faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }), fauxAssistantMessage("n again")] as never);
		await submit("promote again");
		await waitFor("n answering again", async () => ((await answers()).filter((m) => m.model === "n").length >= 3 ? true : undefined), 60_000);
		expect(await conversation(chat)).toMatchObject({ model: { provider: "faux", id: "n" } });
		faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }), fauxAssistantMessage("back to m")] as never);
		await submit("n fails now");
		await waitFor("m answering through the chain", async () => ((await answers()).some((m) => m.model === "m" && JSON.stringify(m.content).includes("back to m")) ? true : undefined), 60_000);
		expect(await conversation(chat)).toMatchObject({ model: { provider: "faux", id: "m" } });
	}, 120_000);

	it("a promoted fallback that fails later in the same turn still fails over along the copied chain", async () => {
		// m fails, n answers with a tool call and is promoted mid-turn; on the tool round's request the agent already
		// runs on n, n fails too, and the chain copied onto n at promotion carries the request onward to m, all before
		// any next message could re-register a chain for n.
		faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }),
			fauxAssistantMessage([{ type: "text", text: "working on it" }, fauxToolCall("note", { title: "Chain", body: "same-turn chain" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }),
			fauxAssistantMessage("recovered by m"),
		] as never);
		await submit("same turn chain");
		await waitFor("the same-turn recovery", async () => ((await answers()).some((m) => m.model === "m" && JSON.stringify(m.content).includes("recovered by m")) ? true : undefined), 60_000);
		const toolUse = (await readTranscript(stack.runtime, ownerId, home, 1)).flatMap((e) => ((e as { model?: any[] }).model ?? [])).find((m) => m?.role === "assistant" && m.stopReason === "toolUse");
		expect(toolUse?.model).toBe("n");
		expect(await conversation(chat)).toMatchObject({ model: { provider: "faux", id: "m" } });
	}, 120_000);
});
