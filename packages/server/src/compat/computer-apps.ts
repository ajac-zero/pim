import { randomUUID } from "node:crypto";
import { ok, route, type Route } from "@pim/app/http";
import { typeOfFile } from "@pim/app/app-files";
import type { ChatContent } from "@pim/app/computer-apps";
import { BadRequestError, PimError } from "@pim/app/errors";
import { viaApp } from "@pim/shared/transcript";
import { messageParts } from "../message-images.ts";

/** Opaque-origin apps use only this parent RPC. No credential is placed in the frame. */
export const computerBridge = `<script>(()=>{
let seq=0;const pending=new Map(),watchers=new Set();
addEventListener('message',e=>{if(e.source!==parent||(e.data?.type!=='pim:files:reply'&&e.data?.type!=='pim:chat:reply'))return;const p=pending.get(e.data.id);if(!p||p.reply!==e.data.type)return;pending.delete(e.data.id);clearTimeout(p.timer);if(e.data.error){const x=new Error(e.data.error.message);x.code=e.data.error.code;p.reject(x)}else p.resolve(e.data.value)});
const send=(kind,op,args)=>new Promise((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>{if(pending.delete(id))reject(Object.assign(new Error('Pim bridge timed out'),{code:'unavailable'}))},30000);pending.set(id,{resolve,reject,timer,reply:'pim:'+kind+':reply'});parent.postMessage({type:'pim:'+kind+':call',id,op,args},'*')});
const call=(op,args)=>send('files',op,args);
window.pim={chat:{compose:a=>a&&typeof a==='object'?send('chat',a.send===true?'send':'compose',a):Promise.reject(Object.assign(new Error('compose needs an object'),{code:'invalid'}))},files:{list:a=>call('list',a),read:a=>call('read',a),write:a=>call('write',a),watch:async(a,cb)=>{let active=true,busy=false,last;const poll=async()=>{if(!active||busy)return;busy=true;try{const v=await call('read',a);if(active&&last!==v.revision){last=v.revision;cb({path:a.path,revision:v.revision})}}catch(e){if(active)cb({path:a.path})}finally{busy=false}};const timer=setInterval(poll,1200);const stop=()=>{active=false;clearInterval(timer);watchers.delete(stop)};watchers.add(stop);poll();return stop}}};
addEventListener('pagehide',()=>{for(const stop of watchers)stop();for(const p of pending.values()){clearTimeout(p.timer);p.reject(Object.assign(new Error('App page closed'),{code:'unavailable'}))}pending.clear()});
})();</script>`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The longest run of backticks in `text`, so a fence around it can be longer and nothing in it ends the fence. */
const fenceFor = (text: string) => "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
/** A message for the agent from what an app sent: the app named first, then the text, then each text attachment in a fence, and the images as pictures of their own after it. */
async function appMessage(title: string, { text, attachments }: ChatContent) {
	const sections = text.trim() ? [text.trim()] : [];
	const pictures: { type: "image"; data: string; mimeType: string }[] = [];
	for (const a of attachments) {
		if (a.mime.startsWith("image/")) {
			sections.push(`Attached image: ${a.name}`);
			pictures.push({ type: "image", data: a.data, mimeType: a.mime });
			continue;
		}
		const body = Buffer.from(a.data, "base64").toString("utf8");
		const fence = fenceFor(body);
		sections.push(`Attached file ${a.name} (${a.mime}):\n${fence}\n${body}\n${fence}`);
	}
	const message = viaApp(title) + sections.join("\n\n");
	const content = await messageParts([{ type: "text", text: message }, ...pictures]);
	return { text: message, ...(content ? { content } : {}) };
}
export function injectComputerBridge(html: string) {
	const head = /<head(?:\s[^>]*)?>/i.exec(html);
	if (head) {
		const at = head.index + head[0].length;
		return html.slice(0, at) + computerBridge + html.slice(at);
	}
	const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
	const at = doctype?.[0].length ?? 0;
	return html.slice(0, at) + computerBridge + html.slice(at);
}
export function staticCsp(base: string) {
	return `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' ${base}; style-src 'unsafe-inline' ${base}; img-src data: blob: ${base}; font-src ${base}; connect-src 'none'; media-src ${base}; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`;
}
export const computerAppRoutes: Route[] = [
	route("GET", "/api/computer-apps", async (c) =>
		ok(await c.app.computerApps.list(await c.principal())),
	),
	route("POST", "/api/computer-apps", async (c) =>
		ok(
			await c.app.computerApps.open(
				await c.principal(),
				(await c.json()) as { root: string },
			),
		),
	),
	route("GET", "/api/computer-apps/:id", async (c) => {
		const p = await c.principal();
		const app = await c.app.computerApps.get(p, c.params[0]!);
		const identity = await c.app.computerApps.identity(p, app);
		const token = c.app.computerApps.assetToken(p.ownerId, app.id, identity);
		return ok({
			...app,
			identity,
			assetBase: `/api/computer-app-assets/${p.ownerId}/${app.id}/${identity}/${token}/`,
		});
	}),
	route("POST", "/api/computer-apps/:id/grants",async c=>{const body=await c.json();return ok(await c.app.computerApps.grant(await c.principal(),c.params[0]!,body.capabilities,body.reviewed))}),
	route("POST", "/api/computer-apps/:id/files/:op", async (c) => {
		const body = await c.json();
		return ok(
			await c.app.computerApps.file(
				await c.principal(),
				c.params[0]!,
				c.params[1]!,
				body.args,
				body.identity,
			),
		);
	}),
	// What an app puts in the chat its canvas is beside. A draft only checks, and gives the content for the web app to add to the message box; a send places it in that chat as the person's own message, named as the app's.
	route("POST", "/api/computer-apps/:id/chat/:op", async (c) => {
		const body = await c.json(2_000_000);
		const p = await c.principal();
		const content = await c.app.computerApps.chat(p, c.params[0]!, c.params[1]!, body.args, body.identity);
		if (c.params[1] === "compose") return ok(content);
		if (typeof body.session !== "string" || !UUID.test(body.session)) throw new PimError(400, "no_chat", "This app is not open beside a chat");
		await c.app.conversations.admit(p, { commandId: `cmd_${randomUUID()}`, kind: "user_message", chatId: body.session, payload: await appMessage(content.title, content) });
		return ok({ delivered: "sent" }, 202);
	}),
	route(
		"GET",
		"/api/computer-app-assets/:owner/:id/:identity/:token/*",
		async (c) => {
			const [owner, id, identity, token, raw] = c.params;
			let path: string;
			try {
				path = decodeURIComponent(raw!);
			} catch {
				throw new BadRequestError("Invalid asset path");
			}
			const result = await c.app.computerApps.asset(
				owner!,
				id!,
				identity!,
				token!,
				path,
			);
			const base = `${c.origin}/api/computer-app-assets/${owner}/${id}/${identity}/${token}/`;
			const type = typeOfFile(path);
			const bytes = Buffer.from(result.data, "base64");
			return {
				status: 200,
				raw: type.startsWith("text/html")
					? injectComputerBridge(bytes.toString("utf8"))
					: bytes,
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
		},
	),
];
