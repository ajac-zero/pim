import type { IncomingMessage } from "node:http";
import type { Principal } from "@pim/contracts/identity";
import type { App } from "./app.ts";
import { BadRequestError, ForbiddenError, UnauthorizedError } from "./errors.ts";

export type Reply = { status: number; body?: unknown; headers?: Record<string, string | string[]>; raw?: Uint8Array | string; /** A body that is sent as it is written, until it ends or the client goes away (a live stream), instead of whole. */ stream?: ReadableStream<Uint8Array> };

/** Whatever a route needs to know about who sent the request, in Web-standard terms: a `Request` on workerd, an adapted `IncomingMessage` on Node. */
export type PortableHeaderSource = {
	header: (name: string) => string | undefined;
	method?: string;
	/** The host to compare an `Origin` against when no `Host` header is carried (a constructed `Request` may omit it). */
	host?: string;
};

/** A transport-agnostic request: what the Gate's dispatch runs on, whether Node's `http` server or a Worker's `fetch` built it. */
export type PortableRequest = PortableHeaderSource & {
	method: string;
	headers: Headers;
	readBody: (limit: number) => Promise<Uint8Array>;
	remoteAddress?: string | undefined;
	/** The Web-standard request itself, where the transport has one (a Worker's `fetch`); absent on Node. */
	request?: Request | undefined;
};

export type Ctx = {
	app: App;
	/** The Node request, where there is one. Routes must not need it: `header`, `method` and `remoteAddress` say the same in Web-standard terms, on either transport. */
	req?: IncomingMessage;
	url: URL;
	params: string[];
	/** The address the app is served from, `https://pim.example.com`. */
	origin: string;
	/** Where apps with a backend get an origin of their own (`https://apps.example.net`), if the deployment sets one. */
	appsOrigin: string | undefined;
	secure: boolean;
	/** One header of the request, case-insensitively, or undefined when it carries none. */
	header: (name: string) => string | undefined;
	/** Every header of the request, as Web-standard `Headers`. */
	headers: Headers;
	/** The request's method, such as `GET`. */
	method: string;
	/** The address the request came from, where the transport knows it (the socket on Node; the caller's metadata on a Worker). */
	remoteAddress: string | undefined;
	/** The Web-standard request, where the transport has one; absent on Node. */
	request?: Request;
	/** The signed-in principal; throws 401 without one. */
	principal: () => Promise<Principal>;
	/** The principal if there is a valid credential, else null. */
	maybePrincipal: () => Promise<Principal | null>;
	/** The JSON body, at most `limit` bytes (1 MB unless a route that takes pictures asks for more). */
	json: (limit?: number) => Promise<Record<string, any>>;
	form: () => Promise<URLSearchParams>;
	bytes: (limit?: number) => Promise<Uint8Array>;
	cookie: (name: string) => string | undefined;
};
export type Route = { method: string; pattern: RegExp; run: (ctx: Ctx) => Promise<Reply> };

export const ok = (body: unknown, status = 200, headers?: Reply["headers"]): Reply => ({ status, body, ...(headers ? { headers } : {}) });
export const route = (method: string, path: string, run: Route["run"]): Route => ({ method, pattern: new RegExp(`^${path.replace(/:[a-z]+/gi, "([^/]+)").replace(/\*/g, "(.+)")}$`), run });

/** The session cookie: `__Host-` bound on HTTPS, and a plain name only where the app is served over plain http (local development). */
export const sessionCookieName = (secure: boolean) => (secure ? "__Host-pim-session" : "pim_session");
export const challengeCookieName = (secure: boolean) => (secure ? "__Host-pim-challenge" : "pim_challenge");
export const oauthCookieName = (secure: boolean) => (secure ? "__Host-pim-oauth" : "pim_oauth");

export function setCookie(name: string, value: string, seconds: number, secure: boolean, sameSite: "Strict" | "Lax" = "Strict"): string {
	return `${name}=${value}; Path=/; ${secure ? "Secure; " : ""}HttpOnly; SameSite=${sameSite}; Max-Age=${seconds}`;
}
export const clearCookie = (name: string, secure: boolean) => setCookie(name, "", 0, secure);

/** One cookie in a `Cookie` header value, or undefined when it carries none by that name. */
export function readCookieHeader(cookie: string | undefined, name: string): string | undefined {
	for (const part of (cookie ?? "").split(";")) {
		const [key, ...value] = part.trim().split("=");
		if (key === name) return value.join("=");
	}
	return undefined;
}

export function readCookie(req: IncomingMessage, name: string): string | undefined {
	return readCookieHeader(req.headers.cookie, name);
}

export async function readBody(req: IncomingMessage, limit: number): Promise<Uint8Array> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > limit) throw new BadRequestError("Request body too large");
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

/** Paths that are served to the public or run someone's published code: a token in their URL is never a credential. */
const STRICT_PATHS = /^\/(p|hosted|app-pages|shared)\//;

/** Reads one header off whatever shape a request arrived in: a portable source's `header`, a Web `Headers`, or a Node header record. */
function headerOf(source: PortableHeaderSource | IncomingMessage, name: string): string | undefined {
	if (typeof (source as PortableHeaderSource).header === "function") return (source as PortableHeaderSource).header(name);
	const value = (source as IncomingMessage).headers?.[name.toLowerCase()];
	return Array.isArray(value) ? value.join(", ") : value;
}

