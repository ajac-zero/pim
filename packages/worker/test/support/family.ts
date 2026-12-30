/**
 * The stand-ins the conversation family's workerd test runs against: a model whose streamed answers the test writes chunk by chunk, an external service that records
 * what reaches it, and a TCP proxy in front of PostgreSQL that counts statements and can be cut. None of them is production evidence about a provider or a network.
 */
import { connect, createServer, type Socket } from "node:net";
import { Response, WebSocketPair } from "miniflare";

/** One model request that answers as the test says. */
export class Turn {
	#controller!: ReadableStreamDefaultController<Uint8Array>;
	#done = false;
	readonly stream: ReadableStream<Uint8Array>;

	constructor(
		readonly lastUser: string,
		readonly toolResult: string | undefined,
		/** The words of every message the request held, oldest first: what the model was given to go on. */
		readonly history = "",
	) {
		this.stream = new ReadableStream<Uint8Array>({ start: (controller) => void (this.#controller = controller) });
	}

	#send(data: unknown): void {
		if (this.#done) return;
		try {
			this.#controller.enqueue(new TextEncoder().encode(`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`));
		} catch {
			// The request was dropped: the run was stopped, or the object that asked is gone.
			this.#done = true;
		}
	}

	#chunk(delta: unknown, finish: string | null = null, tokens = 10): void {
		this.#send({ id: "c1", object: "chat.completion.chunk", created: 0, model: "stand-in", choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: tokens, completion_tokens: 5, total_tokens: tokens + 5 } } : {}) });
	}

	write(content: string): void {
		this.#chunk({ role: "assistant", content });
	}

	think(thought: string): void {
		this.#chunk({ role: "assistant", reasoning_content: thought });
	}

	call(name: string, args: unknown): void {
		this.#chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }] });
		this.#end("tool_calls");
	}

	/** `tokens` is what the provider says the request held. */
	finish(content = "", tokens = 10): void {
		if (content) this.write(content);
		this.#end("stop", tokens);
	}

	#end(reason: string, tokens?: number): void {
		this.#chunk({}, reason, tokens);
		this.#send("[DONE]");
		if (this.#done) return;
		this.#done = true;
		this.#controller.close();
	}
}

const textOf = (message: { content?: string | { text?: string }[] } | undefined) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => part.text ?? "").join(""));

export class StandInModel {
	/** Every request of a chat's agent, in order; the test answers them. */
	readonly turns: Turn[] = [];
	/** The next request of a chat's agent is refused with this status, as a provider refuses a request it cannot take. */
	refuseNext: number | undefined;
	/** The last message of each request refused. */
	readonly refused: string[] = [];
	/** When set, it answers each such request itself, as soon as it arrives, instead of the request joining `turns`. */
	onTurn: ((turn: Turn) => void) | undefined;

	async handle(request: { json(): Promise<unknown> }): Promise<Response> {
		const body = (await request.json()) as { tools?: unknown[]; messages: { role: string; content?: string | { text?: string }[] }[] };
		const lastUser = body.messages.findLastIndex((message) => message.role === "user");
		const tool = body.messages.slice(lastUser + 1).findLast((message) => message.role === "tool");
		// What a host adds about the prompt follows the person's words as a message of its own, so the run of them is taken together.
		let first = lastUser;
		while (first > 0 && body.messages[first - 1]!.role === "user") first--;
		const turn = new Turn(body.messages.slice(first, lastUser + 1).map(textOf).join("\n"), tool === undefined ? undefined : textOf(tool), body.messages.filter((message) => message.role !== "system").map(textOf).join("\n"));
		// A utility model's side job (a progress line) has no tools and is answered at once.
		if (body.tools?.length && this.refuseNext !== undefined) {
			const status = this.refuseNext;
			this.refuseNext = undefined;
			this.refused.push(turn.lastUser);
			return new Response(JSON.stringify({ error: { message: "stand-in refusal", type: "invalid_request_error" } }), { status, headers: { "content-type": "application/json" } });
		}
		if (!body.tools?.length) turn.finish("ok");
		else if (this.onTurn) this.onTurn(turn);
		else this.turns.push(turn);
		return new Response(turn.stream as never, { headers: { "content-type": "text/event-stream" } });
	}
}

