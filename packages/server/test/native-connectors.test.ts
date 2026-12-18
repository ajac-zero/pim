// The directory's connectors on the real stack, against local stand-ins of the services (no real provider, credential or network): a native connector's OAuth sign-in
// (Spotify) and its tools called by an agent through the Runner, token renewal; Google Workspace's MCP servers, signed in to with the admin's one OAuth client; the Google
// connectors Pim no longer implements; and a remote MCP server's own OAuth sign-in (discovery, dynamic registration, PKCE, refresh) that makes an agent's connector tool
// work with no pasted token.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { fauxProvider, toolResultsFrom } from "./support/faux.ts";
import { signWebhook } from "@pim/shared/webhook";
import { App } from "@pim/app/app";
import { connect as connectApp } from "@pim/app/db";
import { openString } from "@pim/app/crypto";
import { MemoryObjectStore } from "@pim/app/objects";
import type { Process } from "../src/main.ts";
import { ConnectorService } from "../src/connector-service.ts";
import { keyringFromProcessEnv } from "../src/roles.ts";
import { reconcileWatches, renewDue } from "../src/watches.ts";
import { tickTriggers } from "../src/sweeps.ts";
import { readTranscript, waitFor } from "../../runtime/test/support/rig.ts";
import { Client } from "./support/client.ts";
import { type Deployment, base, start, startS3 } from "./support/processes.ts";
import { createStack, describeWith, freePort, hasNats, startNats, replied, repliesIn } from "./support/stack.ts";

const real = describeWith(hasNats());

/**
 * One server standing in for Google's revocation, Spotify and a remote MCP server with its own authorization server. Every path says whose it is; every call is recorded so the test can see what
 * Pim sent (the client, the PKCE verifier, the bearer).
 */
