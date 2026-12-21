// End-to-end verification of Pim's required codemode gateway, separated Pim-managed vs Outpost workspaces,
// opt-in image() artifact emission with authorization/provenance checks, scoped withOutpostContext() with
// immutable target/incarnation binding across rename/reconnect/revoke, server-enforced budgets, and no-computer baseline.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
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
const INGRESS = "ingress";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");

type Request = { messages: { role: string; sections?: Record<string, string | null>; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] }[] };
const offeredIn = (ctx: Request): string[] => {
	const tools = new Set<string>();
	for (const m of ctx.messages) if (m.role === "system") for (const t of m.toolsAdded ?? []) tools.add(t.name);
	for (const m of ctx.messages) if (m.role === "system") for (const t of m.toolsRemoved ?? []) tools.delete(t.name);
	return [...tools];
};

/** Software Outpost connecting over WebSocket to Gate's /api/computer/connect. */
const HASH_MAX = 5 * 1_048_576;
const shaOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const conflictError = (path: string, code: string, expectedHash: string, current: Buffer | undefined) =>
	Object.assign(new Error(`${path} ${code}`), {
		remote: {
			code: "conflict",
			conflict: { error: "conflict", code, path, expectedHash, currentHash: current ? shaOf(current) : null, currentSize: current?.length ?? null, currentMtime: null },
		},
	});

class FakeOutpost {
	readonly calls: { op: string; args: any }[] = [];
	readonly files = new Map<string, Buffer>();
	readonly dirs = new Set<string>(["/workspace"]);
	readonly mtimes = new Map<string, number>();
	readonly handlers = new Map<string, (args: any) => unknown>();
	closed: { code: number } | null = null;
	ws!: WebSocket;

	/** A directory at `path`: named, or with a file under it. */
	hasDir(path: string): boolean {
		return this.dirs.has(path) || [...this.files.keys()].some((k) => k.startsWith(`${path}/`));
	}

	seed(path: string, bytes: Uint8Array): void {
		this.files.set(path, Buffer.from(bytes));
		this.mtimes.set(path, Date.now());
	}

	constructor(
		private readonly port: number,
		private readonly token: string,
		readonly hostname: string,
	) {}

