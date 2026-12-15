/**
 * `.openui` files: their share links, the scoped reads a public link may make, and the assets of agent-registered
 * custom components. A share link reads the shared file and what sits under its scoped roots — never an arbitrary
 * workspace file, and never a write: there is no write route here, whatever mode the link was made in. Custom
 * component pages are served like a static computer app's: the same sandbox and content security policy, with the
 * host bridge injected, so a component holds no credential and reaches the host only by `postMessage`.
 */
import { OwnerId, type Principal } from "@pim/contracts/identity";
import { BadRequestError, NotFoundError, PimError } from "@pim/app/errors";
import { ok, route, type Route } from "@pim/app/http";
import { fileContentType } from "@pim/app/workspace";
import { MAX_SOURCE_BYTES } from "@pim/ui-lang";
import { pimWorkspace } from "../space-workspace.ts";
import { staticCsp } from "./computer-apps.ts";

/** The most a scoped read or a shared source may carry back to a viewer. */
const MAX_SCOPED_BYTES = 512_000;

/** The script a custom component's page starts with: how it hears its props and answers its host, in the `pim:openui:*` messages. */
export const openUiBridge = `<script>(()=>{
window.pimOpenUi={
onProps:(cb)=>{const hear=(e)=>{if(e.source!==parent)return;if(e.data?.type==='pim:openui:props')cb(e.data.props)};addEventListener('message',hear);return()=>removeEventListener('message',hear)},
emit:(event,payload)=>parent.postMessage({type:'pim:openui:event',event,payload},'*'),
resize:(height)=>parent.postMessage({type:'pim:openui:resize',height},'*'),
};
})();</script>`;

/** A component page with the bridge in its head, so the component need not spell the protocol itself. */
export function injectOpenUiBridge(html: string): string {
	const head = /<head(?:\s[^>]*)?>/i.exec(html);
	if (head) {
		const at = head.index + head[0].length;
		return html.slice(0, at) + openUiBridge + html.slice(at);
	}
	const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
	const at = doctype?.[0].length ?? 0;
	return html.slice(0, at) + openUiBridge + html.slice(at);
}

/** The owner acting as themselves for a scoped read the link itself authorized: the share row already decided. */
function ownerPrincipal(ownerId: string): Principal {
	return { kind: "agent", ownerId: OwnerId.parse(ownerId), agentId: "openui-share" };
}

/** Reads one scoped file's text for a viewer, or throws when it is missing or too large to share. */
async function scopedText(app: Parameters<Route["run"]>[0]["app"], ownerId: string, path: string, limit: number): Promise<string> {
	const read = await pimWorkspace({ app, trusted: true }, ownerPrincipal(ownerId)).read(path, 0, limit);
	if (read.size > limit) throw new PimError(413, "too_large", "That file is too large to share");
	return new TextDecoder().decode(read.bytes);
}

