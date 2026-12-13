import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { App } from "./app.ts";
import { BadRequestError, httpStatus, NotFoundError } from "./errors.ts";
import { makePortableCtx, portableOf, readBody as readNodeBody, type Ctx, type PortableRequest, type Reply, type Route } from "./http.ts";
import { authRoutes } from "./routes/auth.ts";
import { hostedRoutes, serveAppOrigin } from "./routes/hosted.ts";
import { coreRoutes } from "./routes/core.ts";
import { chatgptRoutes } from "./routes/chatgpt.ts";
import { domainRoutes } from "./routes/domain.ts";

/**
 * The stateless HTTP service. Every handler is a bounded PostgreSQL transaction: nothing here waits on a model, a Harness, a computer or
 * NATS. Chat commands are admitted into the inbox and answered at once. Errors are the typed ones from errors.ts and the contracts'
 * authorization errors; anything else is a 500 with no detail.
 *
 * One dispatch serves both transports: `createGate` adapts Node's `http` server, `createFetchGate` takes a Web-standard `Request` and
 * answers a `Response`, so the same routes run on Node (Compose, Quickstart) and on workerd (a Worker or Durable Object's `fetch`).
 */
export type GateOptions = {
	/** Where the app is served from, such as `https://pim.example.com`. Its scheme decides the cookie (`__Host-pim-session` on https) and its host the passkeys' relying party. */
	publicUrl?: string;
	/** Where apps with a backend get an origin of their own, `https://<label>.<this host>`. Unset, they are reached only at `/hosted/<owner>/<id>/<token>/`. */
	appsOrigin?: string;
	/** Extra routes, tried after the built-in ones. */
	routes?: Route[];
	/** Routes tried before the built-in ones: where the web app needs a path answered in the shape it was built for (the v1 API), they win. */
	first?: Route[];
	/** Run on every request that matches a route, before it: an answer stops the request there (limits, and what a guest's account may reach). */
	before?: (ctx: Ctx, route: Route) => Promise<Reply | undefined>;
};

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS", "access-control-allow-headers": "Authorization, Content-Type, If-Match, Idempotency-Key, Mcp-Protocol-Version, Mcp-Session-Id", "access-control-expose-headers": "ETag", "access-control-max-age": "86400" };
const CORS_PATH = /^\/(api|mcp|oauth|\.well-known)(\/|\?|$)/;

export const builtInRoutes: Route[] = [...hostedRoutes, ...chatgptRoutes, ...domainRoutes, ...coreRoutes, ...authRoutes];

const allRoutes = (options: GateOptions): Route[] => [...(options.first ?? []), ...builtInRoutes, ...(options.routes ?? [])];

/** The typed error a route threw, as the reply the Gate answers with; anything else is a 500 with no detail. Also logs what it does not know. */
export function errorReply(error: unknown): Reply {
	const known = httpStatus(error);
	if (!known) console.error("gate error", error);
	const oauth = (error as { oauth?: string }).oauth;
	return { status: known?.status ?? 500, body: oauth ? { error: oauth, error_description: (error as Error).message } : { error: known?.code ?? "internal", message: known ? (error as Error).message : "Something went wrong" } };
}

export function createGate(app: App, options: GateOptions = {}): Server {
	const routes = allRoutes(options);
	return createServer(async (req, res) => {
		try {
			// API clients in a browser on another site: tokens work there, cookies do not (SameSite=Strict, and the Origin check of the routes that change something). The MCP
			// endpoint and its sign-in answer them too, for an MCP client that runs in a page.
			if (CORS_PATH.test(req.url ?? "")) {
				for (const [name, value] of Object.entries(CORS)) res.setHeader(name, value);
				if (req.method === "OPTIONS") return void res.writeHead(204).end();
			}
			await handle(app, routes, options, req, res);
		} catch (error) {
			send(res, errorReply(error));
		}
	});
}

/**
 * The same Gate as a fetch handler, for a Web-standard runtime (workerd, a Durable Object): `(request, meta?) => Promise<Response>`, where
 * `meta.remoteAddress` is the caller's address where the runtime knows it. No `node:http` server is involved at any point.
 */
