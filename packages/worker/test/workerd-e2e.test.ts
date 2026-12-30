import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import { readFile, readdir } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { Miniflare } from "miniflare";
import { App } from "@pim/app/app";
import { Db } from "@pim/app/db";
import { S3ObjectStore } from "@pim/app/objects";
import { migrateAll } from "@pim/server/migrate";
import { buildWorker, compatibilityDate } from "./support/build.ts";

/**
 * The end-to-end workerd conformance proof: the wrangler-built bundle in real workerd
 * (Miniflare) against a real migrated PostgreSQL, a real S3/MinIO bucket (or Miniflare
 * R2 when no `PIM_S3_ENDPOINT` is given), and the Compose stand-in model
 * (`scripts/compose/fake-model.mjs`), which answers a `/tool` message with a codemode
 * call — so the reply below could only be produced by a script executing on sandboxd
 * (`services/sandboxd`), which the harness spawns when its binary is built
 * (`SANDBOXD_BIN`, else `services/sandboxd/target/{debug,release}/sandboxd`) and names
 * with `PIM_SANDBOXD_URL`; without a binary that one sub-test skips. Gated on
 * `PIM_WORKERD_E2E_DATABASE_URL` (or `PIM_V2_PG_URL`): without a database the suite
 * skips, and the `Workerd smoke` CI job (.github/workflows/ci.yml) runs it against
 * PostgreSQL 17 and MinIO services.
 */