export const openUiRoutes: Route[] = [
	route("POST", "/api/openui/link", async (c) => {
		const body = (await c.json()) as { path?: unknown; mode?: unknown; roots?: unknown };
		const p = await c.principal();
		const link = await c.app.sharing.shareOpenUi(p, String(body.path ?? ""), { mode: body.mode, roots: body.roots });
		return ok({ link: { ...link, url: `${c.origin}/shared-openui/${p.ownerId}/${link.id}` } });
	}),
	route("GET", "/api/openui/link", async (c) => {
		const p = await c.principal();
		const { link } = await c.app.sharing.openUiLink(p, c.url.searchParams.get("path") ?? "");
		return ok({ link: link && { ...link, url: `${c.origin}/shared-openui/${p.ownerId}/${link.id}` } });
	}),
	route("DELETE", "/api/openui/link", async (c) => {
		const p = await c.principal();
		await c.app.sharing.unshareOpenUi(p, c.url.searchParams.get("path") ?? "");
		return ok({ deleted: true });
	}),
	route("GET", "/api/shared-openui/:owner/:link", async (c) => {
		const shared = await c.app.sharing.readSharedOpenUi(c.params[0]!, c.params[1]!);
		const source = await scopedText(c.app, c.params[0]!, shared.path, MAX_SOURCE_BYTES).catch((error) => {
			if (error instanceof NotFoundError) throw new NotFoundError();
			throw error;
		});
		return { status: 200, body: { ...shared, source }, headers: { "cache-control": "public, max-age=60", "x-robots-tag": "noindex" } };
	}),
	// What a shared canvas's Query reads: JSON in, text as `text`, only inside the link's scope.
	route("GET", "/api/shared-openui/:owner/:link/file", async (c) => {
		const { path } = await c.app.sharing.sharedOpenUiScope(c.params[0]!, c.params[1]!, c.url.searchParams.get("path"));
		const text = await scopedText(c.app, c.params[0]!, path, MAX_SCOPED_BYTES);
		return { status: 200, body: { path, text }, headers: { "cache-control": "public, max-age=60", "x-robots-tag": "noindex" } };
	}),
	// A relative asset of a shared canvas (a custom component's page and its files), served inert like a computer app's.
	route("GET", "/api/shared-openui/:owner/:link/assets/*", async (c) => {
		const [owner, link, raw] = c.params;
		let requested: string;
		try {
			requested = decodeURIComponent(raw!);
		} catch {
			throw new BadRequestError("Invalid asset path");
		}
		const { path } = await c.app.sharing.sharedOpenUiScope(owner!, link!, requested.startsWith("/") ? requested : `/workspace/${requested}`);
		const read = await pimWorkspace({ app: c.app, trusted: true }, ownerPrincipal(owner!)).read(path, 0, MAX_SCOPED_BYTES);
		if (read.size > MAX_SCOPED_BYTES) throw new PimError(413, "too_large", "That file is too large to share");
		const type = fileContentType(path);
		const base = `${c.origin}/api/shared-openui/${owner}/${link}/assets/`;
		return {
			status: 200,
			raw: type.startsWith("text/html") ? injectOpenUiBridge(new TextDecoder().decode(read.bytes)) : read.bytes,
			headers: {
				"content-type": type,
				"content-security-policy": staticCsp(base),
				"access-control-allow-origin": "*",
				"cross-origin-resource-policy": "cross-origin",
				"x-content-type-options": "nosniff",
				"referrer-policy": "no-referrer",
				"cache-control": "no-store",
			},
		};
	}),
	// A custom component's own files, for the person who owns them: its folder and no other, in the computer-app sandbox.
	route("GET", "/api/openui-components/:name/assets/*", async (c) => {
		const [name, raw] = c.params;
		if (!/^[A-Z][A-Za-z0-9_]*$/.test(name ?? "")) throw new NotFoundError();
		let requested: string;
		try {
			requested = decodeURIComponent(raw!);
		} catch {
			throw new BadRequestError("Invalid asset path");
		}
		const path = `/workspace/components/${name}/${requested}`;
		if (requested.split("/").some((segment) => segment === "" || segment === "." || segment === "..") || requested.includes("\\") || requested.includes("\0")) throw new NotFoundError();
		const p = await c.principal();
		const read = await pimWorkspace({ app: c.app }, p).read(path, 0, MAX_SCOPED_BYTES);
		if (read.size > MAX_SCOPED_BYTES) throw new PimError(413, "too_large", "That file is too large to share");
		const type = fileContentType(path);
		const base = `${c.origin}/api/openui-components/${name}/assets/`;
		return {
			status: 200,
			raw: type.startsWith("text/html") ? injectOpenUiBridge(new TextDecoder().decode(read.bytes)) : read.bytes,
			headers: {
				"content-type": type,
				"content-security-policy": staticCsp(base),
				"access-control-allow-origin": "*",
				"cross-origin-resource-policy": "cross-origin",
				"x-content-type-options": "nosniff",
				"referrer-policy": "no-referrer",
				"cache-control": "no-store",
			},
		};
	}),
];