function methodOf(source: PortableHeaderSource | IncomingMessage): string {
	return (typeof (source as PortableHeaderSource).header === "function" ? (source as PortableHeaderSource).method : (source as IncomingMessage).method) ?? "GET";
}

/**
 * The credential a request carries: a bearer header, else the session cookie, else `?token=`: on a WebSocket upgrade (a browser cannot set headers on one) and,
 * as v1 allowed, on a read of the API (`GET /api/...?token=`, for a script or a browser address bar). Never on a write, nor on published-app or artifact paths.
 */
export function bearerOfPortable(source: PortableHeaderSource, url: URL, secure: boolean): { bearer?: string; viaCookie: boolean } {
	const auth = source.header("authorization");
	if (auth?.startsWith("Bearer ")) return { bearer: auth.slice(7), viaCookie: false };
	const cookie = readCookieHeader(source.header("cookie"), sessionCookieName(secure));
	if (cookie) return { bearer: cookie, viaCookie: true };
	const upgrade = source.header("upgrade")?.toLowerCase() === "websocket";
	const token = url.searchParams.get("token");
	const apiRead = ["GET", "HEAD"].includes(source.method ?? "GET") && /^\/api(\/|$)/.test(url.pathname);
	if (token && (upgrade || apiRead) && !STRICT_PATHS.test(url.pathname)) return { bearer: token, viaCookie: false };
	return { viaCookie: false };
}

export function bearerOf(source: IncomingMessage | PortableHeaderSource, url: URL, secure: boolean): { bearer?: string; viaCookie: boolean } {
	return bearerOfPortable({ header: (name) => headerOf(source, name), method: methodOf(source) }, url, secure);
}

/** A request from another site that carries ambient cookies must not act: browsers send Origin on writes and WebSockets. */
export function fromAnotherSitePortable(source: PortableHeaderSource, url?: URL): boolean {
	const origin = source.header("origin");
	const reads = ["GET", "HEAD"].includes(source.method ?? "GET");
	const socket = source.header("upgrade")?.toLowerCase() === "websocket";
	if (origin === undefined) return false; // non-browser clients send none
	if (reads && !socket) return false;
	try {
		return new URL(origin).host !== (source.header("host") ?? source.host ?? url?.host);
	} catch {
		return true;
	}
}

export function fromAnotherSite(source: IncomingMessage | PortableHeaderSource, url?: URL): boolean {
	return fromAnotherSitePortable({ header: (name) => headerOf(source, name), method: methodOf(source) }, url);
}

/** The Web-standard `Headers` of a Node request, every value carried over. */
export function headersOf(req: IncomingMessage): Headers {
	const headers = new Headers();
	for (const [name, value] of Object.entries(req.headers)) {
		if (Array.isArray(value)) for (const entry of value) headers.append(name, entry);
		else if (value !== undefined) headers.set(name, value);
	}
	return headers;
}

export function makeCtx(app: App, req: IncomingMessage, url: URL, params: string[], opts: { origin: string; appsOrigin?: string | undefined }): Ctx {
	return makePortableCtx(
		app,
		{
			method: req.method ?? "GET",
			remoteAddress: req.socket.remoteAddress,
			...portableOf(req),
			readBody: (limit) => readBody(req, limit),
		},
		url,
		params,
		opts,
		{ req },
	);
}

/** The header-reading half of a Node request, as a portable source sees it. */
export function portableOf(req: IncomingMessage): Pick<PortableRequest, "header" | "headers" | "host"> {
	const headers = headersOf(req);
	return { headers, host: headers.get("host") ?? undefined, header: (name) => headers.get(name) ?? undefined };
}

export function makePortableCtx(
	app: App,
	input: PortableRequest,
	url: URL,
	params: string[],
	opts: { origin: string; appsOrigin?: string | undefined },
	extra: { req?: IncomingMessage } = {},
): Ctx {
	const secure = opts.origin.startsWith("https:");
	let cached: Promise<Principal | null> | undefined;
	const resolve = () =>
		(cached ??= (async () => {
			const { bearer, viaCookie } = bearerOfPortable({ header: input.header, method: input.method, host: input.host ?? url.host }, url, secure);
			if (!bearer) return null;
			if (viaCookie && fromAnotherSitePortable({ header: input.header, method: input.method, host: input.host ?? url.host }, url)) throw new ForbiddenError("request", "csrf");
			return app.identity.authenticate(bearer);
		})());
	const text = async (limit: number) => Buffer.from(await input.readBody(limit)).toString("utf8");
	return {
		app,
		req: extra.req,
		url,
		params,
		origin: opts.origin,
		appsOrigin: opts.appsOrigin,
		secure,
		header: input.header,
		headers: input.headers,
		method: input.method,
		remoteAddress: input.remoteAddress,
		request: input.request,
		principal: async () => (await resolve()) ?? Promise.reject(new UnauthorizedError()),
		maybePrincipal: () => resolve().catch((error) => (error instanceof UnauthorizedError ? null : Promise.reject(error))),
		json: async (limit = 1_000_000) => {
			const raw = await text(limit);
			let parsed: unknown;
			try {
				parsed = raw.length ? JSON.parse(raw) : {};
			} catch {
				throw new BadRequestError("The body is not valid JSON");
			}
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new BadRequestError("The body must be a JSON object");
			return parsed as Record<string, any>;
		},
		form: async () => new URLSearchParams(await text(100_000)),
		bytes: (limit = 25_000_000) => input.readBody(limit),
		cookie: (name) => readCookieHeader(input.header("cookie"), name),
	};
}