function providers() {
	const log: { path: string; auth: string | undefined; body: string }[] = [];
	const codes = new Map<string, { challenge: string; client: string; redirect: string; who: string }>();
	const clients = new Map<string, { redirects: string[] }>();
	const live = new Map<string, string>(); // refresh token -> who
	let tokens = 0;
	let origin = "";
	const issued = new Set<string>();
	const subscribed: { name: string; arguments: unknown; delivery: { url: string; secret: string }; cursor: unknown }[] = [];
	const unsubscribed: { name: string; delivery: { url: string } }[] = [];
	/** How the server answers `events/subscribe`: as it should, with an error of its own (a refusal), or not at all (it is down). */
	const answer = { subscribe: "ok" as "ok" | "refuse" | "down" };
	const mcpTools = [{ name: "lookup", description: "Look a thing up", inputSchema: { type: "object", properties: { q: { type: "string" } } }, annotations: { readOnlyHint: true } }];
	const server: Server = createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", () => {
			const url = new URL(req.url ?? "/", origin);
			log.push({ path: `${req.method} ${url.pathname}`, auth: req.headers.authorization, body: raw });
			const send = (status: number, body: unknown, headers: Record<string, string> = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(typeof body === "string" ? body : JSON.stringify(body));
			const who = url.pathname.split("/")[1] ?? "";
			// The sign-in page: it would ask the person, and sends the browser back with a code.
			if (url.pathname === "/spotify/auth" || url.pathname === "/mcpas/authorize") {
				const redirect = url.searchParams.get("redirect_uri") ?? "";
				const client = url.searchParams.get("client_id") ?? "";
				if (who === "mcpas" && !clients.get(client)?.redirects.includes(redirect)) return send(400, { error: "unregistered redirect" });
				if (url.searchParams.get("code_challenge_method") !== "S256") return send(400, { error: "pkce required" });
				const code = `code-${randomBytes(6).toString("hex")}`;
				codes.set(code, { challenge: url.searchParams.get("code_challenge") ?? "", client, redirect, who });
				const back = new URL(redirect);
				back.searchParams.set("code", code);
				back.searchParams.set("state", url.searchParams.get("state") ?? "");
				return void res.writeHead(302, { location: back.toString() }).end();
			}
			if (url.pathname === "/spotify/token" || url.pathname === "/mcpas/token") {
				const form = new URLSearchParams(raw);
				const scope = who === "spotify" ? "user-read-currently-playing user-read-playback-state user-modify-playback-state" : "";
				const issue = (refresh: string) => {
					const access = `${who}-at-${++tokens}`;
					issued.add(access);
					return send(200, { access_token: access, refresh_token: refresh, expires_in: 1, token_type: "Bearer", ...(scope ? { scope } : {}) });
				};
				if (form.get("grant_type") === "authorization_code") {
					const c = codes.get(form.get("code") ?? "");
					codes.delete(form.get("code") ?? "");
					if (!c || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== c.challenge || form.get("redirect_uri") !== c.redirect || form.get("client_id") !== c.client) return send(400, { error: "invalid_grant", error_description: "bad code or verifier" });
					const refresh = `rt-${who}-${randomBytes(4).toString("hex")}`;
					live.set(refresh, who);
					return issue(refresh);
				}
				if (form.get("grant_type") === "refresh_token" && live.has(form.get("refresh_token") ?? "")) return issue(form.get("refresh_token")!);
				return send(400, { error: "invalid_grant" });
			}
			if (url.pathname === "/google/revoke") {
				live.delete(new URLSearchParams(raw).get("token") ?? "");
				return send(200, {});
			}
			// Spotify's API: only a token this stand-in issued is good.
			if (url.pathname.startsWith("/spotify-api/")) {
				if (!req.headers.authorization || !issued.has(req.headers.authorization.slice(7))) return send(401, { error: { message: "bad token" } });
				if (url.pathname === "/spotify-api/me/player/currently-playing") return send(200, { is_playing: true, progress_ms: 61_000, item: { name: "Song", uri: "spotify:track:1", duration_ms: 180_000, artists: [{ name: "Band" }], album: { name: "Album" } } });
				return send(404, { error: { message: "no such thing", status: "NOT_FOUND" } });
			}
			// A remote MCP server that wants a sign-in (the MCP authorization spec): resource metadata, authorization server metadata, registration, then tools.
			if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") return send(200, { resource: `${origin}/mcp`, authorization_servers: [`${origin}/mcpas`] });
			if (url.pathname === "/.well-known/oauth-authorization-server/mcpas") return send(200, { issuer: `${origin}/mcpas`, authorization_endpoint: `${origin}/mcpas/authorize`, token_endpoint: `${origin}/mcpas/token`, registration_endpoint: `${origin}/mcpas/register`, code_challenge_methods_supported: ["S256"] });
			if (url.pathname === "/mcpas/register") {
				const meta = JSON.parse(raw) as { redirect_uris: string[] };
				const id = `client-${randomBytes(4).toString("hex")}`;
				clients.set(id, { redirects: meta.redirect_uris });
				return send(201, { client_id: id, ...meta });
			}
			if (url.pathname === "/mcp") {
				if (req.method === "DELETE") return void res.writeHead(204).end();
				const bearer = req.headers.authorization?.slice(7) ?? "";
				if (!issued.has(bearer)) return void res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` }).end();
				const m = JSON.parse(raw);
				if (m.id === undefined) return void res.writeHead(202).end();
				const reply = (result: unknown) => send(200, { jsonrpc: "2.0", id: m.id, result }, { "mcp-session-id": "s1" });
				if (m.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
				if (m.method === "tools/list") return reply({ tools: mcpTools });
				if (m.method === "events/list") return reply({ events: [{ name: "ticket.created", description: "A ticket was opened", delivery: ["webhook"], inputSchema: { type: "object", properties: { project: { type: "string" } } } }, { name: "polled.only", description: "No webhook", delivery: ["poll"] }] });
				if (m.method === "events/subscribe") {
					if (answer.subscribe === "down") return send(503, {});
					if (answer.subscribe === "refuse") return send(200, { jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "No such project" } });
					subscribed.push(m.params);
					return reply({ id: "sub-1", refreshBefore: new Date(Date.now() + 60_000).toISOString() });
				}
				if (m.method === "events/unsubscribe") {
					unsubscribed.push(m.params);
					return reply({});
				}
				if (m.method === "tools/call") return reply({ content: [{ type: "text", text: `found ${m.params.arguments.q}` }] });
			}
			send(404, {});
		});
	});
	return { server, log, clients, live, subscribed, unsubscribed, answer, setOrigin: (o: string) => (origin = o), calls: (path: string) => log.filter((l) => l.path === path) };
}

real("native and OAuth connectors", () => {
	let d: Deployment;
	let gate: Process;
	let runner: Process;
	let web: Client;
	let app: App;
	let ownerId: string;
	let chatId: string;
	let defaultAgent: string;
	let n = 0;
	let origin = "";
	let standOrigin = "";
	const stand = providers();
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	const toolUse = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
	const transcript = async () => {
		const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_app.conversations WHERE public_chat_id = $1", [chatId])).rows[0];
		return JSON.stringify(await readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id)));
	};
	const results = async (tool: string) => toolResultsFrom(await transcript(), tool);
	const send = async (words: string, ...script: unknown[]) => {
		faux.setResponses([...script, fauxAssistantMessage(`done ${++n}`)] as never);
		expect((await web.call("POST", `/api/sessions/${chatId}/messages`, { commandId: `m-${n}`, text: words })).status).toBe(202);
		await waitFor(`the turn "${words}" to end`, async () => (replied(await transcript(), `done ${n}`) ? true : undefined), 60_000);
	};
	/** The person's browser: goes to the sign-in address, which sends it back to Pim with a code; Pim's own callback page is what it ends on. */
	let lastReturn = "";
	const signIn = async (authUrl: string) => {
		const sent = await fetch(authUrl, { redirect: "manual" });
		expect(sent.status).toBe(302);
		const back = new URL(sent.headers.get("location")!);
		lastReturn = back.pathname + back.search;
		return web.call("GET", lastReturn);
	};
	/** What the default agent may do with a connector's tools, as its page lists them (every tool is off until the person sets it), and sets them to `permission`. */
	const toolsOf = async (connector: string) => ((await web.call("GET", `/api/permissions?agent=${defaultAgent}`)).json.tools as { app: string; tool: string; permission: string; readOnly: boolean }[]).filter((t) => t.app === connector);
	const allow = async (connector: string, tools: string[], permission = "on") => {
		for (const tool of tools) expect((await web.call("PUT", "/api/permissions", { agent: defaultAgent, app: connector, tool, permission })).status).toBe(200);
	};
	const directory = async () => ((await web.call("GET", "/api/app-directory")).json.apps as { ref: string; name: string; url: string | null }[]);
	const connection = async (ref: string) => ((await web.call("GET", "/api/mcp")).json.servers as { id: string; app: string | null; state: string; error: string | null; authUrl: string | null; tools: { name: string }[] }[]).find((s) => s.app === ref);

	beforeAll(async () => {
		await new Promise<void>((r) => stand.server.listen(0, "127.0.0.1", r));
		const at = `http://127.0.0.1:${(stand.server.address() as { port: number }).port}`;
		standOrigin = at;
		stand.setOrigin(at);
		// The deployment's OAuth clients, and the services' addresses pointed at the stand-in. The Gate and the Runner run in this process, so they read these.
		Object.assign(process.env, {
			PIM_CONNECTOR_ALLOW_PRIVATE: "1",
			SPOTIFY_CLIENT_ID: "spotify-client", SPOTIFY_CLIENT_SECRET: "spotify-secret",
			PIM_GOOGLE_REVOKE_URL: `${at}/google/revoke`,
			PIM_SPOTIFY_AUTH_URL: `${at}/spotify/auth`, PIM_SPOTIFY_TOKEN_URL: `${at}/spotify/token`, PIM_SPOTIFY_API_URL: `${at}/spotify-api`,
		});
		const stack = await createStack();
		d = { stack, nats: await startNats(), s3: await startS3(), gatePort: await freePort(), ingressSecret: "ingress" };
		const keys = { PIM_KEK_T1: randomBytes(32).toString("base64"), PIM_KEK_CURRENT: "t1", PIM_CONNECTOR_ALLOW_PRIVATE: "1" };
		process.env.PIM_KEK_T1_TEST = keys.PIM_KEK_T1;
		app = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore());
		gate = await start(d, "gate", {}, keys);
		web = new Client(base(gate), d.ingressSecret);
		const claim = await app.identity.issueClaim("bootstrap", null, 3_600_000);
		const registered = await web.call("POST", "/auth/register", { username: "anibal", bootstrap: claim, session: true });
		expect(registered.status).toBe(201);
		ownerId = registered.json.account.ownerId;
		origin = `http://127.0.0.1:${d.gatePort}`;
		process.env.PIM_PUBLIC_URL = origin;
		// The starter agent is the person's first, so the default agent that answers this chat; it works with the connectors these tests connect (google/gmail is one Pim retired: an agent that lists it can still be saved).
		defaultAgent = ((await web.call("GET", "/api/agents")).json.agents as { id: string; default: boolean }[]).find((a) => a.default)!.id;
		chatId = (await web.call("POST", "/api/sessions", { title: "Work" })).json.id;
		expect((await web.call("PUT", `/api/agents/${defaultAgent}`, { apps: ["google/gmail", "spotify/spotify"] })).status).toBe(200);
		runner = await start(d, "runner", { pollMs: 40, providers: () => [faux.provider] }, { PIM_DEFAULT_MODEL: "faux/m", PIM_APP_DATABASE_URL: stack.url("gate"), ...keys });
	}, 180_000);
	afterAll(async () => {
		await Promise.allSettled([runner?.close(), gate?.close()]);
		await new Promise((r) => stand.server.close(r));
		await app?.db.end();
		d?.nats.stop();
		await d?.s3.stop();
		await d?.stack.drop();
	}, 60_000);

	it("offers the popular servers always, a native connector once the deployment's OAuth client is set, and Google Workspace's once the admin's client is", async () => {
		const refs = async () => (await directory()).map((a) => a.ref);
		expect(await refs()).toEqual(expect.arrayContaining(["pim.apps/linear", "pim.apps/monid", "spotify/spotify"]));
		expect((await directory()).find((a) => a.ref === "pim.apps/monid")).toMatchObject({ name: "Monid", url: "https://mcp.monid.ai/v1" });
		// GitHub's server and Google's take no registration, so they are offered only with the admin's OAuth app. Gmail and Drive are no longer Pim's own.
		const google = ["gmail", "google-calendar", "google-chat", "google-contacts", "google-docs", "google-drive", "google-sheets", "google-slides", "google-tasks"].map((id) => `pim.apps/${id}`);
		for (const ref of ["pim.apps/github", "google/gmail", "google/drive", ...google]) expect(await refs()).not.toContain(ref);
		const asked = await web.call("POST", "/api/mcp", { app: "pim.apps/github" });
		expect(asked.status).toBe(400);
		expect(JSON.stringify((await web.call("POST", "/api/mcp", { app: "pim.apps/gmail" })).json)).toContain("its admin must set GOOGLE_WORKSPACE_CLIENT_ID, GOOGLE_WORKSPACE_CLIENT_SECRET");
		Object.assign(process.env, { GOOGLE_WORKSPACE_CLIENT_ID: "workspace-client", GOOGLE_WORKSPACE_CLIENT_SECRET: "workspace-secret" });
		try {
			const offered = Object.fromEntries((await directory()).filter((a) => google.includes(a.ref)).map((a) => [a.ref, a.url]));
			// Every one at /mcp/v1, Google's primary endpoint, which asks through form elicitation.
			expect(offered).toEqual({
				...Object.fromEntries(["gmail", "calendar", "chat", "docs", "drive", "sheets", "slides", "tasks"].map((p) => [`pim.apps/${p === "gmail" ? p : `google-${p}`}`, `https://${p}mcp.googleapis.com/mcp/v1`])),
				"pim.apps/google-contacts": "https://people.googleapis.com/mcp/v1",
			});
			expect(await refs()).not.toContain("pim.apps/github");
		} finally {
			delete process.env.GOOGLE_WORKSPACE_CLIENT_ID;
			delete process.env.GOOGLE_WORKSPACE_CLIENT_SECRET;
		}
	});

	it("connects Spotify, whose playback tools run like the rest, and reads what is playing", async () => {
		const started = (await web.call("POST", "/api/mcp", { app: "spotify/spotify" })).json;
		expect((await signIn(started.authUrl)).json).toContain("Spotify is connected");
		const c = (await connection("spotify/spotify"))!;
		expect(c.tools.map((t) => t.name)).toEqual(["now_playing", "search", "play", "pause"]);
		expect(Object.fromEntries((await toolsOf(c.id)).map((t) => [t.tool, t.permission]))).toEqual({ now_playing: "off", search: "off", play: "off", pause: "off" });
		await allow(c.id, ["now_playing", "play"]);
		expect(Object.fromEntries((await toolsOf(c.id)).map((t) => [t.tool, t.permission]))).toEqual({ now_playing: "on", search: "off", play: "on", pause: "off" });
		await send("what is playing?", toolUse(fauxToolCall("connector_call", { connector: c.id, tool: "now_playing" })));
		expect((await results("connector_call")).at(-1)).toContain("Playing: Song by Band · Album (61s of 180s)");
	}, 120_000);

	it("signs in to Google Workspace's MCP servers with the admin's one OAuth client, though they answer before any sign-in", async () => {
		const clientEnv = { GOOGLE_WORKSPACE_CLIENT_ID: "workspace-client", GOOGLE_WORKSPACE_CLIENT_SECRET: "workspace-secret" };
		const googleLog: { url: string; auth: string | null; form: URLSearchParams | null }[] = [];
		const challenges = new Map<string, string>();
		/** Google as it answers: any caller initializes and lists tools; only a signed-in one calls them; its authorization server has no registration; its metadata offers every scope, the broad ones too. */
		const google = (async (input: string | URL, init: RequestInit = {}) => {
			const url = new URL(typeof input === "string" ? input : input.href);
			const auth = new Headers(init.headers).get("authorization");
			const form = typeof init.body === "object" && init.body instanceof URLSearchParams ? init.body : null;
			googleLog.push({ url: `${init.method ?? "GET"} ${url.origin}${url.pathname}`, auth, form });
			const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
			if (url.pathname.startsWith("/.well-known/oauth-protected-resource/")) return json(200, { resource: `${url.origin}${url.pathname.slice("/.well-known/oauth-protected-resource".length)}`, authorization_servers: ["https://accounts.google.com/"], scopes_supported: ["https://mail.google.com/", "https://www.googleapis.com/auth/drive", "https://www.googleapis.com/auth/calendar"] });
			if (url.href === "https://accounts.google.com/.well-known/oauth-authorization-server") return json(200, { issuer: "https://accounts.google.com", authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth", token_endpoint: "https://oauth2.googleapis.com/token", code_challenge_methods_supported: ["plain", "S256"] });
			if (url.href === "https://oauth2.googleapis.com/token") {
				const challenge = challenges.get(form?.get("code") ?? "");
				if (!challenge || createHash("sha256").update(form?.get("code_verifier") ?? "").digest("base64url") !== challenge) return json(400, { error: "invalid_grant" });
				return json(200, { access_token: "google-access", refresh_token: "google-refresh", expires_in: 3599, token_type: "Bearer", scope: "granted by the person" });
			}
			if (init.method === "POST" && url.pathname.startsWith("/mcp/")) {
				const message = JSON.parse(String(init.body)) as { id?: number; method: string };
				if (message.id === undefined) return new Response(null, { status: 202 });
				if (message.method === "tools/call" && auth !== "Bearer google-access") return json(401, { error: "unauthenticated" });
				return json(200, { jsonrpc: "2.0", id: message.id, result: message.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "StatelessServer", version: "ESF" } } : { tools: [{ name: "search_threads", description: "Search threads", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] } });
			}
			return json(404, {});
		}) as unknown as typeof fetch;
		const ada = { kind: "user", ownerId, role: "admin", sessionId: "s" } as never;
		const service = new ConnectorService(app, clientEnv, { fetch: google, allowPrivate: false, check: async (u) => new URL(u) });
		const directory = service.directory([]);

		// What each asks for is what Google lists for that server, not the broad scopes its metadata offers.
		const auth = "https://www.googleapis.com/auth/";
		const expected: Record<string, string[]> = {
			"pim.apps/gmail": ["gmail.readonly", "gmail.compose", "gmail.modify"],
			"pim.apps/google-calendar": ["calendar.calendarlist.readonly", "calendar.events.freebusy", "calendar.events.readonly", "calendar.events"],
			"pim.apps/google-chat": ["chat.spaces.readonly", "chat.memberships.readonly", "chat.messages.readonly", "chat.messages.create", "chat.users.readstate", "chat.users.spacesettings"],
			"pim.apps/google-contacts": ["directory.readonly", "userinfo.profile", "contacts.readonly"],
			"pim.apps/google-docs": ["drive.readonly", "drive.file", "documents.readonly", "documents"],
			"pim.apps/google-drive": ["drive.readonly", "drive.file"],
			"pim.apps/google-sheets": ["drive.readonly", "drive.file", "spreadsheets.readonly", "spreadsheets"],
			"pim.apps/google-slides": ["drive.readonly", "drive.file", "presentations.readonly", "presentations"],
			"pim.apps/google-tasks": ["tasks.readonly", "tasks"],
		};
		const started: { ref: string; id: string; authUrl: URL }[] = [];
		for (const [ref, scopes] of Object.entries(expected)) {
			const entry = directory.find((a) => a.ref === ref)!;
			const result = await service.connect(ada, origin, { ref, name: entry.name, url: entry.url }, directory);
			// The server initialized without a sign-in, yet the connection waits for one instead of being "ready" with tools that fail.
			expect(result, ref).toMatchObject({ state: "authenticating" });
			const url = new URL(result.authUrl!);
			expect(`${url.origin}${url.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
			expect(Object.fromEntries(url.searchParams), ref).toMatchObject({
				client_id: "workspace-client",
				response_type: "code",
				// One address for everyone: a client the admin registered has just one redirect URI.
				redirect_uri: `${origin}/mcp/callback/apps`,
				code_challenge_method: "S256",
				// Without these Google gives a web client no refresh token, and the person signs in again every hour.
				access_type: "offline",
				prompt: "consent",
				resource: entry.url,
				scope: scopes.map((s) => auth + s).join(" "),
			});
			started.push({ ref, id: result.id, authUrl: url });
		}

		// The person signs in to Gmail: the code is exchanged with the admin's client and its secret, and what is kept renews at Google's token endpoint.
		const gmail = started.find((s) => s.ref === "pim.apps/gmail")!;
		challenges.set("code-1", gmail.authUrl.searchParams.get("code_challenge")!);
		const finished = await service.finish(new URLSearchParams({ code: "code-1", state: gmail.authUrl.searchParams.get("state")! }), null);
		expect(finished).toEqual({ name: "Gmail", id: gmail.id });
		const exchange = googleLog.find((l) => l.url === "POST https://oauth2.googleapis.com/token")!.form!;
		expect(Object.fromEntries(exchange)).toMatchObject({ grant_type: "authorization_code", client_id: "workspace-client", client_secret: "workspace-secret", redirect_uri: `${origin}/mcp/callback/apps`, resource: "https://gmailmcp.googleapis.com/mcp/v1" });
		expect((await service.list(ada, directory)).find((c) => c.id === gmail.id)).toMatchObject({ app: "pim.apps/gmail", state: "ready", error: null, tools: [{ name: "search_threads" }] });
		const sealed = (await d.stack.admin.query("SELECT credential, status FROM pim_app.connectors WHERE id = $1", [gmail.id])).rows[0];
		expect(sealed.status).toBe("connected");
		expect(sealed.credential).not.toContain("google-refresh");
		expect(JSON.parse(await openString(app.crypto, sealed.credential, `connector:${ownerId}/${gmail.id}`))).toMatchObject({ access_token: "google-access", refresh_token: "google-refresh", token_endpoint: "https://oauth2.googleapis.com/token", client_id: "workspace-client", client_secret: "workspace-secret" });
		// The tools listed after sign-in carried the token.
		expect(googleLog.filter((l) => l.url === "POST https://gmailmcp.googleapis.com/mcp/v1").at(-1)!.auth).toBe("Bearer google-access");
		// Disconnecting one leaves Google's grant, which all nine share; erasing the account revokes it.
		const revocations = () => googleLog.filter((l) => l.url === "POST https://oauth2.googleapis.com/revoke").map((l) => l.form!.get("token"));
		for (const s of started) await service.disconnect(ada, s.id);
		expect(revocations()).toEqual([]);
		const again = await service.connect(ada, origin, { ref: gmail.ref, name: "Gmail", url: directory.find((a) => a.ref === gmail.ref)!.url }, directory);
		challenges.set("code-2", new URL(again.authUrl!).searchParams.get("code_challenge")!);
		await service.finish(new URLSearchParams({ code: "code-2", state: new URL(again.authUrl!).searchParams.get("state")! }), null);
		await service.revokeAll(ownerId);
		expect(revocations()).toEqual(["google-refresh"]);
		await service.disconnect(ada, again.id);
	}, 120_000);

	it("keeps a connection to a Google connector Pim no longer implements: it says what replaced it, no agent is offered it, and disconnecting still revokes its grant", async () => {
		const ada = { kind: "user", ownerId, role: "admin", sessionId: "s" } as never;
		const { connector } = await app.connectors.create(ada, { kind: "native", name: "Gmail" });
		await d.stack.admin.query("UPDATE pim_app.connectors SET app_ref = 'google/gmail' WHERE id = $1", [connector.id]);
		await app.connectors.setCredential(ownerId, connector.id, JSON.stringify({ access_token: "old-access", refresh_token: "old-refresh", expires_at: Date.now() + 3_600_000 }));
		const listed = (await web.call("GET", "/api/mcp")).json.servers.find((s: { id: string }) => s.id === connector.id);
		expect(listed).toMatchObject({ app: null, error: "Gmail now connects through Google's own server: disconnect this one, then connect that." });
		// The default agent lists google/gmail, which still names this connection: it is neither offered nor reported unreachable.
		await send("what can you reach?", toolUse(fauxToolCall("connector_tools", {})));
		expect((await results("connector_tools")).at(-1)!).not.toMatch(/Gmail|unreachable|could not be reached/);
		// (The credential was sealed with this test's own key, so Pim's disconnect that opens it is this service's, not the Gate's.)
		await new ConnectorService(app, { PIM_GOOGLE_REVOKE_URL: process.env.PIM_GOOGLE_REVOKE_URL }, { fetch, allowPrivate: true, check: async (u) => new URL(u) }).disconnect(ada, connector.id);
		expect(stand.calls("POST /google/revoke").map((c) => c.body)).toEqual(["token=old-refresh"]);
		expect((await web.call("GET", "/api/mcp")).json.servers.find((s: { id: string }) => s.id === connector.id)).toBeUndefined();
	}, 120_000);

	it("signs in to a remote MCP server by itself: discovery, registration, PKCE, and a tool call with the token", async () => {
		const started = (await web.call("POST", "/api/mcp", { url: `${standOrigin}/mcp`, name: "Lookup" })).json;
		expect(started, JSON.stringify(started)).toMatchObject({ state: "authenticating" });
		// A server connected by its address is not in the directory: the default agent lists it by its connection.
		const current = (await web.call("GET", `/api/agents/${defaultAgent}`)).json as { apps: string[] };
		expect((await web.call("PUT", `/api/agents/${defaultAgent}`, { apps: [...current.apps, started.id] })).status).toBe(200);
		const url = new URL(started.authUrl);
		expect(url.pathname).toBe("/mcpas/authorize");
		const registered = [...stand.clients.entries()].at(-1)!;
		expect(url.searchParams.get("client_id")).toBe(registered[0]);
		expect(registered[1].redirects).toEqual([`${origin}/mcp/callback/${ownerId}`]);
		expect(url.searchParams.get("resource")).toBe(`${standOrigin}/mcp`);
		const page = await signIn(started.authUrl);
		expect(page.json).toContain("Lookup is connected");
		const listed = (await web.call("GET", "/api/mcp")).json.servers.find((s: { id: string }) => s.id === started.id);
		expect(listed).toMatchObject({ state: "ready", authUrl: null, tools: [{ name: "lookup" }] });
		await allow(started.id, ["lookup"]);
		await send("look it up", toolUse(fauxToolCall("connector_call", { connector: started.id, tool: "lookup", arguments: { q: "widgets" } })));
		expect((await results("connector_call")).at(-1)).toBe("found widgets");
		// The token expired in a second: the Runner renewed it at the server's own token endpoint with the refresh token and the registered client.
		const renewed = stand.log.filter((l) => l.path === "POST /mcpas/token" && l.body.includes("grant_type=refresh_token"));
		expect(renewed.length).toBeGreaterThan(0);
		expect(renewed[0]!.body).toContain(`client_id=${registered[0]}`);
		expect((await web.call("GET", `/mcp/client/${ownerId}`)).json).toMatchObject({ client_name: "Pim", token_endpoint_auth_method: "none" });
	}, 180_000);

	it("watches a server's events: subscribes with its own secret, takes each signed delivery once, tells the chat, renews the grant and stops", async () => {
		const mcpId = (await web.call("GET", "/api/mcp")).json.servers.find((x: { url: string }) => x.url === `${standOrigin}/mcp`).id as string;
		faux.setResponses([toolUse(fauxToolCall("trigger", { action: "sources", kind: "connector_event" })), toolUse(fauxToolCall("trigger", { action: "create", source: { kind: "connector_event", connectorId: mcpId, event: "ticket.created", arguments: { project: "P" } }, instruction: "Summarise the ticket" })), toolUse(fauxToolCall("trigger", { action: "create", source: { kind: "connector_event", connectorId: mcpId, event: "nothing" }, instruction: "x" })), toolUse(fauxToolCall("trigger", { action: "list", sourceKind: "connector_event" })), fauxAssistantMessage(`done ${++n}`)] as never);
		expect((await web.call("POST", `/api/sessions/${chatId}/messages`, { commandId: `m-${n}`, text: "watch tickets" })).status).toBe(202);
		await waitFor("the watch turn", async () => (replied(await transcript(), `done ${n}`) ? true : undefined), 60_000);
		const [listed, watching, unknown, watches] = (await results("trigger")) as [string, string, string, string];
		expect(listed).toContain("ticket.created");
		expect(listed).not.toContain("polled.only");
		expect(watching).toContain('Watching Lookup for "ticket.created"');
		expect(unknown).toContain("has no event named nothing");
		expect(stand.subscribed).toHaveLength(1);
		const sub = stand.subscribed[0]!;
		expect(sub).toMatchObject({ name: "ticket.created", arguments: { project: "P" } });
		const key = (await d.stack.admin.query("SELECT event_key FROM pim_app.connectors WHERE id = $1", [mcpId])).rows[0].event_key;
		expect(sub.delivery.url).toBe(`${origin}/mcp/events/${ownerId}/${key}`);
		expect(sub.delivery.secret).toMatch(/^whsec_/);
		const stored = (await d.stack.admin.query("SELECT secret, status, provider_id FROM pim_app.watch_subscriptions")).rows[0];
		expect(stored).toMatchObject({ status: "active", provider_id: "sub-1" });
		expect(stored.secret).not.toContain(sub.delivery.secret);
		const listing = JSON.parse(watches).triggers;
		expect(listing).toEqual([expect.objectContaining({ instruction: "Summarise the ticket", lifecycle: "enabled", origin: { type: "chat", chatId }, watch: expect.objectContaining({ service: "Lookup", status: "active" }) })]);
		const watchId = listing[0].id as string;

		// A server delivers: Standard Webhooks, signed with the watch's secret, naming its subscription.
		const deliver = async (body: object, over: { id?: string; secret?: string; sub?: string } = {}) => {
			const raw = JSON.stringify(body);
			const id = over.id ?? (body as { eventId?: string }).eventId ?? "x";
			const ts = String(Math.floor(Date.now() / 1000));
			return fetch(`${base(gate)}/mcp/events/${ownerId}/${key}`, { method: "POST", headers: { "content-type": "application/json", "x-pim-ingress-secret": d.ingressSecret, "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": await signWebhook(over.secret ?? sub.delivery.secret, id, ts, raw), "x-mcp-subscription-id": over.sub ?? "sub-1" }, body: raw });
		};
		const event = { eventId: "evt-1", name: "ticket.created", timestamp: new Date().toISOString(), data: { title: "Printer on fire" }, cursor: "c1" };
		expect(await deliver({ type: "verification", challenge: "abc" }, { id: "v1" }).then((r) => r.json())).toEqual({ challenge: "abc" });
		expect((await deliver(event, { secret: "whsec_" + Buffer.from("wrong").toString("base64") })).status).toBe(401);
		expect((await deliver(event, { sub: "someone-else" })).status).toBe(401);
		faux.setResponses([fauxAssistantMessage(`done ${++n}`)] as never);
		expect((await deliver(event)).status).toBe(204);
		await waitFor("the event's turn", async () => (replied(await transcript(), `done ${n}`) ? true : undefined), 60_000);
		expect(await transcript()).toContain("[Connector event] ticket.created");
		expect(await transcript()).toContain("Printer on fire");
		// The same event retried is taken once.
		expect((await deliver(event)).status).toBe(204);
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.trigger_runs WHERE trigger_id = $1 AND phase = 'fired'", [watchId])).rows[0].n).toBe(1);
		expect((await d.stack.admin.query("SELECT cursor, last_event_at IS NOT NULL AS heard FROM pim_app.watch_subscriptions")).rows[0]).toEqual({ cursor: "c1", heard: true });

		// The grant runs out within a minute: the maintenance pass asks again with the same callback and secret, and the cursor.
		const crypto = keyringFromProcessEnv({ PIM_KEK_T1: process.env.PIM_KEK_T1_TEST!, PIM_KEK_CURRENT: "t1" })!;
		const renewed = await renewDue({ app, crypto, transport: { fetch, allowPrivate: true, check: async (u) => new URL(u) }, publicUrl: origin, now: Date.now }, d.stack.admin as never);
		expect(renewed).toBe(1);
		expect(stand.subscribed).toHaveLength(2);
		expect(stand.subscribed[1]).toMatchObject({ delivery: sub.delivery, cursor: "c1" });

		// The server ends the subscription: the watch says so.
		expect((await deliver({ type: "terminated", error: { code: -32012, message: "gone" } }, { id: "t1" })).status).toBe(204);
		expect((await d.stack.admin.query("SELECT status, last_error FROM pim_app.watch_subscriptions")).rows[0]).toMatchObject({ status: "ended", last_error: expect.stringContaining("-32012") });
		expect((await deliver({ ...event, eventId: "evt-2" })).status).toBe(401);

		faux.setResponses([toolUse(fauxToolCall("trigger", { action: "delete", id: watchId })), toolUse(fauxToolCall("trigger", { action: "delete", id: watchId })), fauxAssistantMessage(`done ${++n}`)] as never);
		expect((await web.call("POST", `/api/sessions/${chatId}/messages`, { commandId: `m-${n}`, text: "stop watching" })).status).toBe(202);
		await waitFor("the stop turn", async () => (replied(await transcript(), `done ${n}`) ? true : undefined), 60_000);
		expect(JSON.parse((await results("trigger"))[4]!)).toEqual({ deleted: true, id: watchId });
		expect((await results("trigger"))[5]).toContain('"code":"not_found"');
		expect(stand.unsubscribed).toEqual([{ name: "ticket.created", arguments: { project: "P" }, delivery: { url: sub.delivery.url } }]);
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.watch_subscriptions")).rows[0].n).toBe(0);
		expect((await d.stack.admin.query("SELECT lifecycle FROM pim_app.triggers WHERE id = $1", [watchId])).rows[0]?.lifecycle ?? "deleted").toBe("deleted");
	}, 240_000);
	it("subscribes a connector-event trigger however it was made, and unsubscribes it when it is paused or deleted, so nothing is renewed for a trigger that is gone", async () => {
		const mcpId = (await web.call("GET", "/api/mcp")).json.servers.find((x: { url: string }) => x.url === `${standOrigin}/mcp`).id as string;
		const agent = (await web.call("POST", "/api/agents", { name: "Watcher", description: "Watches", instructions: "Watch.", apps: [] })).json.id as string;
		const crypto = keyringFromProcessEnv({ PIM_KEK_T1: process.env.PIM_KEK_T1_TEST!, PIM_KEK_CURRENT: "t1" })!;
		const deps = { app, crypto, transport: { fetch, allowPrivate: true, check: async (u: string) => new URL(u) }, publicUrl: origin, now: Date.now };
		const rows = async () => (await d.stack.admin.query("SELECT trigger_id, status FROM pim_app.watch_subscriptions")).rows;
		const subscribedBefore = stand.subscribed.length;
		const unsubscribedBefore = stand.unsubscribed.length;
		// Made on the Triggers screen, not as a watch: nothing subscribes it until the maintenance pass matches subscriptions to triggers.
		const made = await web.call("POST", "/api/triggers", { agentId: agent, label: "Tickets", instruction: "Look at the ticket", destination: { type: "new_chat" }, source: { kind: "connector_event", connectorId: mcpId, event: "ticket.created", arguments: { project: "Q" } }, enabled: true });
		expect(made.status, JSON.stringify(made.json)).toBe(201);
		const id = made.json.id as string;
		expect(await rows()).toEqual([]);
		expect(await reconcileWatches(deps, d.stack.admin as never)).toBe(1);
		expect(stand.subscribed).toHaveLength(subscribedBefore + 1);
		expect(stand.subscribed.at(-1)).toMatchObject({ name: "ticket.created", arguments: { project: "Q" } });
		expect(await rows()).toEqual([{ trigger_id: id, status: "active" }]);
		expect(await reconcileWatches(deps, d.stack.admin as never)).toBe(0); // nothing to do
		// Paused: the server is told to stop, and the grant is no longer renewed.
		const revision = made.json.revision as number;
		expect((await web.call("POST", `/api/triggers/${id}/pause`, undefined, { "if-match": `"${revision}"` })).status).toBe(200);
		expect(await reconcileWatches(deps, d.stack.admin as never)).toBe(1);
		expect(stand.unsubscribed).toHaveLength(unsubscribedBefore + 1);
		expect(stand.unsubscribed.at(-1)).toMatchObject({ name: "ticket.created", arguments: { project: "Q" } });
		expect(await rows()).toEqual([]);
		// Resumed: subscribed again. Deleted: unsubscribed, and renewDue finds nothing to renew.
		const paused = (await web.call("GET", `/api/triggers/${id}`)).json;
		expect((await web.call("POST", `/api/triggers/${id}/resume`, undefined, { "if-match": `"${paused.revision}"` })).status).toBe(200);
		expect(await reconcileWatches(deps, d.stack.admin as never)).toBe(1);
		expect(await rows()).toEqual([{ trigger_id: id, status: "active" }]);
		await d.stack.admin.query("UPDATE pim_app.watch_subscriptions SET renew_before = now() WHERE trigger_id = $1", [id]);
		const live = (await web.call("GET", `/api/triggers/${id}`)).json;
		expect((await web.call("DELETE", `/api/triggers/${id}`, undefined, { "if-match": `"${live.revision}"` })).status).toBe(200);
		expect(await renewDue(deps, d.stack.admin as never)).toBe(0); // a deleted watch is not renewed
		expect(await reconcileWatches(deps, d.stack.admin as never)).toBe(1);
		expect(stand.unsubscribed).toHaveLength(unsubscribedBefore + 2);
		expect(await rows()).toEqual([]);
	}, 120_000);
	it("fires only the trigger of the watch that delivered an event, and shows a subscription's trouble on the trigger, backing off when the server is down", async () => {
		const mcpId = (await web.call("GET", "/api/mcp")).json.servers.find((x: { url: string }) => x.url === `${standOrigin}/mcp`).id as string;
		const agent = (await web.call("POST", "/api/agents", { name: "Repos", description: "Watches repos", instructions: "Watch.", apps: [] })).json.id as string;
		const crypto = keyringFromProcessEnv({ PIM_KEK_T1: process.env.PIM_KEK_T1_TEST!, PIM_KEK_CURRENT: "t1" })!;
		const clock = { at: Date.now() };
		const deps = { app, crypto, transport: { fetch, allowPrivate: true, check: async (u: string) => new URL(u) }, publicUrl: origin, now: () => clock.at };
		const key = (await d.stack.admin.query("SELECT event_key FROM pim_app.connectors WHERE id = $1", [mcpId])).rows[0].event_key;
		const make = async (project: string, extra: object = {}) => {
			const made = await web.call("POST", "/api/triggers", { agentId: agent, label: `Repo ${project}`, instruction: `Look at ${project}`, destination: { type: "new_chat" }, source: { kind: "connector_event", connectorId: mcpId, event: "ticket.created", arguments: { project } }, enabled: true, ...extra });
			expect(made.status, JSON.stringify(made.json)).toBe(201);
			return made.json.id as string;
		};
		const [repoA, repoB] = [await make("A"), await make("B")];
		const before = stand.subscribed.length;
		expect(await reconcileWatches(deps, d.stack.admin as never)).toBe(2);
		const secrets = Object.fromEntries(stand.subscribed.slice(before).map((s) => [(s.arguments as { project: string }).project, s.delivery.secret]));
		const deliver = async (project: string, eventId: string, data: object) => {
			const raw = JSON.stringify({ eventId, name: "ticket.created", timestamp: new Date().toISOString(), data });
			const ts = String(Math.floor(Date.now() / 1000));
			return fetch(`${base(gate)}/mcp/events/${ownerId}/${key}`, { method: "POST", headers: { "content-type": "application/json", "x-pim-ingress-secret": d.ingressSecret, "webhook-id": eventId, "webhook-timestamp": ts, "webhook-signature": await signWebhook(secrets[project]!, eventId, ts, raw), "x-mcp-subscription-id": "sub-1" }, body: raw });
		};
		const runs = async (id: string) => (await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.trigger_runs WHERE trigger_id = $1 AND phase IN ('fired', 'pending')", [id])).rows[0].n as number;
		// Each firing starts a turn of its own, which answers with what is scripted here (three firings are expected).
		faux.setResponses([fauxAssistantMessage("noted A"), fauxAssistantMessage("noted B"), fauxAssistantMessage("noted B again")] as never);
		// Repo A's server delivers: repo B's trigger, watching the same event with other arguments, takes nothing of it.
		expect((await deliver("A", "x-1", { title: "A's ticket", priority: 1 })).status).toBe(204);
		expect([await runs(repoA), await runs(repoB)]).toEqual([1, 0]);
		// The same event id from the other watch is its own delivery, and fires its trigger like any other.
		expect((await deliver("B", "x-1", { title: "B's ticket", priority: 1 })).status).toBe(204);
		expect([await runs(repoA), await runs(repoB)]).toEqual([1, 1]);
		expect((await deliver("B", "x-2", { title: "B's urgent ticket", priority: 3 })).status).toBe(204);
		expect([await runs(repoA), await runs(repoB)]).toEqual([1, 2]);
		// This stack has no maintenance process to hand on what waited behind a trigger's turn, so drive its tick here (as this file drives reconcileWatches and renewDue): the second B firing goes on once the first settles.
		let polls = 0;
		await waitFor("the three firings' turns", async () => {
			if (faux.getPendingResponseCount() === 0) return true;
			if (++polls % 40 === 0) await tickTriggers(app, d.stack.admin as never).catch(() => 0);
			return undefined;
		}, 90_000);
		const health = async (id: string) => (await d.stack.admin.query("SELECT health, health_detail, failures, retry_after FROM pim_app.triggers WHERE id = $1", [id])).rows[0];
		expect(await health(repoA)).toMatchObject({ health: "healthy" });

		// The server goes down when the grant is to be renewed: the trigger says it is reconnecting and the next try waits, doubling; when it is back, it is well again.
		await d.stack.admin.query("UPDATE pim_app.watch_subscriptions SET renew_before = $2 WHERE trigger_id = $1", [repoA, new Date(clock.at)]);
		stand.answer.subscribe = "down";
		expect(await renewDue(deps, d.stack.admin as never)).toBe(0);
		expect(await health(repoA)).toMatchObject({ health: "reconnecting", failures: 1 });
		expect(await renewDue(deps, d.stack.admin as never)).toBe(0); // inside the backoff: nobody asks
		expect((await health(repoA)).failures).toBe(1);
		clock.at += 40_000;
		expect(await renewDue(deps, d.stack.admin as never)).toBe(0);
		expect((await health(repoA)).failures).toBe(2);
		stand.answer.subscribe = "ok";
		clock.at += 70_000;
		expect(await renewDue(deps, d.stack.admin as never)).toBe(2); // both watches are due now
		expect(await health(repoA)).toMatchObject({ health: "healthy", failures: 0, retry_after: null });

		// A server that refuses the request itself ends the watch for good, and the trigger says why.
		await d.stack.admin.query("UPDATE pim_app.watch_subscriptions SET status = 'pending', created_at = now() - interval '5 minutes' WHERE trigger_id = $1", [repoB]);
		stand.answer.subscribe = "refuse";
		await reconcileWatches(deps, d.stack.admin as never);
		stand.answer.subscribe = "ok";
		expect((await d.stack.admin.query("SELECT status, last_error FROM pim_app.watch_subscriptions WHERE trigger_id = $1", [repoB])).rows[0]).toMatchObject({ status: "ended", last_error: "No such project" });
		expect(await health(repoB)).toMatchObject({ health: "configuration_error", health_detail: "No such project" });
	}, 120_000);
	it("lets an agent find, connect, add and remove connectors, asking the person before it changes anything", async () => {
		const newAgent = async (name: string, apps: string[] = []) => (await web.call("POST", "/api/agents", { name, description: `${name} helps`, instructions: `You are ${name}.`, apps })).json.id as string;
		// An agent connects only the connectors it lists.
		const listed = ["spotify/spotify"];
		const [boss, helper] = [await newAgent("Boss"), await newAgent("Helper", listed)];
		const bossChat = (await web.call("POST", "/api/sessions", { title: "Boss", agentId: boss })).json.id as string;
		const helperChat = (await web.call("POST", "/api/sessions", { title: "Helper", agentId: helper })).json.id as string;
		const resultsIn = async (chat: string, tool: string) => {
			const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_runtime.conversation_partitions WHERE public_chat_id = $1", [chat])).rows[0];
			if (!c) return [];
			return toolResultsFrom(await readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id)), tool);
		};
		/** A turn in `chat`; a call that asks first is answered as `decide` says, and the turn is waited for. */
		const repliesOf = async (chat: string) => {
			const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_runtime.conversation_partitions WHERE public_chat_id = $1", [chat])).rows[0];
			return c ? repliesIn(await readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id))) : [];
		};
		const turn = async (chat: string, calls: ReturnType<typeof fauxToolCall>[], decide?: { tool: string; approve: boolean }) => {
			const before = (await repliesOf(chat)).length;
			faux.setResponses([toolUse(...calls), fauxAssistantMessage(`done ${++n}`)] as never);
			expect((await web.call("POST", `/api/sessions/${chat}/messages`, { commandId: `m-${n}`, text: `go ${n}` })).status).toBe(202);
			if (decide) {
				const filed = await waitFor(`the ${decide.tool} approval`, async () => (await d.stack.admin.query("SELECT id, args FROM pim_app.approvals WHERE tool = $1 AND state = 'waiting' AND public_chat_id = $2", [decide.tool, chat])).rows[0], 60_000);
				expect(filed.args.explicit).toBe(true);
				expect((await web.call("POST", `/api/approvals/${filed.id}/decision`, { approve: decide.approve })).status).toBe(200);
			}
			await waitFor("the turn to end", async () => ((await repliesOf(chat)).length > before ? true : undefined), 30_000);
		};
		const appsOf = async (id: string) => (await d.stack.admin.query("SELECT config->'apps' AS apps FROM pim_app.agents WHERE id = $1", [id])).rows[0].apps as string[];

		// Finding, listing and connecting need no approval: the person is only given a link to sign in at.
		await turn(helperChat, [fauxToolCall("find_connector", { connector: "spotify" }), fauxToolCall("list_connectors", {}), fauxToolCall("connect_connector", { connector: "spotify/spotify" }), fauxToolCall("connect_connector", { connector: "nonesuch" }), fauxToolCall("connect_connector", { connector: "pim.apps/linear" })]);
		expect((await resultsIn(helperChat, "find_connector"))[0]).toMatch(/- Spotify \[id: spotify\/spotify\] \(connected\)/);
		expect(JSON.parse((await resultsIn(helperChat, "list_connectors"))[0]!)).toEqual(expect.arrayContaining([expect.objectContaining({ app: "spotify/spotify", state: "ready", tools: ["now_playing", "search", "play", "pause"] })]));
		// The calls of one turn run side by side: what each answered is found by what it says, not by its place.
		const connects = await resultsIn(helperChat, "connect_connector");
		const find = (re: RegExp) => connects.find((r) => re.test(r))!;
		expect(find(/^Spotify is already/)).toMatch(/^Spotify is already connected/);
		expect(find(/nonesuch/)).toMatch(/offers no connector nonesuch/);
		expect(find(/pim\.apps\/linear/)).toMatch(/^This agent doesn't work with pim\.apps\/linear; its connectors are Spotify\. /);
		// Disconnected, it gives the link to sign in at, which is the real one: signing in at it connects the connector.
		expect((await web.call("DELETE", `/api/mcp/${(await connection("spotify/spotify"))!.id}`)).status).toBe(200);
		await turn(helperChat, [fauxToolCall("connect_connector", { connector: "spotify/spotify" })]);
		const link = /Give them this link: (\S+)/.exec((await resultsIn(helperChat, "connect_connector")).at(-1)!)?.[1];
		expect(link).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/spotify\/auth\?/);
		expect((await signIn(link!)).json).toContain("Spotify is connected");

		// Changing the agent's connectors asks first, every time, and nothing changes before the person says yes.
		const lookup = (await web.call("POST", "/api/admin/apps", { name: "Lookup two", url: `${standOrigin}/mcp`, description: "Looks things up" })).json.app.id as string;
		await turn(helperChat, [fauxToolCall("manage_connectors", { add: [lookup] })], { tool: "connector:manage", approve: false });
		expect((await resultsIn(helperChat, "manage_connectors"))[0]).toMatch(/did not approve/);
		expect(await appsOf(helper)).toEqual(listed);
		await turn(helperChat, [fauxToolCall("manage_connectors", { add: [lookup] })], { tool: "connector:manage", approve: true });
		expect((await resultsIn(helperChat, "manage_connectors"))[1]).toMatch(/Helper's connectors are updated[\s\S]*Lookup two needs the person to sign in\. Give them this link: http:\/\/127\.0\.0\.1:\d+\/mcpas\/authorize/);
		expect(await appsOf(helper)).toEqual([...listed, lookup]);
		await turn(helperChat, [fauxToolCall("manage_connectors", { remove: [lookup] })], { tool: "connector:manage", approve: true });
		expect(await appsOf(helper)).toEqual(listed);

		// Any agent of the admin adds a connector to this Pim, with the person's yes and not without it, and it is then one of its connectors.
		await turn(helperChat, [fauxToolCall("add_custom_connector", { name: "Mine", url: `${standOrigin}/other-mcp` })], { tool: "connector:add", approve: false });
		expect((await resultsIn(helperChat, "add_custom_connector"))[0]).toMatch(/did not approve/);
		expect(((await d.stack.admin.query("SELECT value FROM pim_app.instance_settings WHERE key = 'custom_apps'")).rows[0].value as { name: string }[]).filter((c) => c.name === "Mine")).toEqual([]);
		// A server this Pim has a connector for already is that connector, not a second one.
		await turn(bossChat, [fauxToolCall("add_custom_connector", { name: "Same server", url: `${standOrigin}/mcp` })], { tool: "connector:add", approve: true });
		expect((await resultsIn(bossChat, "add_custom_connector"))[0]).toMatch(/^Lookup two is one of this Pim's connectors \[id: custom\/lookup-two\], and one of yours\./);
		await turn(bossChat, [fauxToolCall("add_custom_connector", { name: "Mine", url: `${standOrigin}/other-mcp` })], { tool: "connector:add", approve: true });
		const added = (await d.stack.admin.query("SELECT value FROM pim_app.instance_settings WHERE key = 'custom_apps'")).rows[0].value as { id: string; name: string; url: string }[];
		expect(added.filter((c) => c.name === "Same server")).toEqual([]);
		expect(added.find((c) => c.name === "Mine")).toMatchObject({ url: `${standOrigin}/other-mcp` });
		expect((await resultsIn(bossChat, "add_custom_connector"))[1]).toMatch(/^Mine is one of this Pim's connectors \[id: custom\/mine-[0-9a-f]+\], and one of yours\./);
		expect((await appsOf(boss)).map((ref) => ref.replace(/-[0-9a-f]{6}$/, ""))).toEqual(["custom/lookup-two", "custom/mine"]);
	}, 240_000);
});