const adminUrl = process.env.PIM_WORKERD_E2E_DATABASE_URL ?? process.env.PIM_V2_PG_URL;
// The Workerd smoke job sets PIM_WORKERD_E2E_REQUIRED so a missing database fails loudly there instead of skipping; the packages job (which sets PIM_V2_REQUIRE_INFRA for other packages) simply skips this suite.
if (!adminUrl && process.env.PIM_WORKERD_E2E_REQUIRED) throw new Error("a PostgreSQL URL is required here (PIM_WORKERD_E2E_REQUIRED is set) but neither PIM_WORKERD_E2E_DATABASE_URL nor PIM_V2_PG_URL is set");
const s3Endpoint = process.env.PIM_S3_ENDPOINT;
const s3Bucket = process.env.PIM_WORKERD_E2E_BUCKET ?? process.env.PIM_S3_BUCKET ?? "pim-objects-e2e";
const ingress = "e2e-ingress-secret";
const database = `pim_workerd_e2e_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const urlFor = (base: string, name: string) => {
	const url = new URL(base);
	url.pathname = `/${name}`;
	return url.toString();
};

/** Creates the e2e bucket on a real S3/MinIO by one signed PUT (the harness runs no SDK create). */
async function createBucket(endpoint: string, bucket: string, accessKey: string, secretKey: string): Promise<void> {
	const url = new URL(endpoint);
	const now = new Date();
	const stamp = now.toISOString().replace(/[:-]|\.\d{3}/g, "").slice(0, 15) + "Z";
	const amzDate = stamp;
	const payloadHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
	const signed = "host;x-amz-content-sha256;x-amz-date";
	const canonical = `PUT\n/${bucket}\n\nhost:${url.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n\n${signed}\n${payloadHash}`;
	const scope = `${amzDate.slice(0, 8)}/${process.env.PIM_S3_REGION ?? "us-east-1"}/s3/aws4_request`;
	const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
	const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
	const kSigning = hmac(hmac(hmac(hmac("AWS4" + secretKey, amzDate.slice(0, 8)), process.env.PIM_S3_REGION ?? "us-east-1"), "s3"), "aws4_request");
	const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
	const signature = createHmac("sha256", kSigning).update(toSign).digest("hex");
	const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
	const res = await fetch(`${endpoint.replace(/\/$/, "")}/${bucket}`, { method: "PUT", headers: { authorization, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate } });
	if (!res.ok && res.status !== 409) throw new Error(`creating bucket ${bucket}: ${res.status} ${await res.text()}`);
}

/**
 * A WebSocket client over a raw HTTP upgrade, because the Outpost endpoint takes its
 * credential from the `Authorization` header and Node's WebSocket cannot set one. It
 * sends masked text frames and reads server frames (answering pings, recording texts).
 */
class RawWs {
	readonly texts: string[] = [];
	#socket: Socket;
	#buffer: Buffer = Buffer.alloc(0);
	#waiters: { pred: (text: string) => boolean; resolve: (text: string) => void }[] = [];

	private constructor(socket: Socket) {
		this.#socket = socket;
		socket.on("data", (chunk) => this.#feed(chunk));
	}

	static async connect(url: string, headers: Record<string, string>): Promise<RawWs> {
		const target = new URL(url);
		const key = randomBytes(16).toString("base64");
		const socket = netConnect(Number(target.port), target.hostname);
		await new Promise<void>((resolve, reject) => {
			socket.once("connect", resolve);
			socket.once("error", reject);
		});
		socket.write(
			[`GET ${target.pathname}${target.search} HTTP/1.1`, `host: ${target.host}`, "upgrade: websocket", "connection: Upgrade", `sec-websocket-key: ${key}`, "sec-websocket-version: 13", ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`), "", ""].join("\r\n"),
		);
		const head = await new Promise<Buffer>((resolve, reject) => {
			let received = Buffer.alloc(0);
			const timer = setTimeout(() => reject(new Error("timed out upgrading the WebSocket")), 30_000);
			const onData = (chunk: Buffer) => {
				received = Buffer.concat([received, chunk]);
				const end = received.indexOf("\r\n\r\n");
				if (end < 0) return;
				clearTimeout(timer);
				socket.off("data", onData);
				socket.off("error", onError);
				const status = received.subarray(0, end).toString("utf8").split("\r\n")[0] ?? "";
				if (!status.includes(" 101")) reject(new Error(`WebSocket upgrade refused: ${status}`));
				else resolve(received.subarray(end + 4));
			};
			const onError = (error: Error) => {
				clearTimeout(timer);
				reject(error);
			};
			socket.on("data", onData);
			socket.once("error", onError);
		}).catch((error) => {
			socket.destroy();
			throw error;
		});
		const ws = new RawWs(socket);
		if (head.length) ws.#feed(head);
		return ws;
	}

	#feed(chunk: Buffer): void {
		this.#buffer = Buffer.concat([this.#buffer, chunk]);
		for (;;) {
			const frame = this.#frame();
			if (!frame) return;
			if (frame.opcode === 9) this.#sendFrame(10, frame.payload);
			else if (frame.opcode === 1) {
				const text = frame.payload.toString("utf8");
				this.texts.push(text);
				this.#waiters = this.#waiters.filter(({ pred, resolve }) => {
					if (!pred(text)) return true;
					resolve(text);
					return false;
				});
			} else if (frame.opcode === 8) this.#socket.destroy();
		}
	}

	#frame(): { opcode: number; payload: Buffer } | undefined {
		const buffer = this.#buffer;
		if (buffer.length < 2) return undefined;
		const opcode = buffer[0]! & 0x0f;
		let length = buffer[1]! & 0x7f;
		let offset = 2;
		if (length === 126) {
			if (buffer.length < 4) return undefined;
			length = buffer.readUInt16BE(2);
			offset = 4;
		} else if (length === 127) {
			if (buffer.length < 10) return undefined;
			length = Number(buffer.readBigUInt64BE(2));
			offset = 10;
		}
		if (buffer.length < offset + length) return undefined;
		const payload = buffer.subarray(offset, offset + length);
		this.#buffer = buffer.subarray(offset + length);
		return { opcode, payload };
	}

	#sendFrame(opcode: number, payload: Buffer): void {
		const mask = randomBytes(4);
		const masked = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]!));
		let head: Buffer;
		if (payload.length < 126) head = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
		else if (payload.length < 65_536) {
			head = Buffer.alloc(4);
			head[0] = 0x80 | opcode;
			head[1] = 0x80 | 126;
			head.writeUInt16BE(payload.length, 2);
		} else {
			head = Buffer.alloc(10);
			head[0] = 0x80 | opcode;
			head[1] = 0x80 | 127;
			head.writeBigUInt64BE(BigInt(payload.length), 2);
		}
		this.#socket.write(Buffer.concat([head, mask, masked]));
	}

	send(text: string): void {
		this.#sendFrame(1, Buffer.from(text));
	}

	waitFor(pred: (text: string) => boolean, timeoutMs = 30_000): Promise<string> {
		const seen = this.texts.find(pred);
		if (seen) return Promise.resolve(seen);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("timed out waiting for a WebSocket frame")), timeoutMs);
			this.#waiters.push({
				pred,
				resolve: (text) => {
					clearTimeout(timer);
					resolve(text);
				},
			});
		});
	}

	async waitForText(pred: (text: string) => boolean, timeoutMs = 30_000): Promise<string> {
		return this.waitFor(pred, timeoutMs);
	}

	close(): void {
		try {
			this.#sendFrame(8, Buffer.alloc(0));
		} catch {
			// Already gone.
		}
		this.#socket.destroy();
	}
}

