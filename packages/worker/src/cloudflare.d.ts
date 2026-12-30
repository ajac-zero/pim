// The few Cloudflare Workers names this package uses, declared by hand as
// `packages/coding/ambient.d.ts` does for its Durable Object storage: the packages
// typecheck without a runtime's generated type definitions, and the same code compiles
// under Node's types in tests. Wrangler supplies the real values at runtime in workerd;
// the shapes here are only the parts of them Pim reads.

/** One Durable Object instance's stub as this package calls it: a fetch to the object, or an RPC method by name. */
interface WorkerDOStub {
	fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
	[key: string]: unknown;
}

/** A Durable Object namespace binding (`LIVE_RELAY`, `MAINTENANCE`, `RUNNER`, `SANDBOXD`). */
interface WorkerDONamespace {
	getByName(name: string): WorkerDOStub;
	get(id: unknown): WorkerDOStub;
}

/** An R2 object's metadata, as `head` and `list` report it. */
interface R2ObjectLike {
	readonly key: string;
	readonly size: number;
	/** The MD5 of the bytes as bare hex, where S3 reports it quoted. `R2ObjectStore` quotes it to match. */
	readonly etag: string;
	readonly httpMetadata?: { readonly contentType?: string };
}

/** An R2 object read back with its bytes. */
interface R2ObjectBodyLike extends R2ObjectLike {
	readonly body: ReadableStream<Uint8Array> | null;
	text(): Promise<string>;
	arrayBuffer(): Promise<ArrayBuffer>;
}

/** The slice of an `R2Bucket` binding `R2ObjectStore` uses. */
interface R2BucketLike {
	put(key: string, value: ArrayBuffer | Uint8Array | string, options?: { httpMetadata?: { contentType?: string } }): Promise<R2ObjectLike>;
	get(key: string, options?: { range?: { offset: number; length?: number } | { suffix: number } }): Promise<R2ObjectBodyLike | null>;
	head(key: string): Promise<R2ObjectLike | null>;
	delete(key: string): Promise<void>;
	list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{ objects: R2ObjectLike[]; truncated: boolean; cursor?: string }>;
}

/** A Hyperdrive binding: a Postgres connection string that reaches the database through Cloudflare. */
interface HyperdriveLike {
	readonly connectionString: string;
}

/** What workerd hands a request handler beyond the fetch itself. */
interface WorkerExecutionContext {
	waitUntil(promise: Promise<unknown>): void;
	passThroughOnException(): void;
}

/** A WebSocket server end inside a Durable Object, as hibernation keeps it. */
interface WorkerWebSocket {
	send(data: string | ArrayBuffer | Uint8Array): void;
	close(code?: number, reason?: string): void;
	readonly readyState: number;
	readonly bufferedAmount?: number;
	addEventListener(type: string, callback: (event: { data?: unknown; code?: number; reason?: string }) => void): void;
	/** Keeps a small value with the socket across hibernation; absent on the fakes of tests that do not use it. */
	serializeAttachment?(value: unknown): void;
	deserializeAttachment?(): unknown;
}

/** A Durable Object's storage: key-value pairs and the one exact-deadline alarm. */
interface WorkerDOStorage {
	get<T>(key: string): Promise<T | undefined>;
	put(key: string, value: unknown): Promise<void>;
	delete(key: string): Promise<boolean>;
	setAlarm(scheduledTime: number): Promise<void>;
	getAlarm(): Promise<number | null>;
	deleteAlarm(): Promise<void>;
	/** Drops everything the object stores, its SQLite database included. An armed alarm stays. */
	deleteAll(): Promise<void>;
	/** Resolves once what was written has reached the disk. */
	sync(): Promise<void>;
	list(options?: { prefix?: string }): Promise<Map<string, unknown>>;
}

/** How a container is started: its image, size class and whether it may reach the internet. */
interface WorkerContainerStartOptions {
	readonly image?: string;
	readonly instance?: string;
	readonly enableInternet?: boolean;
}

/** The slice of workerd's native `ctx.container` (Cloudflare Containers) `SandboxdContainerDO` uses. */
interface WorkerContainerLike {
	readonly running: boolean;
	readonly images: { readonly base: string };
	start(options?: WorkerContainerStartOptions): Promise<void>;
	setInactivityTimeout(timeoutMs: number): Promise<void>;
	getTcpPort(port: number): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
}

/** A Durable Object's runtime context: its storage, and hibernating WebSocket acceptance. */
interface WorkerDOState {
	readonly storage: WorkerDOStorage;
	/** The container this object runs, when the class is deployed with one (Cloudflare Containers); absent in tests and for plain objects. */
	readonly container?: WorkerContainerLike;
	/** The object's id: `name` is the name it was addressed by (`getByName`), the per-owner shard key (`runner:<ownerId>`, `live:<ownerId>`); absent or nameless for objects addressed otherwise. */
	readonly id?: { readonly name?: string };
	/** Resets the object: what it has under way ends, and its storage and alarm stay. */
	abort(reason?: string): void;
	/** Keeps the object's isolate working on a promise nobody waits for. */
	waitUntil(promise: Promise<unknown>): void;
	/** Holds the object until the promise settles; how the object loads its state before serving. */
	blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
	/** Accepts the socket for hibernation: the object may sleep while it stays open, at no compute cost. */
	acceptWebSocket(socket: WorkerWebSocket, tags?: string[]): void;
	getWebSockets(tag?: string): WorkerWebSocket[];
	/** Has the runtime answer this exact message on any of the object's sockets, without waking it. */
	setWebSocketAutoResponse(pair: WebSocketRequestResponsePair): void;
	/** When the runtime last did that for `socket`, or null if it never has. */
	getWebSocketAutoResponseTimestamp(socket: WorkerWebSocket): Date | null;
}

declare class WebSocketRequestResponsePair {
	constructor(request: string, response: string);
	readonly request: string;
	readonly response: string;
}

declare module "cloudflare:workers" {
	/** The Durable Object base class workerd provides; subclasses override `fetch` and the `webSocket*` handlers. */
	export class DurableObject<Env = unknown> {
		protected readonly ctx: WorkerDOState;
		protected readonly env: Env;
		constructor(ctx: WorkerDOState, env: Env);
	}
}

/** A WebSocket pair from workerd: the client end goes back in the 101 response, the server end is accepted by the object. */
declare class WebSocketPair {
	readonly 0: WorkerWebSocket;
	readonly 1: WorkerWebSocket;
}

/** Bundler module for a `.wasm` file Wrangler compiles ahead of time (`CompiledWasm`); the value is a compiled `WebAssembly.Module`. */
declare module "*.wasm" {
	const compiled: object;
	export default compiled;
}
