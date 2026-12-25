import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
	computerBridge,
	injectComputerBridge,
	staticCsp,
	computerAppRoutes,
} from "../src/routes/computer-apps.ts";
describe("Computer app iframe boundary", () => {
	it("keeps the doctype and restricts scripts and assets to the scoped computer route", () => {
		const html =
			"<!doctype html><html><head><title>App</title></head><body>Hi</body></html>";
		const result = injectComputerBridge(html);
		expect(result.startsWith("<!doctype html>")).toBe(true);
		expect(result.indexOf("window.pim")).toBeGreaterThan(
			result.indexOf("<head>"),
		);
		const csp = staticCsp(
			"https://pim.test/api/computer-app-assets/owner/id/digest/token/",
		);
		expect(csp).toContain("sandbox allow-scripts;");
		// Only in-memory sources: no scheme, host or wildcard that would let the page reach a server.
		const connect = csp.split("; ").find((d) => d.startsWith("connect-src "));
		expect(connect).toBe("connect-src blob: data:");
		expect(csp).toContain("form-action 'none'");
		expect(csp).not.toContain("allow-same-origin");
	});
	it("accepts replies only from the parent, preserves typed conflicts, and cleans watches on unsubscribe and unload", async () => {
		const listeners = new Map<string, (e: any) => void>();
		const parent = { postMessage: vi.fn() };
		const intervals = new Map<number, () => void>();
		let next = 0;
		const window: any = {};
		runInNewContext(computerBridge.slice(8, -9), {
			window,
			parent,
			addEventListener: (name: string, fn: any) => listeners.set(name, fn),
			setTimeout: () => ++next,
			clearTimeout: vi.fn(),
			setInterval: (fn: () => void) => {
				const n = ++next;
				intervals.set(n, fn);
				return n;
			},
			clearInterval: (n: number) => intervals.delete(n),
		});
		const promise = window.pim.files.write({
			path: "/workspace/docs/a.md",
			text: "draft",
			expectedRevision: "old",
		});
		const first = parent.postMessage.mock.calls[0]![0];
		let done = false;
		promise.catch(() => {
			done = true;
		});
		listeners.get("message")!({
			source: {},
			data: {
				type: "pim:files:reply",
				id: first.id,
				value: { revision: "forged" },
			},
		});
		await Promise.resolve();
		expect(done).toBe(false);
		listeners.get("message")!({
			source: parent,
			data: {
				type: "pim:files:reply",
				id: first.id,
				error: { code: "conflict", message: "Document changed" },
			},
		});
		await expect(promise).rejects.toMatchObject({
			code: "conflict",
			message: "Document changed",
		});
		const callback = vi.fn();
		const stop = await window.pim.files.watch(
			{ path: "/workspace/docs/a.md" },
			callback,
		);
		expect(intervals.size).toBe(1);
		const read = parent.postMessage.mock.calls.at(-1)![0];
		listeners.get("message")!({
			source: parent,
			data: { type: "pim:files:reply", id: read.id, value: { revision: "r1" } },
		});
		await Promise.resolve();
		expect(callback).toHaveBeenCalledWith({
			path: "/workspace/docs/a.md",
			revision: "r1",
		});
		stop();
		expect(intervals.size).toBe(0);
		await window.pim.files.watch({ path: "/workspace/docs/a.md" }, callback);
		listeners.get("pagehide")!({});
		expect(intervals.size).toBe(0);
		await Promise.resolve();
	});
	it("lets the page add to the chat beside it: a draft unless it says send, answered only by the parent's chat reply", async () => {
		const listeners = new Map<string, (e: any) => void>();
		const parent = { postMessage: vi.fn() };
		const window: any = {};
		runInNewContext(computerBridge.slice(8, -9), {
			window,
			parent,
			addEventListener: (name: string, fn: any) => listeners.set(name, fn),
			setTimeout: () => 1,
			clearTimeout: vi.fn(),
			setInterval: () => 1,
			clearInterval: vi.fn(),
		});
		const args = { text: "hi", attachments: [{ name: "a.txt", mime: "text/plain", data: "x" }] };
		const draft = window.pim.chat.compose(args);
		const sent = window.pim.chat.compose({ ...args, send: true });
		const [first, second] = parent.postMessage.mock.calls.map(([message]) => message);
		expect(first).toMatchObject({ type: "pim:chat:call", op: "compose", args });
		expect(second).toMatchObject({ type: "pim:chat:call", op: "send", args: { text: "hi", send: true } });
		const reply = (source: unknown, type: string, id: number, body: object) => listeners.get("message")!({ source, data: { type, id, ...body } });
		// Not from the parent, or a files reply for a chat call's id, answers nothing.
		reply({}, "pim:chat:reply", first.id, { value: { delivered: "sent" } });
		reply(parent, "pim:files:reply", first.id, { value: { revision: "r" } });
		reply(parent, "pim:chat:reply", first.id, { value: { delivered: "draft" } });
		reply(parent, "pim:chat:reply", second.id, { error: { code: "no_chat", message: "Not beside a chat" } });
		await expect(draft).resolves.toEqual({ delivered: "draft" });
		await expect(sent).rejects.toMatchObject({ code: "no_chat", message: "Not beside a chat" });
		// Nothing to send is refused without bothering the parent.
		await expect(window.pim.chat.compose()).rejects.toMatchObject({ code: "invalid" });
		expect(parent.postMessage).toHaveBeenCalledTimes(2);
	});
	it("never treats arbitrary private-network URLs as static asset sources", () => {
		expect(
			computerAppRoutes.some((r) =>
				r.pattern.test("/api/computer-app-assets/http://127.0.0.1/admin"),
			),
		).toBe(false);
	});
});