/** An external service: every request that reaches it is kept. A path ending `/ok` is answered, one ending `/held` once `release` is called, and any other never. */
export class StandInService {
	readonly requests: { method: string; key: string | null; body: string }[] = [];
	/** Told of each request before anything answers it: where a test counts effects in a store that outlives whatever is under test. */
	ledger: ((key: string | null, body: string) => Promise<unknown>) | undefined;
	#held: (() => void)[] = [];

	release(): void {
		for (const answer of this.#held.splice(0)) answer();
	}

	async handle(request: { url: string; method: string; headers: { get(name: string): string | null }; text(): Promise<string> }): Promise<Response> {
		const key = request.headers.get("idempotency-key");
		const body = await request.text();
		this.requests.push({ method: request.method, key, body });
		await this.ledger?.(key, body);
		if (new URL(request.url).pathname.endsWith("/held")) return new Promise<Response>((resolve) => this.#held.push(() => resolve(new Response("charged"))));
		if (new URL(request.url).pathname.endsWith("/ok")) return new Response("charged");
		// Never answers: the effect happened and its outcome is unknown to the caller, as when the caller dies.
		return new Promise<Response>(() => {});
	}
}

/** A WebSocket the Worker opens (to the sandboxd stand-in), carried from Miniflare's outbound hook to Node. */
export async function proxySocket(url: string): Promise<Response> {
	const upstream = new WebSocket(url.replace(/^http/, "ws"));
	const [client, server] = Object.values(new WebSocketPair());
	server!.accept();
	upstream.addEventListener("message", (event) => server!.send(event.data as string));
	upstream.addEventListener("close", () => server!.close());
	await new Promise((resolve, reject) => {
		upstream.addEventListener("open", resolve, { once: true });
		upstream.addEventListener("error", reject, { once: true });
	});
	server!.addEventListener("message", (event) => upstream.send(event.data as string));
	server!.addEventListener("close", () => upstream.close());
	return new Response(null, { status: 101, webSocket: client });
}

/**
 * The built Worker with a few things added for the test. The index, the search queue and the families' reads can be made to fail (`/__fault`), a Runner shard can lose
 * its wakes or hang as it starts its Runner (`wakeLost`, `runnerHang`: with `stall`, it then gives up on a stuck drain in seconds), and one family can be told to never answer
 * what is delivered to it (`familyHang`, by partition):
 * the real index then refuses every call, the real queue's deliveries are dropped unread, and a family answers no read of its chats. The family object can be told to lose the confirmation of its next submission's commit: the write reaches
 * SQLite and the real `sync()` runs, then `sync()` rejects, so the object cannot know it landed (workerd itself gives no way to fail a `sync()`). It can also be told to
 * confirm its next commit late, which holds up whatever that commit is part of, such as stopping a run. And it says so
 * when it arms an alarm that is not strictly in the future. A restart of the runtime clears every fault.
 */
export const LOSSY_ENTRY = `
import * as built from "./index.js";
export * from "./index.js";
const faults = { indexDown: false, queueLost: false, familyDown: false };
const wake = built.RunnerDO.prototype.fetch;
built.RunnerDO.prototype.fetch = async function (request) {
	if (faults.wakeLost && new URL(request.url).pathname === "/wake") return new Response("lost", { status: 503 });
	return wake.call(this, request);
};
const createRunner = built.RunnerDO.prototype.createRunner;
built.RunnerDO.prototype.createRunner = function () {
	if (!faults.runnerHang) return createRunner.call(this);
	if (faults.runnerHang === "stall") this.stallMs = 3000;
	faults.runnerHang = false;
	return new Promise(() => {});
};
export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		if (url.pathname !== "/__fault") return built.default.fetch(request, env, ctx);
		const on = url.searchParams.get("on");
		faults[url.searchParams.get("name")] = on === "1" ? true : on === "0" ? false : on;
		return new Response("ok");
	},
	async queue(batch, env) {
		if (faults.queueLost) return batch.ackAll();
		return built.default.queue(batch, env);
	},
};
const up = (method) => async function (...args) {
	if (faults.indexDown) throw new Error("injected: index down");
	return built.UserIndexDO.prototype[method].apply(this, args);
};
export class UserIndexDO extends built.UserIndexDO {}
for (const method of ["apply", "search", "familyStatuses", "reportFamily", "beginRebuild"]) UserIndexDO.prototype[method] = up(method);
for (const method of ["page", "snapshot", "liveBounds", "liveRead", "liveResolve", "entries"]) {
	const read = built.ConversationFamilyDO.prototype[method];
	built.ConversationFamilyDO.prototype[method] = async function (...args) {
		if (faults.familyDown) throw new Error("injected: family down");
		return read.apply(this, args);
	};
}
const deliver = built.ConversationFamilyDO.prototype.deliver;
built.ConversationFamilyDO.prototype.deliver = async function (scope, command) {
	if (faults.familyHang === scope.partitionId) return new Promise(() => {});
	return deliver.call(this, scope, command);
};
export class ConversationFamilyDO extends built.ConversationFamilyDO {
	constructor(ctx, env) {
		super(ctx, env);
		const storage = ctx.storage;
		const sync = storage.sync.bind(storage);
		const setAlarm = storage.setAlarm.bind(storage);
		storage.setAlarm = (at, options) => {
			if (at <= Date.now()) console.log("alarm not in the future");
			return setAlarm(at, options);
		};
		storage.sync = async () => {
			await sync();
			const late = this.late;
			this.late = 0;
			if (late) await new Promise((resolve) => setTimeout(resolve, late));
			// Two, because the commit's own confirmation and the announcement of its events both wait on sync.
			if (this.lose && this.submissions() > this.lose.after && this.lose.left-- > 0) throw new Error("injected: sync failed");
		};
	}
	submissions() {
		return this.ctx.storage.sql.exec("SELECT count(*) AS n FROM pim_rt_submissions").one().n;
	}
	confirmNextLate(scope, ms) {
		this.late = ms;
		return { ok: true };
	}
	loseNextSubmissionConfirm() {
		this.lose = { after: this.submissions(), left: 2 };
		return { ok: true };
	}
}
`;

export class PostgresProxy {
	/** Statements sent: simple queries and executions of prepared ones, transaction control included. */
	statements = 0;
	connections = 0;
	/** Transactions committed, and statements that write rows. */
	commits = 0;
	writes = 0;
	/** How long each runtime commit (the transaction that stores a commit receipt) took, from its BEGIN to PostgreSQL's answer to COMMIT. */
	runtimeCommitMs: number[] = [];
	/** Holds everything sent to PostgreSQL back by this long, to stand for a network away from the database. */
	delayMs = 0;
	/**
	 * What becomes of the COMMIT of the next transaction that hands a family over: `drop` never sends it, `swallow` sends it and loses the answer, `delay` keeps it, and the
	 * connection to PostgreSQL with it even once the Worker has gone, until `release`.
	 */
	handover: "drop" | "swallow" | "delay" | undefined;
	/** Set once such a COMMIT was met. */
	met = false;
	release: () => void = () => {};
	/** While set, a prepared statement that names this table is sent on naming one that does not exist, so PostgreSQL refuses it. */
	failOn: string | undefined;
	#down = false;
	#sockets = new Set<Socket>();
	#server = createServer((client) => this.#serve(client));
	#target: URL;
	port = 0;

	constructor(target: string) {
		this.#target = new URL(target);
	}

	async start(): Promise<string> {
		await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
		this.port = (this.#server.address() as { port: number }).port;
		const url = new URL(this.#target);
		url.hostname = "127.0.0.1";
		url.port = String(this.port);
		return url.toString();
	}

	/** Make PostgreSQL unreachable, or reachable again. */
	down(value: boolean): void {
		this.#down = value;
		if (value) for (const socket of this.#sockets) socket.destroy();
	}

	#serve(client: Socket): void {
		if (this.#down) return void client.destroy();
		this.connections++;
		const server = connect(Number(this.#target.port || 5432), this.#target.hostname);
		this.#sockets.add(client).add(server);
		client.setNoDelay(true);
		server.setNoDelay(true);
		let buffer = Buffer.alloc(0);
		let started = false;
		/** The transaction open on this connection, and the one whose COMMIT PostgreSQL has yet to answer. */
		let open: { at: number; runtime: boolean } | undefined;
		let committing: { at: number; runtime: boolean } | undefined;
		/** Whether the open transaction hands a family over, and what was done with its COMMIT. */
		let handing = false;
		let cut: PostgresProxy["handover"];
		const forward = (data: Buffer) => void (this.delayMs > 0 ? setTimeout(() => server.writable && server.write(data), this.delayMs) : server.write(data));
		client.on("data", (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			const whole: Buffer[] = [];
			for (;;) {
				// The startup message has no type byte; every later one is a type and a length.
				const head = started ? 1 : 0;
				if (buffer.length < head + 4) break;
				const length = head + buffer.readUInt32BE(head);
				if (buffer.length < length) break;
				const message = buffer.subarray(0, length);
				buffer = buffer.subarray(length);
				const type = started ? String.fromCharCode(message[0]!) : "";
				started = true;
				if (type === "Q" || type === "E") this.statements++;
				if (type === "Q" || type === "P") {
					// A simple query is its text; a parse names its statement first.
					const from = type === "Q" ? 5 : message.indexOf(0, 5) + 1;
					const text = message.toString("utf8", from, message.indexOf(0, from));
					if (/^\s*(insert|update|delete)\b/i.test(text) || /^\s*with\b[\s\S]*\)\s*(insert|update|delete)\b/i.test(text)) this.writes++;
					if (text.includes("INSERT INTO pim_runtime.family_evacuations")) handing = true;
					if (handing && this.handover && /^\s*commit\b/i.test(text)) {
						cut = this.handover;
						this.handover = undefined;
						this.met = true;
						handing = false;
						if (cut === "delay") this.release = () => void server.write(Buffer.from(message));
						if (cut !== "swallow") continue;
					}
					if (/^\s*(begin|rollback)\b/i.test(text)) handing = false;
					if (/^\s*begin\b/i.test(text)) open = { at: performance.now(), runtime: false };
					else if (open && /insert into pim_runtime\.commit_receipts/i.test(text)) open.runtime = true;
					else if (/^\s*commit\b/i.test(text)) {
						this.commits++;
						committing = open;
						open = undefined;
					}
				}
				// The same length, so the message stays well formed.
				const at = type === "P" && this.failOn ? message.indexOf(this.failOn) : -1;
				if (at >= 0) message.write("zz", at);
				whole.push(message);
			}
			// Sent on together, as they arrived, so the proxy adds no stalls of its own.
			if (whole.length > 0) forward(Buffer.concat(whole));
		});
		server.on("data", (chunk) => {
			// Nothing else is sent on a connection until its COMMIT is answered, so this is the answer.
			if (committing?.runtime) this.runtimeCommitMs.push(performance.now() - committing.at);
			committing = undefined;
			if (cut === "delay") return void server.end();
			if (cut !== "swallow") client.write(chunk);
		});
		for (const socket of [client, server]) {
			socket.on("error", () => {});
			socket.on("close", () => {
				client.destroy();
				this.#sockets.delete(socket);
				// A COMMIT still to be sent keeps its connection to PostgreSQL, as one still on its way would.
				if (cut === "delay" && socket === client) return;
				server.destroy();
			});
		}
	}

	async stop(): Promise<void> {
		this.down(true);
		await new Promise((resolve) => this.#server.close(resolve));
	}
}
