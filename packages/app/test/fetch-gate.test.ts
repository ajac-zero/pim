import { describe, expect, it } from "vitest";
import { createFetchGate } from "../src/gate.ts";
import { BadRequestError, UnauthorizedError } from "../src/errors.ts";
import { ok, route, type Reply, type Route } from "../src/http.ts";

const principal = { kind: "user", ownerId: "owner-1", role: "admin", sessionId: "s1" } as never;

const app = {
	identity: {
		authenticate: async (bearer: string | undefined) => {
			if (bearer === "good-token" || bearer === "cookie-session") return principal;
			throw new UnauthorizedError();
		},
	},
} as never;

const routes: Route[] = [
	route("GET", "/api/fetchgate/hello", async () => ok({ hello: "world" })),
	route("POST", "/api/fetchgate/echo", async (ctx) => ok({ echoed: await ctx.json(), remote: ctx.remoteAddress ?? null, method: ctx.method, owner: (await ctx.maybePrincipal())?.ownerId ?? null })),
	route("GET", "/api/fetchgate/me", async (ctx) => ok({ owner: (await ctx.principal()).ownerId })),
	route("GET", "/api/fetchgate/conditional", async (ctx): Promise<Reply> => {
		if (ctx.header("if-none-match") === '"abc"') return { status: 304, headers: { etag: '"abc"' }, raw: "" };
		const range = ctx.header("range");
		if (range === "bytes=2-5") return { status: 206, headers: { "content-range": "bytes 2-5/10" }, raw: "cdef" };
		return ok({ full: true });
	}),
	route("GET", "/api/fetchgate/stream", async () => ({
		status: 200,
		headers: { "content-type": "text/plain" },
		stream: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("ab"));
				controller.enqueue(new TextEncoder().encode("cd"));
				controller.close();
			},
		}),
	})),
	route("GET", "/api/fetchgate/bad", async () => {
		throw new BadRequestError("that was bad");
	}),
	route("GET", "/api/fetchgate/boom", async () => {
		throw new Error("secret internals");
	}),
];

const gate = createFetchGate(app, { publicUrl: "http://localhost:8787", routes });
const call = (path: string, init: RequestInit = {}, meta?: { remoteAddress?: string }) => gate(new Request(`http://localhost:8787${path}`, init), meta);

describe("createFetchGate (Web Request/Response, no node:http server)", () => {
	it("answers a GET route as JSON", async () => {
		const res = await call("/api/fetchgate/hello");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("application/json");
		expect(await res.json()).toEqual({ hello: "world" });
	});

	it("reads a POST JSON body and sees method and remote address through the portable Ctx", async () => {
		const res = await call("/api/fetchgate/echo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ a: 1 }) }, { remoteAddress: "203.0.113.9" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ echoed: { a: 1 }, remote: "203.0.113.9", method: "POST", owner: null });
	});

	it("authenticates by bearer header and by session cookie, and refuses without either", async () => {
		const byBearer = await call("/api/fetchgate/me", { headers: { authorization: "Bearer good-token" } });
		expect(byBearer.status).toBe(200);
		expect(await byBearer.json()).toEqual({ owner: "owner-1" });

		const byCookie = await call("/api/fetchgate/me", { headers: { cookie: "pim_session=cookie-session" } });
		expect(byCookie.status).toBe(200);

		const anonymous = await call("/api/fetchgate/me");
		expect(anonymous.status).toBe(401);
		expect(await anonymous.json()).toMatchObject({ error: "unauthorized" });
	});

	it("refuses a cookie carried from another site (the CSRF rule, on the portable path)", async () => {
		const res = await gate(
			new Request("http://localhost:8787/api/fetchgate/echo", {
				method: "POST",
				headers: { cookie: "pim_session=cookie-session", origin: "https://evil.example", "content-type": "application/json" },
				body: "{}",
			}),
		);
		expect(res.status).toBe(403);
	});

	it("answers a CORS preflight for API paths and carries CORS on the response", async () => {
		const preflight = await call("/api/fetchgate/hello", { method: "OPTIONS", headers: { origin: "https://elsewhere.example" } });
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get("access-control-allow-origin")).toBe("*");

		const res = await call("/api/fetchgate/hello", { headers: { origin: "https://elsewhere.example" } });
		expect(res.headers.get("access-control-allow-origin")).toBe("*");
	});

	it("answers 405 with Allow for a known path with the wrong method, and 404 for an unknown one", async () => {
		const wrong = await call("/api/fetchgate/hello", { method: "POST", body: "{}" });
		expect(wrong.status).toBe(405);
		expect(wrong.headers.get("allow")).toContain("GET");

		const missing = await call("/api/fetchgate/nope");
		expect(missing.status).toBe(404);
	});

	it("maps typed errors to their status and code, and unknown ones to a detail-free 500", async () => {
		const bad = await call("/api/fetchgate/bad");
		expect(bad.status).toBe(400);
		expect(await bad.json()).toEqual({ error: "bad_request", message: "that was bad" });

		const boom = await call("/api/fetchgate/boom");
		expect(boom.status).toBe(500);
		const body = (await boom.json()) as { error: string; message: string };
		expect(body).toEqual({ error: "internal", message: "Something went wrong" });
		expect(JSON.stringify(body)).not.toContain("secret");
	});

	it("streams a Reply.stream as the Response body", async () => {
		const res = await call("/api/fetchgate/stream");
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("abcd");
	});

	it("reads If-None-Match and Range headers through the portable Ctx", async () => {
		const notModified = await call("/api/fetchgate/conditional", { headers: { "if-none-match": '"abc"' } });
		expect(notModified.status).toBe(304);
		expect(notModified.headers.get("etag")).toBe('"abc"');

		const ranged = await call("/api/fetchgate/conditional", { headers: { range: "bytes=2-5" } });
		expect(ranged.status).toBe(206);
		expect(ranged.headers.get("content-range")).toBe("bytes 2-5/10");
		expect(await ranged.text()).toBe("cdef");
	});

	it("runs the before hook, whose answer stops the route", async () => {
		const guarded = createFetchGate(app, {
			publicUrl: "http://localhost:8787",
			routes,
			before: async (ctx) => (ctx.url.pathname === "/api/fetchgate/hello" ? { status: 418, body: { error: "teapot" } } : undefined),
		});
		const res = await guarded(new Request("http://localhost:8787/api/fetchgate/hello"));
		expect(res.status).toBe(418);
	});
});