	async connect(): Promise<this> {
		this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/api/computer/connect`, { headers: { Authorization: `Bearer ${this.token}`, "x-pim-ingress-secret": INGRESS } });
		this.ws.on("message", (data, isBinary) => {
			if (isBinary) return;
			const m = JSON.parse(data.toString());
			if (m.type !== "call") return;
			this.calls.push({ op: m.op, args: m.args });
			const custom = this.handlers.get(m.op);
			try {
				let result: unknown;
				if (custom) result = custom(m.args);
				else if (m.op === "mkdir") {
					this.dirs.add(m.args.path);
					result = {};
				} else if (m.op === "unwatch_all" || m.op === "ping") result = {};
				else if (m.op === "rm") {
					this.files.delete(m.args.path);
					this.dirs.delete(m.args.path);
					result = {};
				} else if (m.op === "write") {
					const expected: string | undefined = m.args.expectedHash;
					const current = this.files.get(m.args.path);
					if (m.args.append === true) {
						const data = Buffer.from(m.args.data ?? "", "base64");
						this.files.set(m.args.path, Buffer.concat([current ?? Buffer.alloc(0), data]));
						this.mtimes.set(m.args.path, Date.now());
						result = { bytes: this.files.get(m.args.path)!.length };
					} else if (typeof m.args.from === "string") {
						const staged = this.files.get(m.args.from);
						if (!staged) throw Object.assign(new Error(`ENOENT: ${m.args.from}`), { remote: { code: "ENOENT" } });
						if (expected === "absent" && current) throw conflictError(m.args.path, "exists", expected, current);
						if (expected && expected !== "absent" && (!current || shaOf(current) !== expected)) throw conflictError(m.args.path, current ? "hash_mismatch" : "missing", expected, current);
						this.files.set(m.args.path, staged);
						this.files.delete(m.args.from);
						this.mtimes.set(m.args.path, Date.now());
						result = { sha256: staged.length <= HASH_MAX ? shaOf(staged) : null, size: staged.length, mtime: Date.now() };
					} else {
						const data = Buffer.from(m.args.data ?? "", "base64");
						if (expected === "absent" && current) throw conflictError(m.args.path, "exists", expected, current);
						if (expected && expected !== "absent" && (!current || shaOf(current) !== expected)) throw conflictError(m.args.path, current ? "hash_mismatch" : "missing", expected, current);
						this.files.set(m.args.path, data);
						this.mtimes.set(m.args.path, Date.now());
						result = { sha256: data.length <= HASH_MAX ? shaOf(data) : null, size: data.length, mtime: Date.now() };
					}
				} else if (m.op === "stat") {
					const buf = this.files.get(m.args.path);
					if (!buf && this.hasDir(m.args.path)) {
						result = { isFile: false, isDirectory: true, size: 0, mtime: this.mtimes.get(m.args.path) ?? 0, mtimeMs: this.mtimes.get(m.args.path) ?? 0, sha256: null };
					} else if (!buf) throw Object.assign(new Error(`ENOENT: ${m.args.path}`), { remote: { code: "ENOENT" } });
					else result = { isFile: true, isDirectory: false, size: buf.length, mtime: this.mtimes.get(m.args.path) ?? 0, mtimeMs: this.mtimes.get(m.args.path) ?? 0, sha256: buf.length <= HASH_MAX ? shaOf(buf) : null };
				} else if (m.op === "read") {
					const buf = this.files.get(m.args.path);
					if (!buf) throw Object.assign(new Error(`ENOENT: ${m.args.path}`), { remote: { code: "ENOENT" } });
					const slice = buf.subarray(m.args.offset ?? 0, (m.args.offset ?? 0) + (m.args.length ?? buf.length));
					result = { data: slice.toString("base64"), size: buf.length };
				} else if (m.op === "exec") {
					result = { exitCode: 0, signal: null, stdout: `[${this.hostname}] ${m.args.command}`, stderr: "", cwd: "/home/outpost" };
				} else if (m.op === "driver" && m.args.tool === "get_desktop_state") {
					result = {
						content: [
							{ type: "text", text: `Desktop on ${this.hostname}: 1 window` },
							{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" },
						],
					};
				} else {
					throw Object.assign(new Error(`unknown op ${m.op}`), { remote: { code: "ENOSYS" } });
				}
				this.ws.send(JSON.stringify({ type: "reply", id: m.id, result }));
			} catch (error) {
				this.ws.send(JSON.stringify({ type: "reply", id: m.id, error: { message: (error as Error).message, ...(error as { remote?: object }).remote } }));
			}
		});
		this.ws.on("close", (code) => (this.closed = { code }));
		await new Promise<void>((resolve, reject) => (this.ws.once("open", () => resolve()), this.ws.once("error", reject)));
		this.ws.send(JSON.stringify({ type: "hello", agent: "pim-computer", hostname: this.hostname, platform: "linux", arch: "x64", user: "me", root: "/home/outpost", browser: null, screen: true, desktop: true, version: 2 }));
		return this;
	}
}

real("codemode-first gateway, opt-in images, and scoped multi-device Outposts", () => {
	let d: Deployment;
	let gate: Process;
	let runner: Process;
	let app: App;
	let ada: { web: Client; ownerId: string; chat: string };
	let bob: { web: Client; ownerId: string; chat: string };
	let n = 0;
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	const toolUse = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
	const outposts: FakeOutpost[] = [];

	const rawEntries = async (who: { ownerId: string; chat: string }) => {
		const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_app.conversations WHERE public_chat_id = $1", [who.chat])).rows[0];
		const inside = (await d.stack.admin.query("SELECT min(conversation_id) AS id FROM pim_runtime.entries WHERE owner_id = $1 AND partition_id = $2", [who.ownerId, c.partition_id])).rows[0]?.id;
		return readTranscript(d.stack.runtime, who.ownerId, c.partition_id, Number(inside ?? c.conversation_id));
	};
	const toolMessages = async (who: { ownerId: string; chat: string }, toolName?: string) => {
		const entries = (await rawEntries(who)) as { model?: { role: string; toolName?: string; isError?: boolean; content: { type: string; text?: string; data?: string; mimeType?: string; mediaRef?: { sha256: string; bytes: number } }[]; details?: { calls?: any[] } }[] }[];
		return entries.flatMap((e) => (e.model ?? []).filter((m) => m.role === "toolResult" && (!toolName || m.toolName === toolName)));
	};
	const lastOutputText = async (who: { ownerId: string; chat: string }) => {
		const msg = (await toolMessages(who, "codemode")).at(-1)!;
		const full = msg.content.filter((p) => p.type === "text").map((p) => p.text ?? "").join("");
		const idx = full.indexOf("Output:\n");
		return idx >= 0 ? full.slice(idx + "Output:\n".length) : full;
	};
	const lastOutputJson = async (who: { ownerId: string; chat: string }) => JSON.parse(await lastOutputText(who));

	const ask = async (who: { web: Client; ownerId: string; chat: string }, words: string, ...script: unknown[]) => {
		n++;
		faux.setResponses([...script, fauxAssistantMessage(`done ${n}`)] as never);
		expect((await who.web.call("POST", `/api/sessions/${who.chat}/messages`, { commandId: `co-${n}`, text: words })).status).toBe(202);
		const mine = n;
		return () => waitFor(`turn "${words}"`, async () => (replied(JSON.stringify(await rawEntries(who)), `done ${mine}`) ? true : undefined), 60_000);
	};
	const say = async (who: { web: Client; ownerId: string; chat: string }, words: string, ...script: unknown[]) => (await ask(who, words, ...script))();
	const waitApproval = (action: string) => waitFor(`approval ${action}`, async () => (await d.stack.admin.query("SELECT id, args FROM pim_app.approvals WHERE state = 'waiting' AND tool = $1 ORDER BY created_at DESC LIMIT 1", [action])).rows[0], 60_000);

	beforeAll(async () => {
		const stack = await createStack();
		d = { stack, nats: await startNats(), s3: await startS3(), gatePort: await freePort(), ingressSecret: INGRESS };
		app = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore());
		gate = await start(d, "gate");
		const adaWeb = new Client(base(gate), INGRESS);
		const regAda = await adaWeb.call("POST", "/auth/register", { username: "ada", bootstrap: await app.identity.issueClaim("bootstrap", null, 3_600_000), session: true });
		expect(regAda.status).toBe(201);
		await adaWeb.call("GET", "/api/agents");
		const adaChat = (await adaWeb.call("POST", "/api/sessions", { title: "Codemode" })).json.id;
		ada = { web: adaWeb, ownerId: regAda.json.account.ownerId, chat: adaChat };

		await adaWeb.call("POST", "/api/admin/registration", { open: true });
		const bobWeb = new Client(base(gate), INGRESS);
		const regBob = await bobWeb.call("POST", "/auth/register", { username: "bob", session: true });
		expect(regBob.status).toBe(201);
		await bobWeb.call("GET", "/api/agents");
		const bobChat = (await bobWeb.call("POST", "/api/sessions", { title: "Bob" })).json.id;
		bob = { web: bobWeb, ownerId: regBob.json.account.ownerId, chat: bobChat };

		runner = await start(
			d,
			"runner",
			{
				pollMs: 40,
				providers: () => [faux.provider],
				codemodeLimits: { maxActiveCpuMs: 600, maxToolCalls: 8, maxConcurrentToolCalls: 4 },
			},
			{ PIM_DEFAULT_MODEL: "faux/m", PIM_APP_DATABASE_URL: stack.url("gate") },
		);
	}, 180_000);

	afterAll(async () => {
		for (const o of outposts) o.ws?.terminate();
		await Promise.allSettled([runner?.close(), gate?.close()]);
		await app?.db.end();
		d?.nats.stop();
		await d?.s3.stop();
		await d?.stack.drop();
	}, 60_000);

	it("enforces codemode as the sole model-facing tool, rejects raw calls & recursion, and passes the no-computer baseline", async () => {
		const seenOffered: string[][] = [];
		// 1. Plain natural-language reply works with zero tool calls and sees ONLY `codemode` offered.
		n++;
		faux.setResponses([
			(ctx: Request) => {
				seenOffered.push(offeredIn(ctx));
				return fauxAssistantMessage(`plain ${n}`);
			},
		] as never);
		expect((await ada.web.call("POST", `/api/sessions/${ada.chat}/messages`, { commandId: `co-${n}`, text: "just say hi" })).status).toBe(202);
		const plainN = n;
		await waitFor("plain reply", async () => (replied(JSON.stringify(await rawEntries(ada)), `plain ${plainN}`) ? true : undefined), 30_000);
		expect(seenOffered[0]).toEqual(["codemode"]);

		// 2. Direct model calls to underlying tools (note, hostops_stats, outpost_shell) are rejected by the runtime.
		await say(ada, "try raw tool calls", toolUse(fauxToolCall("note", { title: "Bad", body: "Direct" }), fauxToolCall("hostops_stats", {})));
		const rawResults = await toolMessages(ada);
		expect(rawResults.filter((m) => m.toolName === "note").at(-1)?.isError).toBe(true);
		expect(rawResults.filter((m) => m.toolName === "hostops_stats").at(-1)?.isError).toBe(true);

		// Upload a real PNG into Ada's Pim-managed files while ZERO Outposts are paired.
		const putRes = await fetch(`${base(gate)}/api/files/content?path=${encodeURIComponent("/workspace/pic.png")}`, {
			method: "PUT",
			headers: { "x-pim-ingress-secret": INGRESS, cookie: ada.web.cookie, origin: base(gate), "content-type": "image/png" },
			body: PNG,
		});
		expect(putRes.status).toBe(200);

		// 3. Codemode cannot recursively invoke itself, and works with zero Outposts paired (no-computer baseline: Pim files + memory).
		await say(
			ada,
			"no-computer baseline",
			toolUse(
				fauxToolCall("codemode", {
					code: `
const hasRecursive = "codemode" in tools;
await tools.file_write({ path: "/workspace/cloud.txt", content: "durable-in-pim" });
const read = await tools.file_read({ path: "/workspace/cloud.txt" });
const kept = await tools.note({ title: "CloudNote", body: "works offline" });
const found = await tools.recall({ pattern: "works offline" });
const outpostsList = await listOutposts();
let directOutpostErr = null;
try { await tools.outpost_shell({ command: "echo nope" }); } catch (e) { directOutpostErr = String(e.message); }
return { hasRecursive, read, kept, found, outpostsCount: outpostsList.length, directOutpostErr };`,
				}),
			),
		);
		const rawText1 = await lastOutputText(ada);
		let res: any;
		try {
			res = JSON.parse(rawText1);
		} catch {
			throw new Error(`Expected JSON in Test 1, got: ${rawText1}`);
		}
		expect(res.hasRecursive).toBe(false);
		expect(res.read).toContain("durable-in-pim");
		expect(res.kept).toMatch(/^Saved as m_/);
		expect(res.found).toContain("CloudNote");
		expect(res.outpostsCount).toBe(0);
		expect(res.directOutpostErr).toMatch(/withOutpostContext|does not exist|not a function/i);
	}, 120_000);

	it("separates Pim files from Outpost files, runs parallel withOutpostContext scopes, and refuses offline fallback", async () => {
		const pAlpha = await ada.web.call("POST", "/api/outposts", { name: "Alpha" });
		const pBeta = await ada.web.call("POST", "/api/outposts", { name: "Beta" });
		expect(pAlpha.status).toBe(201);
		expect(pBeta.status).toBe(201);

		const alpha = await new FakeOutpost(d.gatePort, pAlpha.json.token, "alpha-box").connect();
		const beta = await new FakeOutpost(d.gatePort, pBeta.json.token, "beta-box").connect();
		outposts.push(alpha, beta);
		await waitFor("both outposts online", async () => {
			const list = (await ada.web.call("GET", "/api/outposts")).json.outposts as { name: string; online: boolean }[];
			return list.filter((o) => o.online).length === 2 ? true : undefined;
		});

		// Parallel withOutpostContext scopes + separate Pim file write (must stay in Pim, never on Alpha/Beta).
		await say(
			ada,
			"parallel outposts and pim file",
			toolUse(
				fauxToolCall("codemode", {
					code: `
await tools.file_write({ path: "/workspace/pim-only.txt", content: "pim-cloud-only" });
const [aRes, bRes] = await Promise.all([
  withOutpostContext("Alpha", async (outpost) => {
    await outpost.fileWrite({ path: "/workspace/hello.txt", content: "alpha-file" });
    const sh = await outpost.shell({ command: "hostname" });
    return { id: outpost.id, sh };
  }),
  withOutpostContext("Beta", async (outpost) => {
    await outpost.fileWrite({ path: "/workspace/hello.txt", content: "beta-file" });
    const sh = await outpost.shell({ command: "hostname" });
    return { id: outpost.id, sh };
  }),
]);
return { aRes, bRes };`,
				}),
			),
		);
		const parallel = await lastOutputJson(ada);
		expect(parallel.aRes.sh).toContain("[alpha-box] hostname");
		expect(parallel.bRes.sh).toContain("[beta-box] hostname");
		expect(alpha.files.get("/workspace/hello.txt")?.toString("utf8")).toBe("alpha-file");
		expect(beta.files.get("/workspace/hello.txt")?.toString("utf8")).toBe("beta-file");
		// Pim-managed file was NEVER written to either Outpost!
		expect(alpha.files.has("/workspace/pim-only.txt")).toBe(false);
		expect(beta.files.has("/workspace/pim-only.txt")).toBe(false);

		// Inspectable nested details with Outpost labels are recorded on the codemode toolResult.
		const details = (await toolMessages(ada, "codemode")).at(-1)?.details;
		expect(details?.calls?.some((c: any) => c.name === "outpost_shell" && c.outpost?.label === "Alpha")).toBe(true);
		expect(details?.calls?.some((c: any) => c.name === "outpost_shell" && c.outpost?.label === "Beta")).toBe(true);

		// Take Alpha offline: explicit Outpost operations on Alpha MUST fail offline (never fall back to Beta or Pim cloud!).
		alpha.ws.close();
		await waitFor("Alpha offline", async () => {
			const list = (await ada.web.call("GET", "/api/outposts")).json.outposts as { name: string; online: boolean }[];
			return list.find((o) => o.name === "Alpha")?.online === false ? true : undefined;
		});
		await say(
			ada,
			"offline outpost must not fallback",
			toolUse(
				fauxToolCall("codemode", {
					code: `
let err = null;
try {
  await withOutpostContext("Alpha", async (outpost) => outpost.fileRead({ path: "/workspace/cloud.txt" }));
} catch (e) {
  err = String(e.message);
}
const pimStillWorks = await tools.file_read({ path: "/workspace/pim-only.txt" });
const betaStillWorks = await withOutpostContext("Beta", async (outpost) => outpost.fileRead({ path: "/workspace/hello.txt" }));
return { err, pimStillWorks, betaStillWorks };`,
				}),
			),
		);
		const offlineRes = await lastOutputJson(ada);
		expect(offlineRes.err).toBeTruthy();
		expect(offlineRes.pimStillWorks).toContain("pim-cloud-only");
		expect(offlineRes.betaStillWorks).toContain("beta-file");

		// Reconnect Alpha for subsequent tests.
		const alpha2 = await new FakeOutpost(d.gatePort, pAlpha.json.token, "alpha-box-2").connect();
		outposts.push(alpha2);
		await waitFor("Alpha online again", async () => {
			const list = (await ada.web.call("GET", "/api/outposts")).json.outposts as { name: string; online: boolean }[];
			return list.find((o) => o.name === "Alpha")?.online === true ? true : undefined;
		});
	}, 120_000);

	it("preserves immutable target binding across rename/reconnect during approval waits without consuming active CPU budget", async () => {
		// Require approval for outpost_shell so we can test rename + reconnect + long approval wait!
		expect((await ada.web.call("PUT", "/api/permissions", { app: "", tool: "outpost_shell", permission: "ask" })).status).toBe(200);
		const list = (await ada.web.call("GET", "/api/outposts")).json.outposts as { id: string; name: string }[];
		const alphaId = list.find((o) => o.name === "Alpha")!.id;
		const betaId = list.find((o) => o.name === "Beta")!.id;

		// 1. Start shell on Alpha; while approval waits (> maxActiveCpuMs = 600ms!), rename Alpha -> Alpha-Old and pair a brand-new Alpha!
		const endRename = await ask(
			ada,
			"run on alpha while renamed",
			toolUse(fauxToolCall("codemode", { code: `return await withOutpostContext("Alpha", async (outpost) => outpost.shell({ command: "echo bound-target" }));` })),
		);
		const ap1 = await waitApproval("computer:shell");
		expect(ap1.args).toMatchObject({ outpost: "Alpha", outpostId: alphaId });

		// Wait > maxActiveCpuMs (750ms > 600ms) while parked on human approval, AND rename Alpha + create a decoy "Alpha"!
		await new Promise((r) => setTimeout(r, 750));
		expect((await ada.web.call("PATCH", `/api/outposts/${alphaId}`, { name: "Alpha-Old" })).status).toBe(200);
		const decoyPair = await ada.web.call("POST", "/api/outposts", { name: "Alpha" });
		expect(decoyPair.status).toBe(201);
		const decoyConn = await new FakeOutpost(d.gatePort, decoyPair.json.token, "decoy-alpha").connect();
		outposts.push(decoyConn);

		expect((await ada.web.call("POST", `/api/approvals/${ap1.id}/approve`, {})).status).toBe(200);
		await endRename();
		// Must have executed on the ORIGINAL Alpha (`alpha-box-2`), NOT the newly paired decoy "Alpha"!
		expect(await lastOutputText(ada)).toContain("[alpha-box-2] echo bound-target");
		expect(decoyConn.calls.filter((c) => c.op === "exec")).toHaveLength(0);

		// 2. Start shell on Beta; while approval waits, reconnect Beta (new incarnation). Approval MUST fail closed (stale_incarnation)!
		const endReconnect = await ask(
			ada,
			"run on beta across reconnect",
			toolUse(fauxToolCall("codemode", { code: `return await withOutpostContext("Beta", async (outpost) => outpost.shell({ command: "echo stale-inc" }));` })),
		);
		const ap2 = await waitApproval("computer:shell");
		expect(ap2.args).toMatchObject({ outpost: "Beta", outpostId: betaId });

		// Find Beta's token by reconnecting? Wait: instead pair a fresh Beta2 with known token for clean reconnect test, or close Beta so it goes offline!
		const betaPair = await ada.web.call("POST", "/api/outposts", { name: "Gamma" });
		const gamma1 = await new FakeOutpost(d.gatePort, betaPair.json.token, "gamma-v1").connect();
		outposts.push(gamma1);
		// Deny ap2 first, then test reconnect cleanly on Gamma where we hold its token.
		expect((await ada.web.call("POST", `/api/approvals/${ap2.id}/deny`, {})).status).toBe(200);
		await endReconnect();

		const endGamma = await ask(
			ada,
			"run on gamma across reconnect",
			toolUse(
				fauxToolCall("codemode", {
					code: `try { return { ok: true, out: await withOutpostContext("Gamma", async (o) => o.shell({ command: "echo stale" })) }; } catch (e) { return { ok: false, err: String(e.message) }; }`,
				}),
			),
		);
		const apGamma = await waitApproval("computer:shell");
		// Reconnect Gamma with same token -> gets a new incarnation and closes gamma1 with 4409!
		const gamma2 = await new FakeOutpost(d.gatePort, betaPair.json.token, "gamma-v2").connect();
		outposts.push(gamma2);
		await waitFor("gamma1 replaced", () => gamma1.closed?.code === 4409);

		expect((await ada.web.call("POST", `/api/approvals/${apGamma.id}/approve`, {})).status).toBe(200);
		await endGamma();
		const gammaRes = await lastOutputJson(ada);
		expect(gammaRes.ok).toBe(false);
		expect(gammaRes.err).toMatch(/reconnected|incarnation|stale/i);
		expect(gamma2.calls.filter((c) => c.op === "exec")).toHaveLength(0);

		// Restore outpost_shell permission to "on".
		expect((await ada.web.call("PUT", "/api/permissions", { app: "", tool: "outpost_shell", permission: "on" })).status).toBe(200);
	}, 180_000);

	it("keeps images opt-in via image(), preserves artifact provenance, and blocks cross-owner / tampered handles", async () => {
		// Verify untargeted PUT /api/files/content returns 409 when multiple Outposts exist (pic.png was already uploaded into Pim-managed S3 storage in Test 1).
		const ambigPut = await fetch(`${base(gate)}/api/files/content?path=${encodeURIComponent("/workspace/other.png")}`, {
			method: "PUT",
			headers: { "x-pim-ingress-secret": INGRESS, cookie: ada.web.cookie, origin: base(gate), "content-type": "image/png" },
			body: PNG,
		});
		expect(ambigPut.status).toBe(409);

		// 1. Capture desktop + read Pim PNG WITHOUT calling image(): NO image blocks in model context!
		await say(
			ada,
			"capture without emitting image",
			toolUse(
				fauxToolCall("codemode", {
					code: `
const filePic = await tools.file_read({ path: "/workspace/pic.png" });
const shot = await withOutpostContext("Gamma", async (o) => o.desktopLook({}));
return { filePic, shot };`,
				}),
			),
		);
		const noEmitMsg = (await toolMessages(ada, "codemode")).at(-1)!;
		expect(noEmitMsg.content.some((p) => p.type === "image")).toBe(false);
		const captured = await lastOutputJson(ada);
		expect(captured.filePic.kind).toBe("image");
		expect(captured.filePic.image.type).toBe("image_artifact");
		expect(captured.shot.image.type).toBe("image_artifact");
		expect(captured.shot.image.outpost.label).toBe("Gamma");

		// 2. Explicitly emit the captured desktop screenshot via image(shot.image): actual pixels enter model context!
		await say(
			ada,
			"emit desktop screenshot explicitly",
			toolUse(
				fauxToolCall("codemode", {
					code: `
const shot = await withOutpostContext("Gamma", async (o) => o.desktopLook({}));
await image(shot.image);
return { emitted: shot.image.path, outpost: shot.outpost.label };`,
				}),
			),
		);
		const emitMsg = (await toolMessages(ada, "codemode")).at(-1)!;
		const imgParts = emitMsg.content.filter((p) => p.type === "image");
		expect(imgParts).toHaveLength(1);
		expect(imgParts[0]!.mimeType).toBe("image/png");
		// The picture is kept in the object store, so the stored entry names it instead of carrying it.
		expect(imgParts[0]!.data).toBeUndefined();
		expect(imgParts[0]!.mediaRef!.bytes).toBeGreaterThan(10);

		// 3. Cross-owner image artifact handle MUST be rejected when Bob tries to emit Ada's artifact handle!
		const adaArtifactRef = captured.shot.image;
		await say(
			bob,
			"bob tries cross-owner artifact",
			toolUse(
				fauxToolCall("codemode", {
					code: `try { await image(${JSON.stringify(adaArtifactRef)}); return { ok: true }; } catch (e) { return { ok: false, err: String(e.message) }; }`,
				}),
			),
		);
		const bobMsg = (await toolMessages(bob, "codemode")).at(-1)!;
		expect(bobMsg.content.some((p) => p.type === "image")).toBe(false);
		const bobRes = await lastOutputJson(bob);
		expect(bobRes.ok).toBe(false);
		expect(bobRes.err).toMatch(/Cross-owner|forbidden/i);

		// 4. Tampered SHA-256 on Ada's own handle MUST be rejected!
		const tamperedRef = { ...captured.filePic.image, sha256: "0".repeat(64) };
		await say(
			ada,
			"tampered sha256 handle",
			toolUse(
				fauxToolCall("codemode", {
					code: `try { await image(${JSON.stringify(tamperedRef)}); return { ok: true }; } catch (e) { return { ok: false, err: String(e.message) }; }`,
				}),
			),
		);
		const tamperRes = await lastOutputJson(ada);
		expect(tamperRes.ok).toBe(false);
		expect(tamperRes.err).toMatch(/sha256 mismatch/i);
	}, 120_000);

	it("enforces server-side active CPU and maxCalls budgets", async () => {
		// 1. Runaway CPU loop must fail within maxActiveCpuMs (600ms).
		await say(ada, "cpu loop", toolUse(fauxToolCall("codemode", { code: `while (true) {}` })));
		const cpuMsg = (await toolMessages(ada, "codemode")).at(-1)!;
		expect(cpuMsg.isError).toBe(true);
		expect(cpuMsg.content.map((p) => p.text ?? "").join("")).toMatch(/CPU|time|limit|abort/i);

		// 2. Exceeding maxCalls (8) must fail cleanly.
		await say(
			ada,
			"too many calls",
			toolUse(
				fauxToolCall("codemode", {
					code: `for (let i = 0; i < 12; i++) await tools.current_time({}); return "done";`,
				}),
			),
		);
		const capMsg = (await toolMessages(ada, "codemode")).at(-1)!;
		expect(capMsg.isError).toBe(true);
		expect(capMsg.content.map((p) => p.text ?? "").join("")).toMatch(/limit|maximum|calls/i);
	}, 120_000);

	// Binary transfer between Pim-managed files and a bound Outpost, through the real scoped tool.
	const pimRow = async (path: string) =>
		(await d.stack.admin.query("SELECT size, sha256 FROM pim_app.objects WHERE key = $1 AND purpose = 'file' AND deleted_at IS NULL", [`${ada.ownerId}/files${path}`])).rows[0] as { size: string; sha256: string } | undefined;
	const transferScript = (scope: string, args: Record<string, unknown>) =>
		`try { const r = await withOutpostContext(${JSON.stringify(scope)}, async (o) => o.fileTransfer(${JSON.stringify(args)})); return { ok: true, r }; } catch (e) { return { ok: false, err: String(e.message) }; }`;

	it("transfers binary files both ways with approval binding, hash preconditions, and no byte leakage", async () => {
		const beta = outposts.find((o) => o.hostname === "beta-box")!;
		const list = (await ada.web.call("GET", "/api/outposts")).json.outposts as { id: string; name: string }[];
		const betaId = list.find((o) => o.name === "Beta")!.id;
		const arbitrary = Buffer.concat([Buffer.from([0, 1, 2, 0, 255, 254, 0, 65]), PNG, Buffer.from("pim-transfer-trail\0")]);
		const arbitraryHash = shaOf(arbitrary);
		beta.seed("/workspace/xfer/in.bin", arbitrary);

		// The scoped method is discoverable with its direction semantics.
		await say(
			ada,
			"discover fileTransfer",
			toolUse(
				fauxToolCall("codemode", {
					code: `let found = false; for (const name of ["outpost.fileTransfer", "outpost_file_transfer"]) { try { const d = await describeTool(name); if (typeof d === "string" && d.includes("fileTransfer") && d.includes("to_outpost") && d.includes("from_outpost")) found = true; } catch {} } return { found };`,
				}),
			),
		);
		expect((await lastOutputJson(ada)).found).toBe(true);

		// Default permission asks first: the approval names direction, both paths, device and incarnation. Denying transfers nothing.
		const endDeny = await ask(
			ada,
			"transfer denied",
			toolUse(fauxToolCall("codemode", { code: transferScript("Beta", { direction: "from_outpost", sourcePath: "/workspace/xfer/in.bin", destinationPath: "/workspace/xfer/denied.bin" }) })),
		);
		const apDeny = await waitApproval("computer:file_transfer");
		expect(apDeny.args).toMatchObject({ direction: "from_outpost", sourcePath: "/workspace/xfer/in.bin", destinationPath: "/workspace/xfer/denied.bin", expectedHash: "absent", outpost: "Beta", outpostId: betaId });
		expect(apDeny.args.summary).toContain("Beta");
		expect(apDeny.args.outpostIncarnation).toBeTruthy();
		expect((await ada.web.call("POST", `/api/approvals/${apDeny.id}/deny`, {})).status).toBe(200);
		await endDeny();
		expect(await lastOutputText(ada)).toMatch(/did not approve/i);
		expect(await pimRow("/workspace/xfer/denied.bin")).toBeUndefined();

		// Approving copies the bytes; the script gets a compact receipt, never the bytes.
		const endApprove = await ask(
			ada,
			"transfer approved",
			toolUse(fauxToolCall("codemode", { code: transferScript("Beta", { direction: "from_outpost", sourcePath: "/workspace/xfer/in.bin", destinationPath: "/workspace/xfer/in.bin" }) })),
		);
		const apOk = await waitApproval("computer:file_transfer");
		expect((await ada.web.call("POST", `/api/approvals/${apOk.id}/approve`, {})).status).toBe(200);
		await endApprove();
		const approved = await lastOutputJson(ada);
		expect(approved.ok).toBe(true);
		expect(approved.r).toMatchObject({ direction: "from_outpost", sourcePath: "/workspace/xfer/in.bin", destinationPath: "/workspace/xfer/in.bin", bytes: arbitrary.length, sha256: arbitraryHash });
		expect(approved.r.outpost).toMatchObject({ id: betaId, label: "Beta" });
		expect(approved.r.outpost.incarnation).toBeTruthy();
		expect(JSON.stringify(approved.r)).not.toContain(arbitrary.subarray(0, 32).toString("base64"));
		expect(await pimRow("/workspace/xfer/in.bin")).toMatchObject({ sha256: arbitraryHash, size: String(arbitrary.length) });
		expect(JSON.stringify(await rawEntries(ada))).not.toContain(arbitrary.toString("base64"));

		// Let the rest run without asking, as the person may choose in Settings.
		expect((await ada.web.call("PUT", "/api/permissions", { app: "", tool: "outpost_file_transfer", permission: "on" })).status).toBe(200);

		// A real PNG already in Pim files copies to the Outpost byte for byte.
		await say(ada, "png to outpost", toolUse(fauxToolCall("codemode", { code: transferScript("Beta", { direction: "to_outpost", sourcePath: "/workspace/pic.png", destinationPath: "/workspace/xfer/pic.png" }) })));
		const pngRes = await lastOutputJson(ada);
		expect(pngRes).toMatchObject({ ok: true });
		expect(pngRes.r.sha256).toBe(shaOf(PNG));
		expect(beta.files.get("/workspace/xfer/pic.png")).toEqual(PNG);
		expect([...beta.files.keys()].filter((k) => k.includes(".pim-transfer-"))).toEqual([]);

		// No blind overwrite: the default refuses over an existing file, and a wrong expectedHash too; the right one replaces exactly that version.
		await say(ada, "no blind overwrite", toolUse(fauxToolCall("codemode", { code: transferScript("Beta", { direction: "to_outpost", sourcePath: "/workspace/pic.png", destinationPath: "/workspace/xfer/pic.png" }) })));
		expect(await lastOutputText(ada)).toMatch(/already exists/i);
		expect(beta.files.get("/workspace/xfer/pic.png")).toEqual(PNG);
		await say(
			ada,
			"wrong expected hash",
			toolUse(fauxToolCall("codemode", { code: transferScript("Beta", { direction: "to_outpost", sourcePath: "/workspace/xfer/in.bin", destinationPath: "/workspace/xfer/pic.png", expectedHash: arbitraryHash }) })),
		);
		expect(await lastOutputText(ada)).toMatch(/expectedHash|no longer/i);
		expect(beta.files.get("/workspace/xfer/pic.png")).toEqual(PNG);
		await say(
			ada,
			"replace at expected hash",
			toolUse(fauxToolCall("codemode", { code: transferScript("Beta", { direction: "to_outpost", sourcePath: "/workspace/xfer/in.bin", destinationPath: "/workspace/xfer/pic.png", expectedHash: shaOf(PNG) }) })),
		);
		const replaced = await lastOutputJson(ada);
		expect(replaced.ok).toBe(true);
		expect(replaced.r.sha256).toBe(arbitraryHash);
		expect(beta.files.get("/workspace/xfer/pic.png")).toEqual(arbitrary);
		expect([...beta.files.keys()].filter((k) => k.includes(".pim-transfer-"))).toEqual([]);

		// Empty files cross in both directions.
		beta.seed("/workspace/xfer/empty.bin", Buffer.alloc(0));
		await say(ada, "empty from outpost", toolUse(fauxToolCall("codemode", { code: transferScript("Beta", { direction: "from_outpost", sourcePath: "/workspace/xfer/empty.bin", destinationPath: "/workspace/xfer/empty.bin" }) })));
		const emptyIn = await lastOutputJson(ada);
		expect(emptyIn.r).toMatchObject({ bytes: 0, sha256: shaOf(Buffer.alloc(0)) });
		await say(ada, "empty to outpost", toolUse(fauxToolCall("codemode", { code: transferScript("Beta", { direction: "to_outpost", sourcePath: "/workspace/xfer/empty.bin", destinationPath: "/workspace/xfer/empty2.bin" }) })));
		expect((await lastOutputJson(ada)).ok).toBe(true);
		expect(beta.files.get("/workspace/xfer/empty2.bin")).toEqual(Buffer.alloc(0));

		// More than one bounded chunk each way on a multi-MiB binary payload.
		const big = Buffer.alloc(2_621_440);
		for (let i = 0; i < big.length; i++) big[i] = i % 251;
		beta.seed("/workspace/xfer/big.bin", big);
		const callsBefore = beta.calls.length;
		await say(ada, "big from outpost", toolUse(fauxToolCall("codemode", { code: transferScript("Beta", { direction: "from_outpost", sourcePath: "/workspace/xfer/big.bin", destinationPath: "/workspace/xfer/big.bin" }) })));
		const bigIn = await lastOutputJson(ada);
		expect(bigIn.r).toMatchObject({ bytes: big.length, sha256: shaOf(big) });
		const readCalls = beta.calls.slice(callsBefore).filter((c) => c.op === "read");
		expect(readCalls.length).toBeGreaterThanOrEqual(3);
		const appendsBefore = beta.calls.filter((c) => c.op === "write" && c.args.append === true).length;
		await say(ada, "big to outpost", toolUse(fauxToolCall("codemode", { code: transferScript("Beta", { direction: "to_outpost", sourcePath: "/workspace/xfer/big.bin", destinationPath: "/workspace/xfer/big2.bin" }) })));
		const bigOut = await lastOutputJson(ada);
		expect(bigOut.ok).toBe(true);
		expect(beta.files.get("/workspace/xfer/big2.bin")).toEqual(big);
		expect(beta.calls.filter((c) => c.op === "write" && c.args.append === true).length - appendsBefore).toBeGreaterThanOrEqual(3);
	}, 240_000);

	it("refuses transfers offline, revoked, cross-owner, on source mutation, and beyond the size bound", async () => {
		const beta = outposts.find((o) => o.hostname === "beta-box")!;
		const epsPair = await ada.web.call("POST", "/api/outposts", { name: "Epsilon" });
		expect(epsPair.status).toBe(201);
		const eps1 = await new FakeOutpost(d.gatePort, epsPair.json.token, "eps-v1").connect();
		outposts.push(eps1);
		await waitFor("epsilon online", async () => {
			const list = (await ada.web.call("GET", "/api/outposts")).json.outposts as { name: string; online: boolean }[];
			return list.find((o) => o.name === "Epsilon")?.online === true ? true : undefined;
		});
		eps1.seed("/workspace/xfer/eps.bin", Buffer.from("epsilon-bytes\0\x01"));

		// A reconnect while the approval waits fails the transfer closed on the stale incarnation.
		expect((await ada.web.call("PUT", "/api/permissions", { app: "", tool: "outpost_file_transfer", permission: "ask" })).status).toBe(200);
		const endStale = await ask(
			ada,
			"transfer across reconnect",
			toolUse(fauxToolCall("codemode", { code: transferScript("Epsilon", { direction: "from_outpost", sourcePath: "/workspace/xfer/eps.bin", destinationPath: "/workspace/xfer/eps.bin" }) })),
		);
		const apStale = await waitApproval("computer:file_transfer");
		const eps2 = await new FakeOutpost(d.gatePort, epsPair.json.token, "eps-v2").connect();
		outposts.push(eps2);
		// The same machine reconnected: its files are still there.
		eps2.seed("/workspace/xfer/eps.bin", Buffer.from("epsilon-bytes\0\x01"));
		await waitFor("eps-v1 replaced", () => eps1.closed?.code === 4409);
		expect((await ada.web.call("POST", `/api/approvals/${apStale.id}/approve`, {})).status).toBe(200);
		await endStale();
		expect(await lastOutputText(ada)).toMatch(/reconnected|incarnation|stale/i);
		expect(eps2.calls.filter((c) => c.op === "read" || c.op === "write")).toHaveLength(0);
		expect(await pimRow("/workspace/xfer/eps.bin")).toBeUndefined();
		expect((await ada.web.call("PUT", "/api/permissions", { app: "", tool: "outpost_file_transfer", permission: "on" })).status).toBe(200);

		// The bound scope is the only device touched: Epsilon's file does not appear on Beta.
		await say(ada, "epsilon transfer", toolUse(fauxToolCall("codemode", { code: transferScript("Epsilon", { direction: "from_outpost", sourcePath: "/workspace/xfer/eps.bin", destinationPath: "/workspace/xfer/eps.bin" }) })));
		expect((await lastOutputJson(ada)).ok).toBe(true);
		expect(beta.files.has("/workspace/xfer/eps.bin")).toBe(false);

		// Another owner cannot bind Ada's outpost at all.
		await say(bob, "bob borrows beta", toolUse(fauxToolCall("codemode", { code: transferScript("Beta", { direction: "from_outpost", sourcePath: "/workspace/xfer/in.bin", destinationPath: "/workspace/xfer/bob-steal.bin" }) })));
		expect((await lastOutputJson(bob)).ok).toBe(false);
		expect(await pimRow("/workspace/xfer/bob-steal.bin")).toBeUndefined();

		// Revoked: the pairing is gone, so the scope cannot even resolve, and the device sees no transfer ops.
		const epsList = (await ada.web.call("GET", "/api/outposts")).json.outposts as { id: string; name: string }[];
		const epsId = epsList.find((o) => o.name === "Epsilon")!.id;
		expect((await ada.web.call("DELETE", `/api/outposts/${epsId}`)).status).toBe(200);
		const epsCalls = eps2.calls.length;
		await say(ada, "revoked epsilon", toolUse(fauxToolCall("codemode", { code: transferScript("Epsilon", { direction: "from_outpost", sourcePath: "/workspace/xfer/eps.bin", destinationPath: "/workspace/xfer/eps2.bin" }) })));
		expect((await lastOutputJson(ada)).ok).toBe(false);
		expect(eps2.calls.slice(epsCalls).filter((c) => c.op === "read" || c.op === "write")).toHaveLength(0);
		expect(await pimRow("/workspace/xfer/eps2.bin")).toBeUndefined();

		// Offline: fails without falling back to Pim files or another device, in both directions.
		beta.ws.close();
		await waitFor("beta offline", async () => {
			const list = (await ada.web.call("GET", "/api/outposts")).json.outposts as { name: string; online: boolean }[];
			return list.find((o) => o.name === "Beta")?.online === false ? true : undefined;
		});
		await say(ada, "offline from", toolUse(fauxToolCall("codemode", { code: transferScript("Beta", { direction: "from_outpost", sourcePath: "/workspace/xfer/in.bin", destinationPath: "/workspace/xfer/offline.bin" }) })));
		expect((await lastOutputJson(ada)).ok).toBe(false);
		expect(await pimRow("/workspace/xfer/offline.bin")).toBeUndefined();
		await say(ada, "offline to", toolUse(fauxToolCall("codemode", { code: transferScript("Beta", { direction: "to_outpost", sourcePath: "/workspace/pic.png", destinationPath: "/workspace/xfer/offline.png" }) })));
		expect((await lastOutputJson(ada)).ok).toBe(false);
		// Beta's pairing token belongs to an earlier test's scope, so pair Delta for the remaining device-side cases.
		const deltaPair = await ada.web.call("POST", "/api/outposts", { name: "Delta" });
		const delta = await new FakeOutpost(d.gatePort, deltaPair.json.token, "delta-box").connect();
		outposts.push(delta);
		await waitFor("delta online", async () => {
			const list = (await ada.web.call("GET", "/api/outposts")).json.outposts as { name: string; online: boolean }[];
			return list.find((o) => o.name === "Delta")?.online === true ? true : undefined;
		});
		expect(delta.files.has("/workspace/xfer/offline.png")).toBe(false);

		// Missing source, folders and paths outside /workspace refuse before any device I/O for the transfer itself.
		await say(ada, "missing source", toolUse(fauxToolCall("codemode", { code: transferScript("Delta", { direction: "from_outpost", sourcePath: "/workspace/xfer/nope.bin", destinationPath: "/workspace/xfer/nope.bin" }) })));
		expect(await lastOutputText(ada)).toMatch(/does not exist/i);
		await say(ada, "folder source", toolUse(fauxToolCall("codemode", { code: transferScript("Delta", { direction: "from_outpost", sourcePath: "/workspace", destinationPath: "/workspace/xfer/root.bin" }) })));
		expect(await lastOutputText(ada)).toMatch(/folder|Validation failed/i);
		delta.seed("/workspace/xfer/dirsrc/inner.bin", Buffer.from("inner"));
		await say(ada, "folder source 2", toolUse(fauxToolCall("codemode", { code: transferScript("Delta", { direction: "from_outpost", sourcePath: "/workspace/xfer/dirsrc", destinationPath: "/workspace/xfer/dir.bin" }) })));
		expect(await lastOutputText(ada)).toMatch(/folder/i);
		const callsBeforeTraversal = delta.calls.length;
		await say(ada, "traversal", toolUse(fauxToolCall("codemode", { code: transferScript("Delta", { direction: "from_outpost", sourcePath: "/workspace/../etc/passwd", destinationPath: "/workspace/xfer/passwd" }) })));
		expect(await lastOutputText(ada)).toMatch(/not under \/workspace/i);
		await say(ada, "relative path", toolUse(fauxToolCall("codemode", { code: transferScript("Delta", { direction: "to_outpost", sourcePath: "pic.png", destinationPath: "/workspace/xfer/rel.png" }) })));
		expect(delta.calls.length).toBe(callsBeforeTraversal);

		// A source that changes size mid-read, and one that changes bytes at the same size, both refuse and leave no destination.
		const mutate = (path: string, swapped: Buffer) => {
			let reads = 0;
			delta.handlers.set("read", (args: any) => {
				if (args.path === path && ++reads === 2) delta.seed(path, swapped);
				const buf = delta.files.get(args.path);
				if (!buf) throw Object.assign(new Error(`ENOENT: ${args.path}`), { remote: { code: "ENOENT" } });
				const slice = buf.subarray(args.offset ?? 0, (args.offset ?? 0) + (args.length ?? buf.length));
				return { data: slice.toString("base64"), size: buf.length };
			});
		};
		const twoChunks = Buffer.alloc(1_500_000, 0x62);
		delta.seed("/workspace/xfer/mutate.bin", twoChunks);
		mutate("/workspace/xfer/mutate.bin", Buffer.from("tiny"));
		await say(ada, "mutating source", toolUse(fauxToolCall("codemode", { code: transferScript("Delta", { direction: "from_outpost", sourcePath: "/workspace/xfer/mutate.bin", destinationPath: "/workspace/xfer/mutate.bin" }) })));
		expect(await lastOutputText(ada)).toMatch(/changed/i);
		expect(await pimRow("/workspace/xfer/mutate.bin")).toBeUndefined();
		delta.handlers.delete("read");
		delta.seed("/workspace/xfer/mutate.bin", twoChunks);
		mutate("/workspace/xfer/mutate.bin", Buffer.alloc(1_500_000, 0x63));
		await say(ada, "same-size mutating source", toolUse(fauxToolCall("codemode", { code: transferScript("Delta", { direction: "from_outpost", sourcePath: "/workspace/xfer/mutate.bin", destinationPath: "/workspace/xfer/mutate.bin" }) })));
		expect(await lastOutputText(ada)).toMatch(/changed/i);
		expect(await pimRow("/workspace/xfer/mutate.bin")).toBeUndefined();
		delta.handlers.delete("read");

		// The bound: exactly 25,000,000 bytes crosses; one more byte refuses at the source stat.
		const atBound = Buffer.alloc(25_000_000);
		for (let i = 0; i < atBound.length; i++) atBound[i] = i % 251;
		delta.seed("/workspace/xfer/atbound.bin", atBound);
		await say(ada, "at the bound", toolUse(fauxToolCall("codemode", { code: transferScript("Delta", { direction: "from_outpost", sourcePath: "/workspace/xfer/atbound.bin", destinationPath: "/workspace/xfer/atbound.bin" }) })));
		const boundRes = await lastOutputJson(ada);
		expect(boundRes.r).toMatchObject({ bytes: 25_000_000, sha256: shaOf(atBound) });
		delta.seed("/workspace/xfer/overbound.bin", Buffer.alloc(25_000_001, 0x64));
		await say(ada, "over the bound", toolUse(fauxToolCall("codemode", { code: transferScript("Delta", { direction: "from_outpost", sourcePath: "/workspace/xfer/overbound.bin", destinationPath: "/workspace/xfer/overbound.bin" }) })));
		expect(await lastOutputText(ada)).toMatch(/25,?000,?000|transfer limit/i);
		expect(await pimRow("/workspace/xfer/overbound.bin")).toBeUndefined();
	}, 300_000);

	// Durable sleep at the approval frontier, through the real runner: the nested executeTool
	// stays pending on its approval while the outer codemode task parks (its task record waits on
	// the nested task), the VM is gone, and the approval wakes the same outer execution — same
	// nested identity, one approval, one action. Cancelling the parent while parked disables the
	// pending nested action even if the approval is granted late. A script-set wall deadline
	// still bounds the whole run across the park.
	it("parks through the real runner at the approval frontier, wakes once, and never acts after cancel or deadline", async () => {
		expect((await ada.web.call("PUT", "/api/permissions", { app: "", tool: "outpost_shell", permission: "ask" })).status).toBe(200);
		const pair = await ada.web.call("POST", "/api/outposts", { name: "Parkbox" });
		expect(pair.status).toBe(201);
		const parkbox = await new FakeOutpost(d.gatePort, pair.json.token, "park-box").connect();
		outposts.push(parkbox);
		const execs = (command: string) => parkbox.calls.filter((c) => c.op === "exec" && String(c.args.command ?? "").includes(command)).length;
		const approvalsFor = async (taskId: unknown) =>
			(await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.approvals WHERE tool = 'computer:shell' AND (args->>'taskId')::bigint = $1", [Number(taskId)])).rows[0].n as number;
		/** The outer task parked on `nestedId`: waiting with the nested task in its `on`. */
		const parkedOuter = async (nestedId: number) => {
			const c = (await d.stack.admin.query("SELECT conversation_id FROM pim_app.conversations WHERE public_chat_id = $1", [ada.chat])).rows[0];
			const rows = (await d.stack.admin.query("SELECT id, status, record FROM pim_runtime.tasks WHERE owner_id = $1 AND conversation_id = $2", [ada.ownerId, c.conversation_id])).rows;
			return rows.some((r) => {
				const record = typeof r.record === "string" ? JSON.parse(r.record) : r.record;
				return r.status === "waiting" && Array.isArray(record?.state?.on) && record.state.on.map(Number).includes(nestedId);
			});
		};

		// 1. Park, prove the outer task record waits on the nested approval task, then approve.
		const endPark = await ask(
			ada,
			"run park proof",
			toolUse(fauxToolCall("codemode", { code: `return await withOutpostContext("Parkbox", async (o) => o.shell({ command: "echo park-proof" }));` })),
		);
		const ap = await waitApproval("computer:shell");
		const nestedId = Number(ap.args.taskId);
		await waitFor("outer task parked on the nested approval task", async () => ((await parkedOuter(nestedId)) ? true : undefined), 30_000);
		await new Promise((r) => setTimeout(r, 1_000));
		expect(await approvalsFor(nestedId)).toBe(1);
		expect(execs("park-proof")).toBe(0);
		expect((await ada.web.call("POST", `/api/approvals/${ap.id}/approve`, {})).status).toBe(200);
		await endPark();
		expect(await lastOutputText(ada)).toContain("[park-box] echo park-proof");
		expect(execs("park-proof")).toBe(1);
		expect(await approvalsFor(nestedId)).toBe(1);

		// 2. Cancel the parent while parked, then approve late: the nested action must never run.
		const endCancel = await ask(
			ada,
			"run must-not-run",
			toolUse(fauxToolCall("codemode", { code: `return await withOutpostContext("Parkbox", async (o) => o.shell({ command: "echo must-not-run" }));` })),
		);
		const ap2 = await waitApproval("computer:shell");
		const nested2 = Number(ap2.args.taskId);
		await waitFor("outer parked before cancel", async () => ((await parkedOuter(nested2)) ? true : undefined), 30_000);
		expect((await ada.web.call("POST", `/api/sessions/${ada.chat}/abort`, { commandId: "abort-park-proof" })).status).toBe(202);
		await new Promise((r) => setTimeout(r, 1_500));
		// The abort may already have resolved the pending approval (409 on a late approve);
		// either way it must not be grantable into an action.
		expect([200, 409]).toContain((await ada.web.call("POST", `/api/approvals/${ap2.id}/approve`, {})).status);
		await new Promise((r) => setTimeout(r, 2_500));
		expect(execs("must-not-run")).toBe(0);
		expect(await approvalsFor(nested2)).toBe(1);
		void endCancel;

		// 3. A script-set wall deadline still bounds the run across the park.
		const endDeadline = await ask(
			ada,
			"run past deadline",
			toolUse(
				fauxToolCall("codemode", {
					code: `// @options: {"timeout_ms": 1500}
try { return { ok: true, out: await withOutpostContext("Parkbox", async (o) => o.shell({ command: "echo past-deadline" })) }; } catch (e) { return { ok: false, err: String(e.message) }; }`,
				}),
			),
		);
		const ap3 = await waitApproval("computer:shell");
		await new Promise((r) => setTimeout(r, 2_200));
		expect((await ada.web.call("POST", `/api/approvals/${ap3.id}/approve`, {})).status).toBe(200);
		await endDeadline();
		expect(await lastOutputText(ada)).toMatch(/deadline|timed out/i);
		expect(execs("past-deadline")).toBe(0);

		expect((await ada.web.call("PUT", "/api/permissions", { app: "", tool: "outpost_shell", permission: "on" })).status).toBe(200);
	}, 300_000);
});
