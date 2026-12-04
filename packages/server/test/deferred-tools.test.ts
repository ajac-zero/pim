// Deferred tools and `codemode` on the real stack (a Gate and a Runner over PostgreSQL and NATS, the model scripted), with the deployment's default of leaving the specialized tools out of the model's
// requests: `tool_search` finds them and offers them from the next request on, and `codemode` scripts call them, and every other tool of the chat, as nested calls: one can wait for a person's approval
// (also across a Runner's restart), and a script has only the tools its chat has.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { App } from "@pim/app/app";
import { connect as connectApp } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import type { Process } from "../src/main.ts";
import { readTranscript, waitFor } from "../../runtime/test/support/rig.ts";
import { Client } from "./support/client.ts";
import { type Deployment, base, start, startS3 } from "./support/processes.ts";
import { createStack, describeWith, freePort, hasNats, replied, startNats } from "./support/stack.ts";

const real = describeWith(hasNats());
const ORDERS = "http://93.184.216.34/orders";

type Request = { messages: { role: string; sections?: Record<string, string | null>; toolsAdded?: { name: string; description?: string }[]; toolsRemoved?: { name: string }[] }[] };

/** The tools a request offers: what its system messages add and remove, in order. */
const offeredIn = (ctx: Request): string[] => {
	const tools = new Set<string>();
	for (const m of ctx.messages) if (m.role === "system") for (const t of m.toolsAdded ?? []) tools.add(t.name);
	for (const m of ctx.messages) if (m.role === "system") for (const t of m.toolsRemoved ?? []) tools.delete(t.name);
	return [...tools];
};
/** The prompt sections a request has, as its system messages set them in order. */
const sectionsIn = (ctx: Request): Record<string, string | null> => Object.assign({}, ...ctx.messages.filter((m) => m.role === "system").map((m) => m.sections ?? {}));
/** What a request is told of one tool. */
const declaredIn = (ctx: Request, name: string) => ctx.messages.flatMap((m) => (m.role === "system" ? (m.toolsAdded ?? []) : [])).find((t) => t.name === name);

type Person = { web: Client; ownerId: string; chat: string };

