import { createHash } from "node:crypto";

/** An in-memory `R2Bucket` with R2's semantics: bare-hex etags, range reads, missing keys as null. */
export class MemoryR2Bucket implements R2BucketLike {
	readonly objects = new Map<string, { body: Uint8Array; contentType: string }>();

	#object(key: string, stored: { body: Uint8Array; contentType: string }): R2ObjectBodyLike {
		const etag = createHash("md5").update(stored.body).digest("hex");
		return {
			key,
			size: stored.body.length,
			etag,
			httpMetadata: { contentType: stored.contentType },
			body: new ReadableStream<Uint8Array>({
				start: (controller) => {
					controller.enqueue(Uint8Array.from(stored.body));
					controller.close();
				},
			}),
			text: async () => new TextDecoder().decode(stored.body),
			arrayBuffer: async () => Uint8Array.from(stored.body).buffer as ArrayBuffer,
		};
	}

	async put(key: string, value: ArrayBuffer | Uint8Array | string, options?: { httpMetadata?: { contentType?: string } }): Promise<R2ObjectLike> {
		const body = typeof value === "string" ? new TextEncoder().encode(value) : value instanceof Uint8Array ? value : new Uint8Array(value);
		const stored = { body: Uint8Array.from(body), contentType: options?.httpMetadata?.contentType ?? "application/octet-stream" };
		this.objects.set(key, stored);
		return this.#object(key, stored);
	}

	async get(key: string, options?: { range?: { offset: number; length?: number } | { suffix: number } }): Promise<R2ObjectBodyLike | null> {
		const stored = this.objects.get(key);
		if (!stored) return null;
		if (!options?.range) return this.#object(key, stored);
		const range = options.range as { offset?: number; suffix?: number; length?: number };
		const start = range.suffix !== undefined ? Math.max(stored.body.length - range.suffix, 0) : (range.offset ?? 0);
		const end = Math.min(start + (range.length ?? stored.body.length), stored.body.length);
		return this.#object(key, { body: stored.body.slice(start, end), contentType: stored.contentType });
	}

	async head(key: string): Promise<R2ObjectLike | null> {
		const stored = this.objects.get(key);
		return stored ? this.#object(key, stored) : null;
	}

	async delete(key: string): Promise<void> {
		this.objects.delete(key);
	}

	async list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{ objects: R2ObjectLike[]; truncated: boolean; cursor?: string }> {
		const keys = [...this.objects.keys()].filter((key) => key.startsWith(options?.prefix ?? "")).sort();
		const start = options?.cursor ? keys.indexOf(options.cursor) + 1 : 0;
		const limit = options?.limit ?? keys.length;
		const page = keys.slice(start, start + limit);
		return {
			objects: page.map((key) => this.#object(key, this.objects.get(key)!)),
			truncated: start + limit < keys.length,
			...(start + limit < keys.length ? { cursor: page.at(-1) } : {}),
		};
	}
}

/** Durable Object storage as a Map, with the alarm the object arms recorded for assertions. */
export class FakeDOStorage implements WorkerDOStorage {
	readonly entries = new Map<string, unknown>();
	alarm: number | null = null;
	readonly alarmCalls: (number | null)[] = [];

	async get<T>(key: string): Promise<T | undefined> {
		return this.entries.get(key) as T | undefined;
	}
	async put(key: string, value: unknown): Promise<void> {
		this.entries.set(key, value);
	}
	async delete(key: string): Promise<boolean> {
		return this.entries.delete(key);
	}
	async setAlarm(scheduledTime: number): Promise<void> {
		this.alarm = scheduledTime;
		this.alarmCalls.push(scheduledTime);
	}
	async getAlarm(): Promise<number | null> {
		return this.alarm;
	}
	async deleteAlarm(): Promise<void> {
		this.alarm = null;
		this.alarmCalls.push(null);
	}
	async sync(): Promise<void> {}
	async deleteAll(): Promise<void> {
		this.entries.clear();
	}
	async list(options?: { prefix?: string }): Promise<Map<string, unknown>> {
		return new Map([...this.entries].filter(([key]) => key.startsWith(options?.prefix ?? "")));
	}
}

