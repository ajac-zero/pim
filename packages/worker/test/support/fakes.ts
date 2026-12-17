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

/** A Durable Object context recording accepted sockets and their tags, as hibernation keeps them. */
export class FakeDOContext implements WorkerDOState {
	readonly storage = new FakeDOStorage();
	readonly accepted = new Map<WorkerWebSocket, string[]>();
	/** The name this object is addressed by, as workerd reports it for `getByName` (`runner:<ownerId>`, `live:<ownerId>`); set before constructing the object. */
	id?: { readonly name?: string };

	async blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
		return callback();
	}
	acceptWebSocket(socket: WorkerWebSocket, tags?: string[]): void {
		this.accepted.set(socket, [...(tags ?? [])]);
	}
	getWebSockets(tag?: string): WorkerWebSocket[] {
		return [...this.accepted.keys()].filter((socket) => !tag || (this.accepted.get(socket) ?? []).includes(tag));
	}
}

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

/** An execution context recording what was promised to outlive the response. */
export class FakeExecutionContext implements WorkerExecutionContext {
	readonly waited: Promise<unknown>[] = [];
	waitUntil(promise: Promise<unknown>): void {
		this.waited.push(promise);
	}
	passThroughOnException(): void {}
}
