/**
 * Apps with a backend as scoped Outpost tools (`outpost_app_deploy`, `outpost_app_logs`, `outpost_app_stop`) plus Pim-side `app_backends`.
 * `outpost_app_deploy` is a gated action: it saves a folder from the bound Outpost as a new version of an app, runs its backend on that Outpost,
 * and pins `backend_computer_id` to that Outpost's immutable ID. `outpost_app_logs` and `outpost_app_stop` refuse cross-Outpost mismatch if the
 * app's backend is pinned to a different Outpost.
 */
import { Type } from "typebox";
import type { App } from "@pim/app/app";
import { type AppFiles, binaryValue } from "@pim/app/app-files";
import { ACCESS_LEVELS, MANIFEST_FILE, parseManifest } from "@pim/app/apps";
import { computerAppId, runBackend } from "@pim/app/hosted-run";
import type { Computer } from "@pim/app/relay";
import type { Principal } from "@pim/contracts/identity";
import type { ImageArtifactOutpost } from "./image-artifacts.ts";

type Result = { output: { type: string; [key: string]: unknown }[]; structuredOutput?: unknown; isError?: boolean };
type Prepared = { result: Result } | { summary: string };

/** What the tools take of `computerTools`. */
export type HostedKit = {
	root: string;
	outpostTargetSchema: any;
	tool(name: string, description: string, parameters: any, execute: (args: any, api: any, context: any) => Promise<Result>, replay?: "safe" | "unsafe"): unknown;
	/** Authorizes `p` and acquires the exact bound Outpost pinned to `(outpostId, incarnation)`. */
	useOutpost(api: any, rawTarget: unknown, capability: string): Promise<{ computer: Computer; outpost: ImageArtifactOutpost }>;
	gatedOutpost(
		api: any,
		rawTarget: unknown,
		g: {
			action: string;
			tool: string;
			resource?: Record<string, string>;
			args: Record<string, unknown>;
			prepare?: () => Promise<Prepared>;
			run: (computer: Computer, outpost: ImageArtifactOutpost) => Promise<{ text: string; isError?: boolean; structuredOutput?: unknown }>;
		},
	): Promise<Result>;
	caller(api: any): Promise<{ app: App; p: Principal }>;
	confined(...paths: unknown[]): Result | null;
};

const MAX_FILES = 100;
const PART = 524_288;
const EXCLUDED = ["**/node_modules", "**/.git"];
const text = (s: string, isError = false): Result => ({ output: [{ type: "text", text: s }], ...(isError ? { isError } : {}) });

const HOW = (root: string) =>
	`An app with a backend is a folder on the bound Outpost (${root}/…) with a ${MANIFEST_FILE} at its root: {"backend": {"command": "node server.js", "install": "npm ci"}}. command starts the backend, from a copy of the folder, and it must listen on 127.0.0.1 at the port in $PORT; install runs first, in the same copy (a copy has no node_modules or .git, so install what it needs there). The app is its frontend and its backend in one folder: whatever the backend answers at / is the app's page, shown beside the chat. Use relative addresses in the page (fetch("api/items"), not fetch("/api/items")), because it isn't served from the root of an address. The page runs in a sandbox and can reach only its own backend. The backend keeps what it needs in $PIM_APP_DATA, a folder that stays across versions. The folder may hold up to ${MAX_FILES} files. Who may open it is the manifest's "access": "owner" (the default; only the person), "circles" (the people in the circles the person shares it with, who sign in to Pim) or "public" (anyone with the address, signed in or not); the last two work only where this Pim has an address for apps of their own, and the person is told what you give as access when they approve.`;

/** A file of the Outpost as a version holds it: its text, or `pim-binary:` and its bytes when it is not text. */
async function readOne(computer: Computer, path: string): Promise<string> {
	const parts: Buffer[] = [];
	for (let offset = 0; ; ) {
		const { data, size } = await computer.call<{ data: string; size: number }>("read", { path, offset, length: PART });
		const bytes = Buffer.from(data, "base64");
		if (bytes.length === 0) break;
		parts.push(bytes);
		offset += bytes.length;
		if (offset >= size) break;
	}
	const whole = Buffer.concat(parts);
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(whole);
	} catch {
		return binaryValue(whole);
	}
}