/** A hibernating socket as a fake: what was sent to it, and how it was closed. */
export class FakeWebSocket implements WorkerWebSocket {
	readonly sent: (string | ArrayBuffer | Uint8Array)[] = [];
	readonly closes: [number | undefined, string | undefined][] = [];
	readyState = 1;
	readonly bufferedAmount = 0;
	#listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();

	send(data: string | ArrayBuffer | Uint8Array): void {
		this.sent.push(data);
	}
	close(code?: number, reason?: string): void {
		this.closes.push([code, reason]);
		this.readyState = 3;
	}
	addEventListener(type: string, callback: (event: { data?: unknown }) => void): void {
		const list = this.#listeners.get(type) ?? [];
		list.push(callback);
		this.#listeners.set(type, list);
	}
}

/** A container's TCP port as a fake: every fetch recorded; `/healthz` can fail a set number of times before answering 200. */
export class FakeContainerPort {
	readonly fetches: { url: string; init?: RequestInit; request?: Request }[] = [];
	healthzFailures = 0;
	responder: ((request: Request) => Response | Promise<Response>) | undefined;

	async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const request = input instanceof Request ? input : new Request(input, init);
		this.fetches.push({ url: request.url, request });
		if (new URL(request.url).pathname === "/healthz") {
			if (this.healthzFailures > 0) {
				this.healthzFailures--;
				return new Response("not ready", { status: 503 });
			}
			return new Response("ok");
		}
		return (await this.responder?.(request)) ?? new Response("ok");
	}
}

/** workerd's `ctx.container` as a fake: starts, inactivity timeouts and port requests recorded. */
export class FakeContainer implements WorkerContainerLike {
	running = false;
	readonly images = { base: "sandboxd-base-image" };
	readonly starts: WorkerContainerStartOptions[] = [];
	readonly timeouts: number[] = [];
	readonly ports: number[] = [];
	readonly port = new FakeContainerPort();
	/** How long `start` takes to complete, so concurrent-request deduplication has a window to race in. */
	startDelayMs = 0;

	async start(options?: WorkerContainerStartOptions): Promise<void> {
		this.starts.push(options ?? {});
		if (this.startDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.startDelayMs));
		this.running = true;
	}
	async setInactivityTimeout(timeoutMs: number): Promise<void> {
		this.timeouts.push(timeoutMs);
	}
	getTcpPort(port: number): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> } {
		this.ports.push(port);
		return this.port;
	}
}

/** A Durable Object context recording accepted sockets and their tags, as hibernation keeps them. */
export class FakeDOContext implements WorkerDOState {
	readonly storage = new FakeDOStorage();
	readonly accepted = new Map<WorkerWebSocket, string[]>();
	/** The container this object runs, when the test gives it one (assigned before constructing the object). */
	container?: WorkerContainerLike;
	/** The name this object is addressed by, as workerd reports it for `getByName` (`runner:<ownerId>`, `live:<ownerId>`); set before constructing the object. */
	id?: { readonly name?: string };

	async blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
		return callback();
	}
	/** Why the object reset itself, each time it did. */
	readonly aborts: (string | undefined)[] = [];
	abort(reason?: string): void {
		this.aborts.push(reason);
	}
	waitUntil(promise: Promise<unknown>): void {
		promise.catch(() => undefined);
	}
	acceptWebSocket(socket: WorkerWebSocket, tags?: string[]): void {
		this.accepted.set(socket, [...(tags ?? [])]);
	}
	getWebSockets(tag?: string): WorkerWebSocket[] {
		return [...this.accepted.keys()].filter((socket) => !tag || (this.accepted.get(socket) ?? []).includes(tag));
	}
	/** What the object asked the runtime to answer by itself, and when the runtime last did for each socket (set by the test). */
	autoResponse: WebSocketRequestResponsePair | undefined;
	readonly answered = new Map<WorkerWebSocket, Date>();
	setWebSocketAutoResponse(pair: WebSocketRequestResponsePair): void {
		this.autoResponse = pair;
	}
	getWebSocketAutoResponseTimestamp(socket: WorkerWebSocket): Date | null {
		return this.answered.get(socket) ?? null;
	}
}

// workerd's global, which Node has no copy of.
Object.assign(globalThis, {
	WebSocketRequestResponsePair: class {
		constructor(
			readonly request: string,
			readonly response: string,
		) {}
	},
});

