import { describe, expect, it, vi } from "vitest";
import type { Ctx } from "@pim/app/http";
import { computerRoutes } from "../src/compat/computer.ts";

describe("interactive terminal authorization", () => {
	const routes = computerRoutes().filter((r) => r.pattern.test("/api/computer/terminal") || r.pattern.test("/api/computer/terminal/sessions"));
	it("authorizes every operation before acquiring only the principal's computer", async () => {
		for (const route of routes) {
			const call = vi.fn(async (_op: string, _args: unknown, _timeout?: number) => ({ id: "pty", data: "", offset: 0 }));
			const acquire = vi.fn(async () => ({ call }));
			const enforce = vi.fn(async () => {});
			const ctx = { principal: async () => ({ kind: "user", ownerId: "owner-a" }), app: { identity: { authz: { enforce } }, relay: { acquire } }, json: async () => ({ id: "pty", cols: 80, rows: 24, sequence: 1, data: "\x03" }), url: new URL("https://pim.test/api/computer/terminal?id=pty&offset=0&ownerId=owner-b") } as unknown as Ctx;
			const reply = await route.run(ctx);
			expect(enforce).toHaveBeenCalledWith({ kind: "user", ownerId: "owner-a" }, "computer:use");
			expect(acquire).toHaveBeenCalledExactlyOnceWith("owner-a", "shell");
			expect(reply.headers?.["cache-control"]).toBe("no-store, private");
			const sessions = route.pattern.test("/api/computer/terminal/sessions");
			expect(call.mock.calls[0]?.[0]).toBe(sessions ? { GET: "pty_sessions", DELETE: "pty_kill" }[route.method] : { POST: "pty_open", GET: "pty_read", PUT: "pty_input", DELETE: "pty_close" }[route.method]);
		}
	});
	it("passes a named session through, and lists and ends sessions as the signed-in owner on their own computer", async () => {
		const sessionRoutes = computerRoutes().filter((r) => r.pattern.test("/api/computer/terminal/sessions"));
		expect(sessionRoutes.map((r) => r.method).sort()).toEqual(["DELETE", "GET"]);
		const run = async (method: string, path: string, body: unknown = {}) => {
			const call = vi.fn(async (_op: string, _args: unknown, _timeout?: number) => ({ persistent: true, sessions: ["main"] }));
			const acquire = vi.fn(async () => ({ call }));
			const enforce = vi.fn(async () => {});
			const ctx = { principal: async () => ({ kind: "user", ownerId: "owner-a" }), app: { identity: { authz: { enforce } }, relay: { acquire } }, json: async () => body, url: new URL(`https://pim.test${path}`) } as unknown as Ctx;
			const route = computerRoutes().find((r) => r.method === method && r.pattern.test(new URL(ctx.url).pathname))!;
			const reply = await route.run(ctx);
			expect(enforce).toHaveBeenCalledWith({ kind: "user", ownerId: "owner-a" }, "computer:use");
			expect(acquire).toHaveBeenCalledExactlyOnceWith("owner-a", "shell");
			expect(reply.headers?.["cache-control"]).toBe("no-store, private");
			return call.mock.calls[0]!.slice(0, 2);
		};
		expect(await run("POST", "/api/computer/terminal", { cols: 80, rows: 24, session: "build" })).toEqual(["pty_open", { cols: 80, rows: 24, session: "build" }]);
		// No session sent, none asked for: the computer opens its default, or a plain shell.
		expect(await run("POST", "/api/computer/terminal", { cols: 80, rows: 24 })).toEqual(["pty_open", { cols: 80, rows: 24 }]);
		expect(await run("GET", "/api/computer/terminal/sessions")).toEqual(["pty_sessions", {}]);
		expect(await run("DELETE", "/api/computer/terminal/sessions?session=build&ownerId=owner-b")).toEqual(["pty_kill", { session: "build" }]);
	});
	it("refuses unauthenticated and unauthorized callers without touching a computer", async () => {
		for (const route of routes) for (const authenticated of [false, true]) {
			const acquire = vi.fn();
			const ctx = { principal: async () => { if (!authenticated) throw new Error("unauthenticated"); return { ownerId: "guest" }; }, app: { identity: { authz: { enforce: async () => { throw new Error("forbidden"); } } }, relay: { acquire } } } as unknown as Ctx;
			await expect(route.run(ctx)).rejects.toThrow(authenticated ? "forbidden" : "unauthenticated");
			expect(acquire).not.toHaveBeenCalled();
		}
	});
});