/** A free TCP port for the stand-in model: read off a throwaway server, then released. */
const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const port = (server.address() as { port: number }).port;
			server.close(() => resolve(port));
		});
		server.once("error", reject);
	});

const suite = adminUrl ? describe : describe.skip;
/** The sandboxd binary to spawn for the codemode sub-test, when one has been built. */
const sandboxdBin =
	process.env.SANDBOXD_BIN ??
	["debug", "release"].map((profile) => new URL(`../../../services/sandboxd/target/${profile}/sandboxd`, import.meta.url).pathname).find((path) => existsSync(path));
let mf: Miniflare;
let base = "";
let model: ChildProcess | undefined;
let sandboxd: ChildProcess | undefined;
let sandboxdUrl = "";
let admin: pg.Pool | undefined;
let harnessApp: App | undefined;
let sessionToken = "";
let ownerId = "";
let outpostToken = "";
let outpostId = "";
let bearerToken = "";

const cookie = () => `pim_session=${sessionToken}`;
const call = async (path: string, init: RequestInit = {}, auth: "cookie" | "bearer" | "none" = "cookie") => {
	const headers = new Headers(init.headers);
	headers.set("x-pim-ingress-secret", ingress);
	if (auth === "cookie") headers.set("cookie", cookie());
	if (auth === "bearer") headers.set("authorization", `Bearer ${bearerToken}`);
	return fetch(`${base}${path}`, { ...init, headers });
};
const jsonCall = async (path: string, body: unknown, auth: "cookie" | "bearer" | "none" = "cookie") =>
	call(path, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body) }, auth);

async function stubOf(binding: string, name: string): Promise<{ fetch(input: string, init?: RequestInit): Promise<Response> }> {
	const namespace = (await mf.getDurableObjectNamespace(binding)) as unknown as {
		getByName?: (name: string) => { fetch(input: string, init?: RequestInit): Promise<Response> };
		get: (id: unknown) => { fetch(input: string, init?: RequestInit): Promise<Response> };
		idFromName: (name: string) => unknown;
	};
	return namespace.getByName ? namespace.getByName(name) : namespace.get(namespace.idFromName(name));
}

const poll = async <T>(what: string, until: () => Promise<T | undefined>, timeoutMs = 90_000): Promise<T> => {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await until().catch(() => undefined);
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
};