export function createFetchGate(app: App, options: GateOptions = {}): (request: Request, meta?: { remoteAddress?: string }) => Promise<Response> {
	const routes = allRoutes(options);
	return async (request, meta) => {
		const requestUrl = new URL(request.url);
		const cors = CORS_PATH.test(requestUrl.pathname + requestUrl.search);
		try {
			if (cors && request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
			let cached: Promise<Uint8Array> | undefined;
			const readBody = async (limit: number): Promise<Uint8Array> => {
				cached ??= request.arrayBuffer().then((bytes) => new Uint8Array(bytes));
				const body = await cached;
				if (body.length > limit) throw new BadRequestError("Request body too large");
				return body;
			};
			const input: PortableRequest = {
				method: request.method,
				headers: request.headers,
				header: (name) => request.headers.get(name) ?? undefined,
				host: request.headers.get("host") ?? requestUrl.host,
				remoteAddress: meta?.remoteAddress,
				request,
				readBody,
			};
			const reply = await dispatch(app, routes, options, input, request.url);
			return replyToResponse(reply, cors ? CORS : undefined);
		} catch (error) {
			return replyToResponse(errorReply(error), cors ? CORS : undefined);
		}
	};
}

export const originOf = (req: IncomingMessage, options: GateOptions) => (options.publicUrl ?? `http://${req.headers.host ?? "localhost"}`).replace(/\/$/, "");
export const originOfHost = (host: string | undefined, options: GateOptions) => (options.publicUrl ?? `http://${host ?? "localhost"}`).replace(/\/$/, "");

/** One request, answered: app-origin routing first, then the routes, then the 405 a known path with the wrong method earns. Throws the typed errors of the route it ran. */
async function dispatch(app: App, routes: Route[], options: GateOptions, input: PortableRequest, rawUrl: string, nodeReq?: IncomingMessage): Promise<Reply> {
	const origin = originOfHost(input.host, options);
	const url = new URL(rawUrl, origin);
	const make = (params: string[]) => makePortableCtx(app, input, url, params, { origin, appsOrigin: options.appsOrigin }, nodeReq ? { req: nodeReq } : {});
	// An app with a backend at its own address, `<label>.<apps origin>`, is answered before anything of Pim's.
	const appsHost = options.appsOrigin ? new URL(options.appsOrigin).hostname : null;
	const host = (input.host ?? "").split(":")[0] ?? "";
	if (appsHost && host.endsWith(`.${appsHost}`)) return serveAppOrigin(app, input, url, host.slice(0, -(appsHost.length + 1)), { origin, ...(options.appsOrigin ? { appsOrigin: options.appsOrigin } : {}) });
	for (const r of routes) {
		if (r.method !== input.method) continue;
		const m = r.pattern.exec(url.pathname);
		if (!m) continue;
		const ctx = make(m.slice(1).map(decodeURIComponent));
		return (await options.before?.(ctx, r)) ?? (await r.run(ctx));
	}
	// A path some route answers, with a method none does: 405 and the methods it takes, rather than a 404 that says the path is not there.
	const known = routes.filter((r) => r.pattern.test(url.pathname));
	const allowed = [...new Set(known.map((r) => r.method))];
	if (allowed.length > 0) {
		// What the path's limits and rules say comes first (a turned-off app is not there at all, whatever the method).
		const first = known[0]!;
		const refused = await options.before?.(make(first.pattern.exec(url.pathname)!.slice(1).map(decodeURIComponent)), first);
		if (refused) return refused;
		return { status: 405, headers: { allow: allowed.join(", ") }, body: { error: "method_not_allowed", message: `${url.pathname} takes ${allowed.join(", ")}` } };
	}
	throw new NotFoundError();
}

async function handle(app: App, routes: Route[], options: GateOptions, req: IncomingMessage, res: ServerResponse): Promise<void> {
	// The Node `Ctx` keeps its `req` (callers that predated the portable helpers read it); the dispatch itself runs on the portable input.
	const input: PortableRequest = {
		method: req.method ?? "GET",
		remoteAddress: req.socket.remoteAddress,
		...portableOf(req),
		readBody: (limit) => readNodeBody(req, limit),
	};
	send(res, await dispatch(app, routes, options, input, req.url ?? "/", req));
}

/** A `Reply` as a Web-standard `Response`: the same status, headers and body `send` writes to a Node response, streams included. */
export function replyToResponse(reply: Reply, extra?: Record<string, string>): Response {
	const headers = new Headers(extra);
	if (reply.raw === undefined && reply.status !== 302 && !reply.stream) headers.set("content-type", "application/json");
	headers.set("cache-control", "no-store");
	for (const [name, value] of Object.entries(reply.headers ?? {})) {
		if (Array.isArray(value)) for (const entry of value) headers.append(name, entry);
		else headers.set(name, value);
	}
	if (reply.stream) return new Response(reply.stream, { status: reply.status, headers });
	if (reply.status === 204 || reply.status === 304) return new Response(null, { status: reply.status, headers });
	const raw = reply.raw !== undefined ? reply.raw : reply.status === 302 ? "" : JSON.stringify(reply.body ?? {});
	const body = typeof raw === "string" ? raw : Uint8Array.from(raw);
	headers.set("content-length", String(typeof body === "string" ? new TextEncoder().encode(body).length : body.length));
	return new Response(body as never, { status: reply.status, headers });
}

export function send(res: ServerResponse, reply: Reply): void {
	if (reply.stream) {
		res.writeHead(reply.status, { "cache-control": "no-store", ...reply.headers });
		const reader = reply.stream.getReader();
		// A client that goes away ends the stream.
		res.on("close", () => void reader.cancel().catch(() => {}));
		void (async () => {
			try {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					if (!res.write(value)) await new Promise((resolve) => res.once("drain", resolve).once("close", resolve));
				}
			} catch {
				// The stream failed or the client left: nothing more to say.
			} finally {
				res.end();
			}
		})();
		return;
	}
	const raw = reply.raw !== undefined ? Buffer.from(reply.raw) : reply.status === 302 ? Buffer.alloc(0) : Buffer.from(JSON.stringify(reply.body ?? {}));
	res.writeHead(reply.status, { ...(reply.raw === undefined && reply.status !== 302 ? { "content-type": "application/json" } : {}), "cache-control": "no-store", ...reply.headers, "content-length": String(raw.length) });
	res.end(raw);
}
