import type { IncomingMessage } from "node:http";
import type { Principal } from "@pim/contracts/identity";

/**
 * The least of a request Live's authentication reads, in Web-standard terms: a `Request` (workerd),
 * an `IncomingMessage` (Node), or anything with the same few fields. Live never needs more.
 */
export type LiveRequestLike = {
	headers: Headers | Record<string, string | string[] | undefined>;
	url: string | undefined;
	method?: string;
};

/** Every request Live's authentication can be asked about. */
export type LiveRequest = IncomingMessage | Request | LiveRequestLike;

/** One header of a request in any of its shapes, case-insensitively, or undefined when it carries none. */
export function liveHeaderOf(request: LiveRequest, name: string): string | undefined {
	const headers = (request as LiveRequestLike).headers;
	if (typeof (headers as unknown as Headers)?.get === "function") return (headers as unknown as Headers).get(name) ?? undefined;
	const value = (headers as Record<string, string | string[] | undefined>)?.[name.toLowerCase()];
	return Array.isArray(value) ? value.join(", ") : value;
}

/** The request's address: an absolute URL as it arrived, or a path resolved against `base`. */
export function liveUrlOf(request: LiveRequest, base = "http://live"): URL {
	return new URL((request as LiveRequestLike).url ?? "/", base);
}

/** The request's method, `GET` when it does not say. */
export function liveMethodOf(request: LiveRequest): string {
	return (request as LiveRequestLike).method ?? "GET";
}

/**
 * How Live learns who a connection is. Gate owns sessions and tokens; Live only needs two answers from it.
 * What a principal may follow is decided by the canonical `Authorizer`, not here.
 */
export interface LiveIdentity {
	/** The principal of a connection request (cookie or token), or null when it has none. Works on a Web `Request` and a Node `IncomingMessage` alike. */
	authenticate(request: LiveRequest): Promise<Principal | null>;
	/** Whether the principal is still allowed to hold a connection: its session or token is not revoked or expired and its account is neither suspended nor deleted. */
	stillValid(principal: Principal): Promise<boolean>;
}

/** The id Live knows a connection's session by, for revocation: a user's session, a token's id, otherwise the owner. */
export function sessionKey(principal: Principal): string | undefined {
	return principal.kind === "user" ? principal.sessionId : principal.kind === "token" ? principal.tokenId : undefined;
}