real("deferred tools and codemode", () => {
	let d: Deployment;
	let gate: Process;
	let runner: Process;
	let app: App;
	let n = 0;
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	const toolUse = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
	const sent: { url: string; method: string }[] = [];
	/** The admin, whose default agent answers in its chat; a second agent of the admin's; and a member. */
	const admin = {} as Person;
	const helper = {} as Person;
	const member = {} as Person;

	const startRunner = () =>
		start(
			d,
			"runner",
			{ pollMs: 40, providers: () => [faux.provider], fetch: (async (url: string | URL, init?: RequestInit) => (sent.push({ url: String(url), method: init?.method ?? "GET" }), new Response('{"ok":true}', { status: 201 }))) as typeof fetch },
			{ PIM_DEFAULT_MODEL: "faux/m", PIM_APP_DATABASE_URL: d.stack.url("gate") },
		);
	const transcriptOf = async (who: Person) => {
		const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_app.conversations WHERE public_chat_id = $1", [who.chat])).rows[0];
		// A chat of its own family is numbered from the Runner's block of ids: the family has the one conversation.
		const inside = (await d.stack.admin.query("SELECT min(conversation_id) AS id FROM pim_runtime.entries WHERE owner_id = $1 AND partition_id = $2", [who.ownerId, c.partition_id])).rows[0]?.id;
		return JSON.stringify(await readTranscript(d.stack.runtime, who.ownerId, c.partition_id, Number(inside ?? c.conversation_id)));
	};
	const resultsOf = async (who: Person, tool: string) =>
		(JSON.parse(await transcriptOf(who)) as { model?: { role: string; toolName?: string; content: { text?: string }[] }[] }[]).flatMap((e) => (e.model ?? []).filter((m) => m.role === "toolResult" && m.toolName === tool).map((m) => m.content.map((c) => c.text ?? "").join("")));
	/** A scripted answer that notes the request it was asked with, and ends the turn. */
	const closing = (log: (ctx: Request) => void) => Object.assign((ctx: Request) => (log(ctx), fauxAssistantMessage(`done ${n}`)), { closes: true });
	const ask = async (who: Person, words: string, ...script: unknown[]) => {
		n++;
		faux.setResponses([...script, ...((script.at(-1) as { closes?: boolean } | undefined)?.closes ? [] : [fauxAssistantMessage(`done ${n}`)])] as never);
		expect((await who.web.call("POST", `/api/sessions/${who.chat}/messages`, { commandId: `m-${n}`, text: words })).status).toBe(202);
		const mine = n;
		return () => waitFor(`the turn "${words}" to end`, async () => (replied(await transcriptOf(who), `done ${mine}`) ? true : undefined), 60_000);
	};
	const say = async (who: Person, words: string, ...script: unknown[]) => (await ask(who, words, ...script))();
	/** What the latest `codemode` call of a chat returned to the model: the value its script returned, as JSON. */
	const returned = async (who: Person) => {
		const result = (await resultsOf(who, "codemode")).at(-1)!;
		const text = result.split("Output:\n")[1] ?? result;
		try {
			return JSON.parse(text);
		} catch {
			return text;
		}
	};
	const approval = (tool: string) => waitFor(`the approval of ${tool}`, async () => (await d.stack.admin.query("SELECT id, args FROM pim_app.approvals WHERE state = 'waiting' AND tool = $1", [tool])).rows[0], 60_000);
	/** The requests that change something elsewhere, which the application sends only once a person has said yes. */
	const changes = () => sent.filter((s) => s.method !== "GET");

	beforeAll(async () => {
		const stack = await createStack();
		d = { stack, nats: await startNats(), s3: await startS3(), gatePort: await freePort(), ingressSecret: "ingress" };
		app = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore());
		gate = await start(d, "gate");
		admin.web = new Client(base(gate), d.ingressSecret);
		const registered = await admin.web.call("POST", "/auth/register", { username: "anibal", bootstrap: await app.identity.issueClaim("bootstrap", null, 3_600_000), session: true });
		expect(registered.status).toBe(201);
		admin.ownerId = helper.ownerId = registered.json.account.ownerId;
		helper.web = admin.web;
		// The starter agent is the admin's first, so the default agent that answers a chat made without choosing one.
		await admin.web.call("GET", "/api/agents");
		admin.chat = (await admin.web.call("POST", "/api/sessions", { title: "Work" })).json.id;
		const agent = (await admin.web.call("POST", "/api/agents", { name: "Helper", instructions: "" })).json;
		helper.chat = (await admin.web.call("POST", "/api/sessions", { title: "Helper", agentId: agent.id })).json.id;
		await admin.web.call("POST", "/api/admin/registration", { open: true });
		member.web = new Client(base(gate), d.ingressSecret);
		const bob = await member.web.call("POST", "/auth/register", { username: "bob", session: true });
		expect(bob.status).toBe(201);
		member.ownerId = bob.json.account.ownerId;
		member.chat = (await member.web.call("POST", "/api/sessions", { title: "Mine" })).json.id;
		runner = await startRunner();
	}, 180_000);
	afterAll(async () => {
		await Promise.allSettled([runner?.close(), gate?.close()]);
		await app?.db.end();
		d?.nats.stop();
		await d?.s3.stop();
		await d?.stack.drop();
	}, 60_000);

	it("leaves the specialized tools out of the first request, finds one with tool_search, and offers it from the next request on", async () => {
		const requests: Request[] = [];
		const seen = (message: ReturnType<typeof fauxAssistantMessage>) => (ctx: Request) => (requests.push(structuredClone(ctx)), message);
		await say(admin, "what can you do with the web?", seen(toolUse(fauxToolCall("tool_search", { query: "http_request", limit: 1 }))), closing((ctx) => requests.push(structuredClone(ctx))));
		const [one, two] = requests;
		const first = { offered: offeredIn(one!), sections: sectionsIn(one!) };
		const second = { offered: offeredIn(two!), sections: sectionsIn(two!) };
		// Everyday tools are there upfront, with the two that find the rest; the specialized ones are not.
		expect(first.offered).toEqual(expect.arrayContaining(["note", "recall", "fetch_url", "shell", "file_read", "delegate", "connector_call", "tool_search", "codemode"]));
		for (const name of ["http_request", "trigger", "coding_start", "app_deploy", "browser_open", "desktop_look", "canvas_open_file", "create_agent", "generate_image", "find_connector", "ui_state", "admin_read", "hostops_exec"]) expect(first.offered).not.toContain(name);
		// tool_search names the match, and it is offered from the next request, after what was offered before.
		expect((await resultsOf(admin, "tool_search")).at(-1)).toMatch(/Loaded 1 tool\.[^]*- http_request:/);
		expect(second.offered).toEqual([...first.offered, "http_request"]);
		// The prompt does not change when a tool is loaded: tool_search has one fixed description, and codemode lists its namespaces, which the deferred tools are in, without counts.
		expect(second.sections).toEqual(first.sections);
		expect(declaredIn(two!, "tool_search")).toEqual(declaredIn(one!, "tool_search"));
		const codemode = first.sections.codemode!;
		for (const name of ["files", "memory", "skills", "connectors", "web", "coding", "browser", "desktop", "apps", "triggers", "agents", "chat", "admin", "hostops"]) expect(codemode).toMatch(new RegExp(`^## ${name}$`, "m"));
		expect(codemode).not.toMatch(/^## \w+ \(\d+/m);
	}, 120_000);

	it("keeps a loaded tool for the rest of the chat and runs it, and does not run a deferred tool that was never loaded", async () => {
		// In a chat of its own: the first test loaded http_request in the other.
		const fresh: Person = { ...admin, chat: (await admin.web.call("POST", "/api/sessions", { title: "Orders" })).json.id };
		const offered: string[][] = [];
		const seen = (message: ReturnType<typeof fauxAssistantMessage>) => (ctx: Request) => (offered.push(offeredIn(ctx)), message);
		await say(fresh, "ping the orders API", seen(toolUse(fauxToolCall("tool_search", { query: "http_request", limit: 1 }))), seen(toolUse(fauxToolCall("http_request", { method: "GET", url: ORDERS }))), closing((ctx) => offered.push(offeredIn(ctx))));
		expect(offered.map((tools) => tools.includes("http_request"))).toEqual([false, true, true]);
		expect(sent).toEqual([{ url: ORDERS, method: "GET" }]);
		await say(fresh, "open a page", toolUse(fauxToolCall("browser_open", { url: "https://example.com" })));
		expect((await resultsOf(fresh, "browser_open")).at(-1)).toMatch(/Tool browser_open is not available/);
	}, 120_000);

	it("runs a script that calls several tools at once", async () => {
		const script = `
const [time, kept] = await Promise.all([tools.current_time({}), tools.note({ title: "Tea", body: "Anibal drinks black tea" })]);
const found = await tools.recall({ pattern: "tea" });
return { zone: JSON.parse(time).timeZone, kept, found };`;
		await say(admin, "remember my tea, then find it", toolUse(fauxToolCall("codemode", { code: script })));
		expect(await returned(admin)).toMatchObject({ zone: "UTC", kept: expect.stringMatching(/^Saved as m_/), found: expect.stringContaining("Tea") });
		// The note was kept once, by the application's own service as for the model's own call.
		expect((await d.stack.admin.query("SELECT title FROM pim_app.memories WHERE owner_id = $1", [admin.ownerId])).rows).toEqual([{ title: "Tea" }]);
	}, 120_000);

	it("lets a script call a deferred tool without loading it, and a call that asks first waits for the person inside the script", async () => {
		// Calls to http_request go ahead by default; this person has them ask first.
		expect((await admin.web.call("PUT", "/api/permissions", { app: "", tool: "http_request", permission: "ask" })).status).toBe(200);
		const script = `
const request = tools.http_request({ method: "POST", url: ${JSON.stringify(ORDERS)}, body: "{\\"sku\\":1}" });
const time = await tools.current_time({});
return { year: JSON.parse(time).utc.slice(0, 2), request: await request };`;
		const end = await ask(admin, "place the order from a script", toolUse(fauxToolCall("codemode", { code: script })));
		const asked = await approval("http:request");
		expect(asked.args).toMatchObject({ method: "POST", url: ORDERS });
		// Nothing was sent before the decision, and the script's other call has finished.
		expect(changes()).toEqual([]);
		expect((await admin.web.call("POST", `/api/approvals/${asked.id}/decision`, { approve: true })).status).toBe(200);
		await end();
		expect(await returned(admin)).toEqual({ year: "20", request: expect.stringMatching(/^201 /) });
		expect(changes()).toEqual([{ url: ORDERS, method: "POST" }]);
	}, 180_000);

	it("tells a script that a person declined, and sends nothing", async () => {
		const before = sent.length;
		const end = await ask(admin, "delete the orders from a script", toolUse(fauxToolCall("codemode", { code: `try { await tools.http_request({ method: "DELETE", url: ${JSON.stringify(ORDERS)} }); return "sent"; } catch (error) { return "refused: " + error.message; }` })));
		expect((await admin.web.call("POST", `/api/approvals/${(await approval("http:request")).id}/decision`, { approve: false })).status).toBe(200);
		await end();
		expect(await returned(admin)).toMatch(/^refused: .*did not approve/);
		expect(sent.length).toBe(before);
	}, 180_000);

	it("goes on with a script that waited for an approval across a Runner's restart, sending the request once", async () => {
		const before = changes().length;
		const end = await ask(admin, "change an order from a script", toolUse(fauxToolCall("codemode", { code: `const request = await tools.http_request({ method: "PUT", url: ${JSON.stringify(ORDERS)}, body: "2" }); return { request, after: (await tools.current_time({})).length > 0 };` })));
		const asked = await approval("http:request");
		await runner.close();
		runner = await startRunner();
		expect((await admin.web.call("POST", `/api/approvals/${asked.id}/decision`, { approve: true })).status).toBe(200);
		await end();
		expect(await returned(admin)).toEqual({ request: expect.stringMatching(/^201 /), after: true });
		expect(changes().length).toBe(before + 1);
	}, 180_000);

	it("gives a script the tools its chat has: every agent of the admin the host's and the deployment's, a member's neither", async () => {
		const listing = `
const names = ALL_TOOLS.map((tool) => tool.name);
const found = (await searchTools("restart a service on this machine and read its logs", { limit: 20 })).map((tool) => tool.name);
return { hostops: names.filter((name) => name.startsWith("hostops_")), admin: names.filter((name) => /^(admin_|pim_|ui_(routes|read|write|audit))/.test(name)), found: found.filter((name) => /^(hostops_|admin_)/.test(name)), guest: names.filter((name) => name.startsWith("guest_")), shell: names.includes("shell") };`;
		// The default agent and another agent of the admin's have the same tools: no agent is told apart.
		for (const who of [admin, helper]) {
			await say(who, "what can a script do here?", toolUse(fauxToolCall("codemode", { code: listing })));
			const offered = await returned(who);
			expect(offered.hostops).toHaveLength(10);
			expect(offered.admin).toEqual(expect.arrayContaining(["admin_read", "admin_write", "pim_health", "ui_write"]));
			expect(offered.found).toEqual(expect.arrayContaining(["hostops_restart"]));
			// A guest's tools belong to a guest alone.
			expect(offered.guest).toEqual([]);
			expect(offered.shell).toBe(true);
		}
		// Without the tools in the chat, a script finds none of them, lists none, and a call to one is not a function.
		const calling = `
const failures = [];
for (const name of ["hostops_stats", "admin_read"]) {
	try { await tools[name]({ path: "/api/admin/stats" }); failures.push(name + " ran"); } catch (error) { failures.push(error.message.slice(0, 60)); }
}
return failures;`;
		await say(member, "what can a script do here?", toolUse(fauxToolCall("codemode", { code: listing })));
		expect(await returned(member)).toEqual({ hostops: [], admin: [], found: [], guest: [], shell: true });
		await say(member, "try them anyway", toolUse(fauxToolCall("codemode", { code: calling })));
		expect(await returned(member)).toEqual([expect.stringContaining("tools.hostops_stats does not exist"), expect.stringContaining("tools.admin_read does not exist")]);
		// Nor does the model hear of their namespaces.
		expect(await transcriptOf(member)).not.toMatch(/## hostops|## admin/);
		expect((await d.stack.admin.query("SELECT 1 FROM pim_app.hostops_ops")).rowCount).toBe(0);
	}, 180_000);
});