/** The files of a folder on the Outpost, by path relative to it, without what a release installs or a repository keeps. Refused past `MAX_FILES + 1` files, with what to do. */
async function readFolder(computer: Computer, folder: string): Promise<AppFiles> {
	const found = await computer.call<{ path: string; type: string }[]>("find", { pattern: "**", path: folder, limit: MAX_FILES + 2, exclude: EXCLUDED });
	const paths = found.filter((f) => f.type === "file").map((f) => f.path);
	if (paths.length > MAX_FILES + 1) throw new Error(`${folder} has more than ${MAX_FILES} files, the most an app holds. Leave out what's built or installed there: a release installs its own, with "backend".install.`);
	const files: AppFiles = {};
	for (const path of paths) if (path.startsWith(`${folder}/`)) files[path.slice(folder.length + 1)] = await readOne(computer, path);
	return files;
}

export function hostedTools(kit: HostedKit): unknown[] {
	const { root, outpostTargetSchema, tool, useOutpost, gatedOutpost, caller, confined } = kit;
	const deploy = tool(
		"outpost_app_deploy",
		`Deploy an app with a backend: save a folder on the bound Outpost as a new version of an app and run its backend on that Outpost. ${HOW(root)} Give id to deploy a new version of an app you deployed before; without it a new app is made, with title as its name. Returns its reusable app link, the version and what the backend printed if it didn't start. Static computer apps use pim app open through outpost.shell instead.`,
		Type.Object({
			__outpost: outpostTargetSchema,
			path: Type.String({ minLength: 1, description: `The folder on the Outpost, under ${root}.` }),
			id: Type.Optional(Type.String({ description: "The backend app to deploy a new version of, from app_backends." })),
			title: Type.Optional(Type.String({ maxLength: 200, description: "A new app's name; the folder's name if left out." })),
			access: Type.Optional(Type.Union(ACCESS_LEVELS.map((level) => Type.Literal(level)), { description: `Who may open the app, the same as the manifest's "access", which must agree: the person reads it when they approve. "owner" if left out.` })),
		}),
		async ({ __outpost, path, id, title, access }, api) => {
			const bad = confined(path);
			if (bad) return bad;
			const folder = String(path).replace(/\/+$/, "");
			const { app, p } = await caller(api);
			return gatedOutpost(api, __outpost, {
				action: "app:deploy",
				tool: "outpost_app_deploy",
				resource: { app: id ?? "", access: access ?? "owner" },
				args: { path: folder, ...(id ? { id } : {}), ...(title ? { title } : {}), access: access ?? "owner" },
				prepare: async () => {
					const { computer, outpost } = await useOutpost(api, __outpost, "outpost_app_deploy");
					const manifest = await readOne(computer, `${folder}/${MANIFEST_FILE}`).catch(() => null);
					if (manifest === null) return { result: text(`${folder} has no ${MANIFEST_FILE}. ${HOW(root)}`, true) };
					const wanted = parseManifest(manifest).access;
					if (wanted !== (access ?? "owner")) return { result: text(`${MANIFEST_FILE} says access is "${wanted}", but this deploy asked for "${access ?? "owner"}". Give access: "${wanted}", so the person is told who will be able to open the app.`, true) };
					const known = id === undefined ? undefined : await app.apps.read(p, id).catch(() => undefined);
					const who = access === "public" ? ". Anyone with its address will be able to open it" : access === "circles" ? ". The people in the circles you share it with will be able to open it" : "";
					return { summary: `${known ? `Deploy ${folder} as a new version of ${known.title}` : `Deploy ${folder} as ${title ? `the app ${title}` : "an app"}`}, and run its backend on ${outpost.label}${who}` };
				},
				run: async (computer, outpost) => {
					const files = await readFolder(computer, folder);
					if (!(MANIFEST_FILE in files)) throw new Error(`${folder} has no ${MANIFEST_FILE}. ${HOW(root)}`);
					let made: { id: string };
					if (id !== undefined) {
						const current = await app.apps.read(p, id);
						if (current.kind !== "backend") throw new Error(`${id} is not an app with a backend. Leave id out to make a new one.`);
						const latest = (await app.apps.versions(p, id)).at(-1)!.version;
						made = await app.apps.update(p, id, { baseVersion: latest, files, deleteFiles: current.files.filter((f) => !(f in files)), ...(title ? { title } : {}) });
					} else made = await app.apps.create(p, { title: title ?? folder.slice(folder.lastIndexOf("/") + 1), kind: "backend", files });
					const go = await app.apps.backendToRun(p, made.id);
					try {
						await runBackend(computer, { id: go.id, version: go.version, files: go.files, backend: go.manifest.backend, port: go.port, secret: app.relay.appSecret(p.ownerId, go.id) });
					} catch (error) {
						throw new Error(`Saved ${go.id} version ${go.version}, but its backend didn't start: ${error instanceof Error ? error.message : String(error)}`);
					}
					await app.apps.backendRan(p, go.id, go.version, go.manifest.access, outpost.id);
					return { text: `Deployed app ${go.id}, version ${go.version}: its backend is running on ${outpost.label}. Open it: [${go.id}](/artifacts/${go.id}).` };
				},
			});
		},
	);
	const known = async (app: App, p: Principal, id: string) => app.apps.backendOf(p, id);
	const logs = tool(
		"outpost_app_logs",
		"How an app's backend is doing on the bound Outpost: whether it runs, how often it restarted, and the end of what it printed.",
		Type.Object({ __outpost: outpostTargetSchema, id: Type.String() }),
		async ({ __outpost, id }, api) => {
			const { app, p } = await caller(api);
			const info = await known(app, p, id);
			const { computer, outpost } = await useOutpost(api, __outpost, "outpost_app_logs");
			if (info.computerId && info.computerId !== outpost.id) {
				return text(`App ${id} is bound to Outpost ${info.computerId}, not ${outpost.label} (${outpost.id}). Open a context for its bound Outpost instead.`, true);
			}
			const { apps } = await computer.call<{ apps: { id: string; state: string; restarts: number }[] }>("app_status", { id: computerAppId(id) });
			const mine = apps.find((a) => a.id === computerAppId(id));
			if (!mine) return text(`This app's backend hasn't run on ${outpost.label}, or the Outpost is offline.`);
			const log = await computer.call<{ text: string }>("app_logs", { id: computerAppId(id), bytes: 8_000 }).then((r) => r.text, (error: unknown) => `(no log: ${error instanceof Error ? error.message : String(error)})`);
			return text(`${mine.state}, restarted ${mine.restarts} times, version ${info.version ?? "never run"} (on ${outpost.label}).\n${log}`);
		},
	);
	const stop = tool(
		"outpost_app_stop",
		"Stop an app's backend on the bound Outpost. The app, its versions and its data stay; outpost.appDeploy runs it again.",
		Type.Object({ __outpost: outpostTargetSchema, id: Type.String() }),
		async ({ __outpost, id }, api) => {
			const { app, p } = await caller(api);
			const info = await known(app, p, id);
			const { computer, outpost } = await useOutpost(api, __outpost, "outpost_app_stop");
			if (info.computerId && info.computerId !== outpost.id) {
				return text(`App ${id} is bound to Outpost ${info.computerId}, not ${outpost.label} (${outpost.id}). Open a context for its bound Outpost instead.`, true);
			}
			await computer.call("app_stop", { id: computerAppId(id) });
			return text(`Stopped on ${outpost.label}.`);
		},
	);
	const list = tool("app_backends", "List existing apps with a backend, with their ids, bound Outpost ids, and reusable links. Static computer apps use pim app list through outpost.shell instead.", Type.Object({}), async (_args, api) => {
		const { app, p } = await caller(api);
		const apps = (await app.apps.list(p, "")).filter((entry) => entry.kind === "backend");
		return text(JSON.stringify({ apps: apps.map((entry) => ({ ...entry, link: `/artifacts/${entry.id}` })) }));
	}, "safe");
	return [deploy, list, logs, stop];
}
