import { afterEach, describe, expect, it, vi } from "vitest";
import {
	SandboxdClient,
	sandboxdClientOfEnv,
	sandboxdConfigured,
	sandboxdDoSocketFactory,
	sandboxdShardName,
} from "@pim/server/codemode/sandboxd-client";
import { FakeSandboxdNamespace, FakeSandboxdSocket } from "./support/fakes.ts";

/** Scripts a fake socket to answer client request frames with one fixed result, as sandboxd would. */
function answerRequests(socket: FakeSandboxdSocket, result: unknown): void {
	socket.onSend = (data) => {
		const frame = JSON.parse(data) as { type?: string; id?: string };
		if (frame.type === "request") socket.reply({ type: "response", id: frame.id, ok: true, result });
	};
}

/** A stand-in global WebSocket recording the URL it was dialed with, opening on a microtask. */
class FakeGlobalWebSocket {
	static dialed: string[] = [];
	#listeners = new Map<string, (() => void)[]>();
	constructor(url: string) {
		FakeGlobalWebSocket.dialed.push(url);
		queueMicrotask(() => this.#fire("open"));
	}
	addEventListener(type: string, listener: () => void): void {
		const list = this.#listeners.get(type) ?? [];
		list.push(listener);
		this.#listeners.set(type, list);
	}
	send(): void {}
	close(): void {
		this.#fire("close");
	}
	#fire(type: string): void {
		for (const listener of this.#listeners.get(type) ?? []) listener();
	}
}

afterEach(() => {
	vi.unstubAllGlobals();
	FakeGlobalWebSocket.dialed = [];
});

describe("sandboxd over the SANDBOXD binding", () => {
	it("round-trips a request through the owner's shard, upgrading http://sandboxd/v1/ws", async () => {
		const namespace = new FakeSandboxdNamespace();
		namespace.onSocket = (socket) =>
			answerRequests(socket, { sessionId: "repl-1", heapBytes: 1024, turns: 2, live: true, idleMs: 5, buildHash: "build-1" });
		const client = sandboxdClientOfEnv({ SANDBOXD: namespace }, "owner-1");

		const info = await client.sessionInfo("repl-1");

		expect(info).toMatchObject({ sessionId: "repl-1", live: true, turns: 2 });
		expect(namespace.names).toEqual(["sandboxd:owner-1"]);
		expect(namespace.calls).toHaveLength(1);
		expect(namespace.calls[0]!.url).toBe("http://sandboxd/v1/ws");
		expect((namespace.calls[0]!.init?.headers as Record<string, string>)["Upgrade"]).toBe("websocket");
		expect(namespace.sockets[0]!.accepted).toBe(true);
		await client.close();
		expect(namespace.sockets[0]!.closed).toBe(true);
	});

	it("carries the secret on the upgrade URL when one is configured", async () => {
		const namespace = new FakeSandboxdNamespace();
		namespace.onSocket = (socket) => answerRequests(socket, {});
		const client = sandboxdClientOfEnv({ SANDBOXD: namespace, PIM_SANDBOXD_SECRET: "s3cret" }, "owner-1");

		await client.connect();

		expect(namespace.calls[0]!.url).toBe("http://sandboxd/v1/ws?secret=s3cret");
		await client.close();
	});

	it("serves healthz() and status() through the same shard's fetch", async () => {
		const namespace = new FakeSandboxdNamespace();
		namespace.httpResponder = (url) =>
			url.endsWith("/status")
				? new Response(
						JSON.stringify({
							activeSessions: 1,
							liveSessions: 1,
							activeExecutions: 0,
							totalHeapBytes: 1024,
							uptimeSecs: 9,
							buildHash: "build-1",
							psychoscriptRev: "rev-1",
						}),
						{ headers: { "content-type": "application/json" } },
					)
				: new Response("ok");
		const client = sandboxdClientOfEnv({ SANDBOXD: namespace, PIM_SANDBOXD_SECRET: "s3cret" }, "owner-1");

		expect(await client.healthz()).toBe(true);
		expect(await client.status()).toMatchObject({ buildHash: "build-1", activeSessions: 1 });
		expect(namespace.calls.map((call) => call.url)).toEqual(["http://sandboxd/healthz", "http://sandboxd/status"]);
		expect((namespace.calls[1]!.init?.headers as Record<string, string>)["Authorization"]).toBe("Bearer s3cret");
		expect(namespace.names).toEqual(["sandboxd:owner-1", "sandboxd:owner-1"]);
	});

	it("a non-101 upgrade answer fails the connection as a transport error", async () => {
		const namespace = new FakeSandboxdNamespace();
		namespace.upgradeStatus = 502;
		const client = sandboxdClientOfEnv({ SANDBOXD: namespace }, "owner-1");

		await expect(client.connect()).rejects.toThrow(/Failed to connect to sandboxd/);
	});

	it("a failed upgrade fetch fails the connection as a transport error", async () => {
		const namespace = new FakeSandboxdNamespace();
		namespace.failUpgrade = true;
		const client = sandboxdClientOfEnv({ SANDBOXD: namespace }, "owner-1");

		await expect(client.connect()).rejects.toThrow(/Failed to connect to sandboxd/);
	});

	it("sends made before the upgrade lands are queued and flushed on open", async () => {
		let resolveFetch!: (response: Response) => void;
		const pending = new Promise<Response>((resolve) => {
			resolveFetch = resolve;
		});
		const namespace = { getByName: () => ({ fetch: () => pending }) };
		const socket = sandboxdDoSocketFactory(namespace, "sandboxd:owner-1")("http://sandboxd/v1/ws");
		const events: string[] = [];
		socket.addEventListener("open", () => events.push("open"));
		socket.addEventListener("message", (event) => events.push(String(event.data)));
		socket.send("early");

		const underlying = new FakeSandboxdSocket();
		resolveFetch({ status: 101, webSocket: underlying } as unknown as Response);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(underlying.accepted).toBe(true);
		expect(underlying.sent).toEqual(["early"]);
		expect(events).toEqual(["open"]);
		underlying.emit("message", { data: "hello" });
		expect(events).toEqual(["open", "hello"]);
		socket.close();
		expect(underlying.closed).toBe(true);
	});

	it("PIM_SANDBOXD_URL wins over the binding, dialing the global WebSocket", async () => {
		vi.stubGlobal("WebSocket", FakeGlobalWebSocket);
		const namespace = new FakeSandboxdNamespace();
		const client = sandboxdClientOfEnv({ PIM_SANDBOXD_URL: "ws://sandboxd.test:8080", SANDBOXD: namespace }, "owner-1");

		await client.connect();

		expect(FakeGlobalWebSocket.dialed).toEqual(["ws://sandboxd.test:8080/v1/ws"]);
		expect(namespace.calls).toEqual([]);
		await client.close();
	});

	it("neither configured: not configured, and building a client says so", () => {
		expect(sandboxdConfigured({})).toBe(false);
		expect(sandboxdConfigured({ SANDBOXD: new FakeSandboxdNamespace() })).toBe(true);
		expect(sandboxdConfigured({ PIM_SANDBOXD_URL: "ws://sandboxd.test:8080" })).toBe(true);
		expect(() => sandboxdClientOfEnv({})).toThrow(/sandboxd is not configured/);
		expect(sandboxdShardName("owner-1")).toBe("sandboxd:owner-1");
		expect(sandboxdShardName()).toBe("sandboxd");
		expect(new SandboxdClient({ url: "http://sandboxd" })).toBeInstanceOf(SandboxdClient);
	});
});