suite("workerd end-to-end conformance", () => {
	beforeAll(async () => {
		const adminClient = new pg.Client({ connectionString: adminUrl });
		await adminClient.connect();
		await adminClient.query(`CREATE DATABASE ${database}`);
		await adminClient.end();
		const dbUrl = urlFor(adminUrl!, database);
		const pool = new pg.Pool({ connectionString: dbUrl, max: 4 }).on("error", () => {});
		admin = pool;
		await migrateAll(pool);

		// The stand-in model: /tool makes it call that tool through codemode, then answer with the result.
		const modelPort = await freePort();
		const fakeModel = new URL("../../../scripts/compose/fake-model.mjs", import.meta.url).pathname;
		model = spawn(process.execPath, [fakeModel], { env: { ...process.env, PORT: String(modelPort) }, stdio: "ignore" });
		await poll("the stand-in model", async () => {
			const res = await fetch(`http://127.0.0.1:${modelPort}/models`).catch(() => undefined);
			return res?.ok ? true : undefined;
		}, 30_000);

		// Codemode runs on sandboxd and nowhere else now: spawn the sidecar when its binary is built, and name it to the Worker below.
		if (sandboxdBin) {
			const sandboxdPort = await freePort();
			sandboxd = spawn(sandboxdBin, [], { env: { ...process.env, PIM_SANDBOXD_BIND: `127.0.0.1:${sandboxdPort}` }, stdio: "ignore" });
			await poll("sandboxd", async () => {
				const up = await new Promise<boolean>((resolve) => {
					const socket = netConnect(sandboxdPort, "127.0.0.1");
					socket.once("connect", () => (socket.destroy(), resolve(true)));
					socket.once("error", () => resolve(false));
				});
				return up ? true : undefined;
			}, 30_000);
			sandboxdUrl = `ws://127.0.0.1:${sandboxdPort}`;
		}

		// One owner, signed in: seeded through the application's own services, as the dev sign-in does.
		harnessApp = new App(
			new Db(pool),
			new S3ObjectStore(s3Bucket, {
				endpoint: s3Endpoint ?? "http://127.0.0.1:1",
				region: process.env.PIM_S3_REGION ?? "us-east-1",
				credentials: { accessKeyId: process.env.PIM_S3_ACCESS_KEY ?? "unused", secretAccessKey: process.env.PIM_S3_SECRET_KEY ?? "unused" },
			}),
		);
		const account = await harnessApp.identity.register({ username: "ada", trusted: true });
		ownerId = account.ownerId;
		const principal = { kind: "user", ownerId: ownerId as never, role: account.role, sessionId: "e2e" } as never;
		await harnessApp.agents.adoptDefault(principal);
		sessionToken = await harnessApp.identity.createSession(ownerId);
		const paired = await harnessApp.relay.pairOutpost(principal, "E2E Mac");
		outpostId = paired.computerId;
		outpostToken = paired.token;

		if (s3Endpoint) await createBucket(s3Endpoint, s3Bucket, process.env.PIM_S3_ACCESS_KEY!, process.env.PIM_S3_SECRET_KEY!);

		const { dir } = await buildWorker();
		const wasm = (await readdir(dir)).find((file) => file.endsWith(".wasm"));
		mf = new Miniflare({
			host: "127.0.0.1",
			port: 0,
			modules: [
				{ type: "ESModule", path: `${dir}/index.js`, contents: await readFile(`${dir}/index.js`, "utf8") },
				...(wasm ? [{ type: "CompiledWasm" as const, path: `${dir}/${wasm}`, contents: await readFile(`${dir}/${wasm}`) }] : []),
			],
			modulesRoot: dir,
			compatibilityFlags: ["nodejs_compat"],
			compatibilityDate,
			durableObjects: { LIVE_RELAY: "LiveRelayDO", MAINTENANCE: "MaintenanceDO", RUNNER: "RunnerDO" },
			...(s3Endpoint ? {} : { r2Buckets: ["OBJECTS"] }),
			bindings: {
				PIM_DATABASE_URL: dbUrl,
				PIM_PUBLIC_URL: "http://127.0.0.1:8787",
				// What a sealed socket record is made with: it has to open again after the relay object hibernates.
				PIM_KEK_E2E: Buffer.alloc(32, 7).toString("base64"),
				PIM_INGRESS_SECRET: ingress,
				PIM_AI_GATEWAY_URL: `http://127.0.0.1:${modelPort}`,
				PIM_AI_GATEWAY_MODELS: "fake-1",
				PIM_DEFAULT_MODEL: "gateway/fake-1",
				...(sandboxdUrl ? { PIM_SANDBOXD_URL: sandboxdUrl } : {}),
				...(s3Endpoint ? { PIM_S3_ENDPOINT: s3Endpoint, PIM_S3_BUCKET: s3Bucket, PIM_S3_REGION: process.env.PIM_S3_REGION ?? "us-east-1", PIM_S3_ACCESS_KEY: process.env.PIM_S3_ACCESS_KEY, PIM_S3_SECRET_KEY: process.env.PIM_S3_SECRET_KEY } : {}),
			},
		});
		const ready = await mf.ready;
		base = `http://127.0.0.1:${ready.port}`;
	}, 600_000);

	afterAll(async () => {
		sandboxd?.kill("SIGKILL");
		model?.kill("SIGKILL");
		await mf?.dispose().catch(() => undefined);
		await admin?.end().catch(() => undefined);
		if (adminUrl) {
			const cleanup = new pg.Client({ connectionString: adminUrl });
			await cleanup.connect().catch(() => undefined);
			await cleanup.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => undefined);
			await cleanup.end().catch(() => undefined);
		}
	});

	it("answers the probes, enforces the ingress secret, and signs in by cookie and by bearer token", async () => {
		expect(await (await fetch(`${base}/healthz`)).text()).toBe("ok");
		expect((await fetch(`${base}/readyz`)).status).toBe(200);

		const refused = await fetch(`${base}/api/account`, { headers: { cookie: cookie() } });
		expect(refused.status).toBe(403);

		const anonymous = await call("/api/account", {}, "none");
		expect(anonymous.status).toBe(401);

		const byCookie = await call("/api/account");
		expect(byCookie.status).toBe(200);
		expect(((await byCookie.json()) as { username: string }).username).toBe("ada");

		const made = await jsonCall("/api/tokens", { name: "e2e", scopes: ["api:read", "api:write"] });
		expect(made.status).toBe(201);
		bearerToken = ((await made.json()) as { token: string }).token;
		expect(bearerToken).toContain(ownerId);

		const byBearer = await call("/api/account", {}, "bearer");
		expect(byBearer.status, await byBearer.clone().text()).toBe(200);
		expect(((await byBearer.json()) as { username: string }).username).toBe("ada");
	});

	it("round-trips an object through the Worker's object store", async () => {
		// A 1×1 PNG: the images route only stores bytes that sniff as an image.
		const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
		const put = await call("/api/images", { method: "POST", headers: { "content-type": "image/png", origin: base }, body: bytes });
		expect(put.status, await put.clone().text()).toBe(201);
		const stored = (await put.json()) as { key: string };
		const key = stored.key;
		expect(key).toContain(ownerId);

		const back = await call(`/api/images/${key}`, {}, "cookie");
		expect(back.status).toBe(200);
		expect(Buffer.from(await back.arrayBuffer()).equals(bytes)).toBe(true);

		if (s3Endpoint) {
			const direct = await new S3ObjectStore(s3Bucket, { endpoint: s3Endpoint, region: process.env.PIM_S3_REGION ?? "us-east-1", credentials: { accessKeyId: process.env.PIM_S3_ACCESS_KEY!, secretAccessKey: process.env.PIM_S3_SECRET_KEY! } }).get(key!);
			expect(direct?.metadata.size).toBe(bytes.length);
		} else {
			const bucket = (await mf.getR2Bucket("OBJECTS")) as unknown as { get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null> };
			const object = await bucket.get(key!);
			expect(object).not.toBeNull();
			expect(Buffer.from(await object!.arrayBuffer()).equals(bytes)).toBe(true);
		}
	});

	it.skipIf(!sandboxdBin)("runs a real chat turn in workerd: codemode on sandboxd, persisted, and projected over Live", async () => {
		const created = await jsonCall("/api/sessions", { title: "E2E" });
		expect(created.status, await created.clone().text()).toBe(201);
		const chatId = ((await created.json()) as { id: string }).id;

		// The Live socket, over a real WebSocket to the relay object, before the turn runs: the session cookie and the ingress secret ride the upgrade, as the proxy and browser would send them.
		const live = await RawWs.connect(`${base.replace("http", "ws")}/live`, { cookie: cookie(), "x-pim-ingress-secret": ingress });

		live.send(JSON.stringify({ type: "subscribe", topic: `chat:${chatId}` }));

		const admitted = await jsonCall(`/api/sessions/${chatId}/messages`, { commandId: `e2e-${randomUUID()}`, text: "/tool current_time {}" });
		expect(admitted.status, await admitted.clone().text()).toBe(202);

		// The reply the stand-in model answers with a tool result can only exist if codemode ran the tool on sandboxd.
		const reply = await poll("the assistant reply in PostgreSQL, projected", async () => {
			// The Gate wakes the Runner itself; a direct wake keeps the wait bounded and observable if it did not.
			await (await stubOf("RUNNER", `runner:${ownerId}`)).fetch("http://runner/wake", { method: "POST", headers: { "x-pim-ingress-secret": ingress } }).catch(() => undefined);
			const entries = await admin!.query<{ text: string }>("SELECT record::text AS text FROM pim_runtime.entries WHERE owner_id = $1", [ownerId]);
			const texts = entries.rows.map((row) => row.text);
			const answered = texts.find((text) => text.includes("Tool result:"));
			const called = texts.some((text) => text.includes("codemode") && text.includes("current_time"));
			return answered && called ? answered : undefined;
		});
		expect(reply).toContain("Tool result:");

		// The snapshot reads the projection, which the drain writes after the turn commits: poll it as a client would.
		await poll("the projected reply in the snapshot", async () => {
			await (await stubOf("RUNNER", `runner:${ownerId}`)).fetch("http://runner/wake", { method: "POST", headers: { "x-pim-ingress-secret": ingress } }).catch(() => undefined);
			const snapshot = await call(`/snapshot/chat/${chatId}`);
			if (snapshot.status !== 200) return undefined;
			const body = await snapshot.text();
			return body.includes("Tool result:") ? body : undefined;
		});

		await poll("a Live frame for the turn", async () => (live.texts.some((frame) => frame.includes(chatId) || frame.includes("Tool result:")) ? live.texts.join("\n") : undefined));
		live.close();
	}, 240_000);

	it("connects an Outpost to the relay object, drops it, and reconnects it", async () => {
		const hello = JSON.stringify({ type: "hello", agent: "pim-computer", hostname: "e2e-mac", platform: "darwin", arch: "arm64", user: "e2e", root: "/tmp", version: 2, screen: false, desktop: false, browser: null });
		const status = async () => {
			const res = await (await stubOf("LIVE_RELAY", `live:${ownerId}`)).fetch("http://relay/internal/status", { headers: { "x-pim-ingress-secret": ingress } });
			return (await res.json()) as { live: number; outpost: number };
		};

		const first = await RawWs.connect(`${base.replace("http", "ws")}/api/computer/connect`, { authorization: `Bearer ${outpostToken}`, "x-pim-ingress-secret": ingress });
		first.send(hello);
		await poll("the Outpost registered in PostgreSQL", async () => {
			const row = (await admin!.query<{ last_seen_at: string | null }>("SELECT last_seen_at FROM pim_app.computers WHERE id = $1", [outpostId])).rows[0];
			return row?.last_seen_at ? row : undefined;
		});
		expect((await status()).outpost).toBe(1);
		// The Relay asks a computer to let go of its watches; answered, so no timer of its call holds the object awake.
		const asked = JSON.parse(await first.waitFor((text) => text.includes('"unwatch_all"'), 10_000)) as { id: string };
		first.send(JSON.stringify({ type: "reply", id: asked.id, result: null }));
		// The runtime answers the computer's heartbeat without waking the object.
		first.send("ping");
		await first.waitFor((text) => text === "pong", 10_000);
		// Left idle, the object hibernates; the socket it kept is the same session when it wakes.
		const session = async () => {
			const res = await (await stubOf("LIVE_RELAY", `live:${ownerId}`)).fetch("http://relay/internal/relay", { method: "POST", headers: { "x-pim-ingress-secret": ingress, "content-type": "application/json" }, body: JSON.stringify({ ownerId, target: outpostId, request: { op: "info" }, timeoutMs: 2000 }) });
			return ((await res.json()) as { reply: { result?: { incarnation: string; info: { hostname: string } | null } } }).reply.result;
		};
		const before = await session();
		expect(before?.info?.hostname).toBe("e2e-mac");
		await new Promise((resolve) => setTimeout(resolve, 25_000));
		expect(await session()).toEqual(before);

		first.close();
		await poll("the Outpost gone from the relay object", async () => ((await status()).outpost === 0 ? true : undefined));

		const second = await RawWs.connect(`${base.replace("http", "ws")}/api/computer/connect`, { authorization: `Bearer ${outpostToken}`, "x-pim-ingress-secret": ingress });
		second.send(hello);
		await poll("the Outpost reconnected", async () => ((await status()).outpost === 1 ? true : undefined));
		second.close();
	}, 120_000);

	it("schedules maintenance on an exact-deadline alarm and fires it with nothing polling while idle", async () => {
		const maintenance = await stubOf("MAINTENANCE", "maintenance");
		const wake = async (path: string) => {
			const res = await maintenance.fetch(`http://maintenance${path}`, { method: "POST", headers: { "x-pim-ingress-secret": ingress } });
			return (await res.json()) as { nextDueAt: number | null; lastPass?: { at: number; admitted: number } | null };
		};
		const statusOf = async () => {
			const res = await maintenance.fetch("http://maintenance/status", { headers: { "x-pim-ingress-secret": ingress } });
			return (await res.json()) as { nextDueAt: number | null; lastPass: { at: number; admitted: number } | null };
		};

		// Idle first: one pass settles any deadline an earlier test left (a reply's notification deadline is legitimately exact and future-dated), and then nothing is due now — no immediate alarm, nothing polling.
		await wake("/run");
		const idle = (await statusOf()).nextDueAt;
		expect(idle === null || idle > Date.now()).toBe(true);

		const chatsBefore = Number((await admin!.query<{ n: string }>("SELECT count(*) AS n FROM pim_app.conversations WHERE owner_id = $1", [ownerId])).rows[0]!.n);
		const principal = { kind: "user", ownerId: ownerId as never, role: "admin", sessionId: "e2e" } as never;
		const agent = await harnessApp!.agents.create(principal, { name: "E2E maintenance" });
		const trigger = await harnessApp!.triggers.create(principal, { spec: { version: 1, owningAgentId: agent.id, originChatId: "api", label: "E2E maintenance ping", instruction: "E2E maintenance ping", source: { kind: "time", schedule: "once", at: Date.now() + 2_000 }, destination: { type: "new_chat" }, delivery: {}, authorizationRef: null } });
		await harnessApp!.triggers.setLifecycle(principal, trigger.id, "enabled");
		const scheduleId = trigger.id;
		const before = Date.now();
		const armed = await wake("/wake");
		expect(armed.nextDueAt).not.toBeNull();
		expect(armed.nextDueAt!).toBeGreaterThanOrEqual(before);
		expect(armed.nextDueAt!).toBeLessThan(before + 30_000);

		const fired = await poll("the maintenance alarm firing", async () => {
			const current = await statusOf();
			return current.lastPass && current.lastPass.at >= before ? current : undefined;
		}, 60_000);
		expect(fired.lastPass!.admitted).toBeGreaterThan(0);

		// The trigger fired into a new chat (the maintenance pass wakes the Runner), and the one-shot trigger is spent.
		await poll("the fired trigger's chat", async () => {
			const count = Number((await admin!.query<{ n: string }>("SELECT count(*) AS n FROM pim_app.conversations WHERE owner_id = $1", [ownerId])).rows[0]!.n);
			return count > chatsBefore ? count : undefined;
		}, 30_000);
		const spent = (await admin!.query<{ lifecycle: string }>("SELECT lifecycle FROM pim_app.triggers WHERE owner_id = $1 AND id = $2", [ownerId, scheduleId])).rows[0];
		expect(spent?.lifecycle).toBe("ended");
	}, 180_000);
});