/** A Durable Object stub recording every fetch made to it, answering with a fixed response. */
export class RecordingStub {
	readonly calls: { url: string; init?: RequestInit }[] = [];
	constructor(private readonly respond: (url: string, init?: RequestInit) => Response = () => new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } })) {}
	async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const effective = init ?? (input instanceof Request ? { method: input.method, headers: input.headers } : undefined);
		this.calls.push({ url, init: effective });
		return this.respond(url, effective);
	}
}

/** A namespace whose every name resolves to one recording stub, recording the names it was addressed by (the shard keys). */
export class RecordingNamespace implements WorkerDONamespace {
	readonly names: string[] = [];
	constructor(readonly stub: RecordingStub) {}
	getByName(name: string): WorkerDOStub {
		this.names.push(name);
		return this.stub as unknown as WorkerDOStub;
	}
	get(): WorkerDOStub {
		return this.stub as unknown as WorkerDOStub;
	}
}

/** The server end of a Durable Object WebSocket upgrade, as the sandboxd transport adapts it: accepts, records sends, and emits what the test hands it. */
export class FakeSandboxdSocket {
	accepted = false;
	closed = false;
	readonly sent: string[] = [];
	/** Called with every frame the client sends, so a test can answer as sandboxd would. */
	onSend: ((data: string) => void) | undefined;
	#listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();

	accept(): void {
		this.accepted = true;
	}
	send(data: string | ArrayBuffer | Uint8Array): void {
		const text = String(data);
		this.sent.push(text);
		this.onSend?.(text);
	}
	close(): void {
		this.closed = true;
		this.emit("close", {});
	}
	addEventListener(type: string, callback: (event: { data?: unknown }) => void): void {
		const list = this.#listeners.get(type) ?? [];
		list.push(callback);
		this.#listeners.set(type, list);
	}
	emit(type: string, event: { data?: unknown }): void {
		for (const callback of this.#listeners.get(type) ?? []) callback(event);
	}
	/** Sends one JSON frame to the client, as sandboxd would. */
	reply(frame: Record<string, unknown>): void {
		this.emit("message", { data: JSON.stringify(frame) });
	}
}

/** The `SANDBOXD` binding as a fake namespace: shard names and fetches recorded, upgrades answered with a fresh fake socket. */
export class FakeSandboxdNamespace {
	readonly names: string[] = [];
	readonly calls: { name: string; url: string; init?: RequestInit }[] = [];
	readonly sockets: FakeSandboxdSocket[] = [];
	/** The status upgrade fetches answer with; anything but 101 carries no socket. */
	upgradeStatus = 101;
	/** When set, upgrade fetches reject instead of answering. */
	failUpgrade = false;
	/** Called with each new socket, so a test can script sandboxd's replies. */
	onSocket: ((socket: FakeSandboxdSocket) => void) | undefined;
	/** Answers non-upgrade fetches (`/healthz`, `/status` through `httpFetch`); defaults to 200 ok. */
	httpResponder: ((url: string, init?: RequestInit) => Response) | undefined;

	getByName(name: string): WorkerDOStub {
		this.names.push(name);
		return {
			fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				this.calls.push({ name, url, init });
				const headers = init?.headers as Record<string, string> | undefined;
				if (headers?.["Upgrade"] !== "websocket") return this.httpResponder?.(url, init) ?? new Response("ok");
				if (this.failUpgrade) throw new Error("the Durable Object is unreachable");
				if (this.upgradeStatus !== 101) return { status: this.upgradeStatus } as unknown as Response;
				const socket = new FakeSandboxdSocket();
				this.sockets.push(socket);
				this.onSocket?.(socket);
				return { status: 101, webSocket: socket } as unknown as Response;
			},
		};
	}
	get(): WorkerDOStub {
		return this.getByName("sandboxd");
	}
}

/** An execution context recording what was promised to outlive the response. */
export class FakeExecutionContext implements WorkerExecutionContext {
	readonly waited: Promise<unknown>[] = [];
	waitUntil(promise: Promise<unknown>): void {
		this.waited.push(promise);
	}
	passThroughOnException(): void {}
}
