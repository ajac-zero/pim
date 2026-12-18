import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { posix } from "node:path";
import type { Principal } from "@pim/contracts/identity";
import type { Db } from "./db.ts";
import type { Relay } from "./relay.ts";
import type { Authorizer } from "./authz.ts";
import {
	BadRequestError,
	ConflictError,
	NotFoundError,
	PimError,
	RefusedError,
} from "./errors.ts";
import { type Objects, sniffImage } from "./objects.ts";
import { ComputerWorkspace, ObjectWorkspace, type SpaceWorkspace, WorkspaceConflict } from "./workspace.ts";

/** What one `pim.chat.compose` call may carry: a text, and a few attachments each as large as a file the computer moves, in all at most a mebibyte. */
export const CHAT_LIMITS = { text: 100_000, attachments: 4, attachmentBytes: 512 * 1024, totalBytes: 1024 * 1024 };
/** How often an app may put things in the person's chat: drafts, which they review, and messages sent for them, which they don't. */
const CHAT_RATES = { compose: { count: 30, ms: 60_000 }, send: { count: 5, ms: 60_000 } } as const;
const IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
/** A text type's data is the text itself; any other is base64. */
const isTextMime = (mime: string) => /^text\/[a-z0-9.+-]+$/.test(mime) || mime === "application/json";
/** What a `compose` call carries once it is checked: every attachment's bytes as base64. */
export type ChatContent = { text: string; attachments: { name: string; mime: string; data: string }[] };
const chatError = (status: 400 | 413, code: "invalid" | "too_large", message: string) => new PimError(status, code, message);

export type ComputerApp = {
	id: string;
	root: string;
	title: string;
	entry: string;
	documentRoot: string | null;
	/** The store the app was opened in: '' for Pim's own files, an Outpost id for that Outpost's, or null for a registration that predates
	 *  the column and has not been bound yet (migration 0733 binds the rows durable evidence proves; the rest bind when reopened). */
	computerId: string | null;
	link: string;
};
/** An explicitly bound Outpost, as the pinned shell broker on that Outpost hands it over: its id, and the session incarnation it was bound at. */
export type BoundOutpost = { computerId: string; incarnation?: string };
const columns = `id, root, title, entry, document_root AS "documentRoot", computer_id AS "computerId"`;
export function computerPath(value: unknown): string {
	if (
		typeof value !== "string" ||
		!value.startsWith("/workspace/") ||
		value.includes("\\") ||
		value.includes("\0") ||
		posix.normalize(value) !== value ||
		value.split("/").includes("..")
	)
		throw new BadRequestError(
			"Use a canonical absolute path under /workspace/",
		);
	return value;
}
export function relativePath(value: unknown, empty = false): string {
	if (
		typeof value !== "string" ||
		(!empty && !value) ||
		value.startsWith("/") ||
		value.includes("\\") ||
		value.includes("\0") ||
		(value !== "" && posix.normalize(value) !== value) ||
		value.split("/").some((p) => p === ".." || p === ".")
	)
		throw new BadRequestError(
			"Use a relative path within the document directory",
		);
	return value;
}
/**
 * Static apps and the documents they edit, under /workspace in exactly one store, the one the app was opened in. Registration is
 * store-scoped: the same root opened in Pim and from two Outposts is three apps, three ids and three links, and opening it in one
 * store never retargets another store's link. An app opened in Pim (from the canvas or the apps API) keeps its files in Pim's objects
 * (`./workspace.ts`) — with no computer paired, connected or passed over, and never read from or written to a computer at the same path.
 * An app opened from an Outpost's shell, bound to that Outpost by the pinned broker (`BoundOutpost`), keeps its files on that one
 * computer: served while it is connected, refused when it is not, and never from the objects. The binding is the row's `computer_id`
 * ('' for Pim, an Outpost id for its, null while a legacy registration is unbound), recorded at open; reopening in the same store keeps
 * the row and its link, and only an unbound legacy row takes the store it is reopened from. Listing and getting what was opened is only
 * the application's own record.
 */
export class ComputerApps {
	constructor(
		private db: Db,
		private relay: Relay,
		private authz: Authorizer,
		private objects: Objects,
	) {}
	/** Pim's own files for `p`: the objects under /workspace, with no computer consulted at all. */
	private pimSpace(p: Principal): SpaceWorkspace {
		return new ObjectWorkspace({ db: this.db, objects: this.objects, authz: this.authz }, p);
	}
	/** The bound Outpost's files for `p`: acquired by its recorded id and incarnation, failing closed when it has gone. */
	private async deviceSpace(p: Principal, bound: BoundOutpost, capability: string): Promise<SpaceWorkspace> {
		const computer = await this.relay.acquireTarget(p, bound, capability);
		return new ComputerWorkspace(computer);
	}
	/** The store an opened app lives in, by the binding its record carries. An unbound legacy registration (computer_id null) has no
	 *  proven store: it is refused rather than guessed, until reopened from a store, which binds it. No fallback, ever. */
	private async spaceForApp(p: Principal, app: ComputerApp, capability: string): Promise<SpaceWorkspace> {
		if (app.computerId === null)
			throw new RefusedError(
				`This app (${app.root}) was registered before apps recorded their store, and none has been proven for it since. Reopen it to bind it: from the Outpost that holds it (pim app open ${app.root}) or, if its files are Pim's, from Pim (canvas_open_app). Its link works again once bound.`,
				"unbound_app",
			);
		return app.computerId === "" ? this.pimSpace(p) : this.deviceSpace(p, { computerId: app.computerId }, capability);
	}
	/** The store an inspect or open reads: the explicitly bound Outpost's where one is named, else Pim's. Never another store's
	 *  existing registration at the same root: the entry point names the store, and each store's registration stands on its own. */
	private async spaceForRoot(p: Principal, bound: BoundOutpost | undefined, capability: string): Promise<SpaceWorkspace> {
		return bound ? this.deviceSpace(p, bound, capability) : this.pimSpace(p);
	}
	private view(row: Omit<ComputerApp, "link">): ComputerApp {
		return { ...row, link: `/computer-apps/${row.id}` };
	}
	async list(p: Principal): Promise<ComputerApp[]> {
		await this.authz.enforce(p, "api:read");
		return this.db.owner(p.ownerId, async (tx) =>
			(
				await tx.query(
					`SELECT ${columns} FROM pim_app.computer_apps ORDER BY created_at`,
				)
			).rows.map((r) => this.view(r)),
		);
	}
	async get(p: Principal, id: string): Promise<ComputerApp> {
		await this.authz.enforce(p, "api:read");
		const row = await this.db.owner(
			p.ownerId,
			async (tx) =>
				(
					await tx.query(
						`SELECT ${columns} FROM pim_app.computer_apps WHERE id=$1`,
						[id],
					)
				).rows[0],
		);
		if (!row) throw new NotFoundError("Computer app not found");
		return this.view(row);
	}
	async inspect(p: Principal, root: string, bound?: BoundOutpost) {
		root = computerPath(root);
		const space = await this.spaceForRoot(p, bound, "static app files");
		return this.inspectIn(space, root);
	}
	private async inspectIn(space: SpaceWorkspace, root: string) {
		let manifest: Record<string, unknown> = {};
		const entries = await space.staticList(root, "");
		if (entries.entries.some((e) => e.name === "pim-app.json")) {
			const file = await space.staticRead(root, "pim-app.json");
			try {
				manifest = JSON.parse(
					Buffer.from(file.data, "base64").toString("utf8"),
				);
			} catch {
				throw new BadRequestError("pim-app.json must contain valid JSON");
			}
			if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
				throw new BadRequestError("pim-app.json must be an object");
		}
		if (
			manifest.id !== undefined &&
			(typeof manifest.id !== "string" ||
				!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(manifest.id))
		)
			throw new BadRequestError("Manifest id must be a short stable name");
		const entry = relativePath(manifest.entry ?? "index.html");
		if (/[?#]/.test(entry))
			throw new BadRequestError(
				"Manifest entry cannot include a query or hash",
			);
		await space.staticRead(root, entry);
		return {
			root,
			manifestId: manifest.id as string | undefined,
			title:
				typeof manifest.title === "string"
					? manifest.title.slice(0, 200)
					: posix.basename(root),
			entry,
		};
	}
	async open(
		p: Principal,
		args: { root: string; documentRoot?: string; document?: string },
		/** The Outpost this open is explicitly bound to, where the pinned shell broker on it names it; absent, the app is Pim's. */
		bound?: BoundOutpost,
	) {
		await this.authz.enforce(p, "api:write");
		const info = await this.inspect(p, args.root, bound);
		const documentRoot = args.documentRoot
			? computerPath(args.documentRoot)
			: null;
		if (
			documentRoot &&
			(documentRoot === info.root ||
				documentRoot.startsWith(info.root + "/") ||
				info.root.startsWith(documentRoot + "/"))
		)
			throw new BadRequestError(
				"App assets and documents must use separate directories",
			);
		// The store this open names: '' for Pim, the bound Outpost's id for its. Registration is scoped by it below.
		const storeId = bound?.computerId ?? "";
		if (info.manifestId)
			await this.db.owner(p.ownerId, async (tx) => {
				await tx.query(
					"UPDATE pim_app.computer_apps SET root=$2 WHERE manifest_id=$1 AND COALESCE(computer_id,'')=$3 AND root<>$2",
					[info.manifestId, info.root, storeId],
				);
			});
		// An unbound legacy registration at this root takes the store a bound open proves it lives in, keeping its id and
		// link; a Pim open binds the same row itself, through the store key below. Bound rows of other stores are untouched.
		if (bound)
			await this.db.owner(p.ownerId, async (tx) => {
				await tx.query(
					"UPDATE pim_app.computer_apps SET computer_id=$2 WHERE root=$1 AND computer_id IS NULL AND NOT EXISTS (SELECT 1 FROM pim_app.computer_apps x WHERE x.root=$1 AND x.computer_id=$2)",
					[info.root, bound.computerId],
				);
			});
		// An unbound legacy registration at this root takes the store a bound open proves it lives in, keeping its id and
		// link; a Pim open binds the same row itself, through the store key below. Bound rows of other stores are untouched.
		if (bound)
			await this.db.owner(p.ownerId, async (tx) => {
				await tx.query(
					"UPDATE pim_app.computer_apps SET computer_id=$2 WHERE root=$1 AND computer_id IS NULL AND NOT EXISTS (SELECT 1 FROM pim_app.computer_apps x WHERE x.root=$1 AND x.computer_id=$2)",
					[info.root, bound.computerId],
				);
			});
		const row = await this.db.owner(
			p.ownerId,
			async (tx) =>
				(
					await tx.query(
						`INSERT INTO pim_app.computer_apps(id,owner_id,root,title,entry,document_root,manifest_id,computer_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(owner_id,(COALESCE(computer_id,'')),root) DO UPDATE SET manifest_id=excluded.manifest_id, title=excluded.title, entry=excluded.entry, document_root=COALESCE(excluded.document_root,computer_apps.document_root), computer_id=excluded.computer_id RETURNING ${columns}`,
						[
							randomUUID(),
							p.ownerId,
							info.root,
							info.title,
							info.entry,
							documentRoot,
							info.manifestId ?? null,
							storeId,
						],
					)
				).rows[0],
		);
		const app = this.view(row);
		if (args.document) {
			this.documentPath(app, args.document);
			app.link += `?document=${encodeURIComponent(args.document)}`;
		}
		return app;
	}
	private documentPath(app: ComputerApp, path: unknown) {
		if (!app.documentRoot)
			throw new PimError(
				400,
				"no_document_root",
				"This app has no document root; open it with a document folder (pim app open PATH --data-root DIRECTORY)",
			);
		if (path === app.documentRoot) return "";
		const full = computerPath(path);
		if (!full.startsWith(app.documentRoot + "/"))
			throw new RefusedError(
				"Path is outside the configured document root",
				"scope_denied",
			);
		return relativePath(full.slice(app.documentRoot.length + 1));
	}
	async identity(p: Principal, app: ComputerApp): Promise<string> {
		return (await (await this.spaceForApp(p, app, "files")).staticIdentity(app.root)).identity;
	}
	private recent = new Map<string, number[]>();
	/** Counts one use of `what` by this app, refusing it past its rate. */
	private rate(p: Principal, app: ComputerApp, what: keyof typeof CHAT_RATES) {
		const key = `${p.ownerId}:${app.id}:${what}`;
		const now = Date.now();
		const { count, ms } = CHAT_RATES[what];
		const times = (this.recent.get(key) ?? []).filter((t) => now - t < ms);
		if (times.length >= count) {
			this.recent.set(key, times);
			throw new PimError(429, "rate_limited", `This app can ${what === "send" ? "send" : "add to the draft"} at most ${count} times a minute`);
		}
		this.recent.set(key, [...times, now]);
	}
	/**
	 * What an app asks to put in the chat it is open beside, checked as the frame must not be trusted: the caller is the signed-in person (opening the app is their consent),
	 * the call is within its rate, and the text and every attachment are within limits and are what they say they are. Gives the content to use. Which chat is the host's
	 * to say: it is the one the app's canvas belongs to, never the frame's.
	 */
	async chat(
		p: Principal,
		id: string,
		op: string,
		args: Record<string, unknown>,
	): Promise<ChatContent & { title: string }> {
		if (p.kind !== "user")
			throw new RefusedError("Only the person, signed in to Pim in their browser, can use an app's chat access", "person_required");
		if (op !== "compose" && op !== "send") throw new BadRequestError("Unsupported chat operation");
		if (!args || typeof args !== "object" || Array.isArray(args)) throw chatError(400, "invalid", "Chat arguments must be an object");
		const app = await this.get(p, id);
		this.rate(p, app, op);
		const { text = "", attachments = [] } = args;
		if (typeof text !== "string") throw chatError(400, "invalid", "text must be a string");
		if (!Array.isArray(attachments)) throw chatError(400, "invalid", "attachments must be a list");
		let total = Buffer.byteLength(text);
		if (text.length > CHAT_LIMITS.text) throw chatError(413, "too_large", `The text is limited to ${CHAT_LIMITS.text} characters`);
		if (attachments.length > CHAT_LIMITS.attachments) throw chatError(413, "too_large", `At most ${CHAT_LIMITS.attachments} attachments`);
		const checked = attachments.map((a: Record<string, unknown>) => {
			if (!a || typeof a !== "object" || typeof a.name !== "string" || typeof a.mime !== "string" || typeof a.data !== "string")
				throw chatError(400, "invalid", "Each attachment is { name, mime, data }");
			// The name becomes a file's name in the composer: no path, no control characters.
			if (!a.name || a.name.length > 200 || /[\p{Cc}/\\]/u.test(a.name) || /^\.+$/.test(a.name))
				throw chatError(400, "invalid", "An attachment's name must be a file name of at most 200 characters");
			const textual = isTextMime(a.mime);
			if (!textual && !IMAGE_MIMES.includes(a.mime))
				throw chatError(400, "invalid", `An attachment may be an image (${IMAGE_MIMES.join(", ")}), text or JSON, not ${a.mime}`);
			// Checked before decoding, so a huge string is not made into bytes.
			if (a.data.length > (CHAT_LIMITS.attachmentBytes * 4) / 3 + 4) throw chatError(413, "too_large", `${a.name} is larger than ${CHAT_LIMITS.attachmentBytes} bytes`);
			if (!textual && !/^[A-Za-z0-9+/]*={0,2}$/.test(a.data)) throw chatError(400, "invalid", `${a.name}: data must be base64`);
			const bytes = Buffer.from(a.data, textual ? "utf8" : "base64");
			if (bytes.length > CHAT_LIMITS.attachmentBytes) throw chatError(413, "too_large", `${a.name} is larger than ${CHAT_LIMITS.attachmentBytes} bytes`);
			if (!textual && sniffImage(bytes) !== a.mime) throw chatError(400, "invalid", `${a.name} is not a ${a.mime} image`);
			total += bytes.length;
			return { name: a.name, mime: a.mime, data: bytes.toString("base64") };
		});
		if (total > CHAT_LIMITS.totalBytes) throw chatError(413, "too_large", `The text and attachments together are limited to ${CHAT_LIMITS.totalBytes} bytes`);
		if (!text.trim() && checked.length === 0) throw chatError(400, "invalid", "Give some text or an attachment");
		return { title: app.title, text, attachments: checked };
	}
	async file(
		p: Principal,
		id: string,
		op: string,
		args: Record<string, unknown>,
	) {
		if (p.kind !== "user")
			throw new RefusedError("Only the person, signed in to Pim in their browser, can use an app's file access", "person_required");
		if (!args || typeof args !== "object" || Array.isArray(args))
			throw new BadRequestError("File arguments must be an object");
		const app = await this.get(p, id);
		if (!["list", "read", "write"].includes(op))
			throw new BadRequestError("Unsupported file operation");
		const path = this.documentPath(app, args.path);
		const space = await this.spaceForApp(p, app, "files");
		if (op === "list") {
			const result = await space.staticList(app.documentRoot!, path);
			return {
				entries: result.entries.map((e) => ({
					...e,
					path: posix.join(app.documentRoot!, e.path),
				})),
			};
		}
		if (op === "read") {
			const result = await space.staticRead(app.documentRoot!, path);
			return {
				text: Buffer.from(result.data, "base64").toString("utf8"),
				revision: result.revision,
			};
		}
		if (
			typeof args.text !== "string" ||
			typeof args.expectedRevision !== "string"
		)
			throw new BadRequestError("Writes require text and expectedRevision");
		try {
			return await space.staticWrite(app.documentRoot!, path, args.text, args.expectedRevision);
		} catch (error) {
			if (error instanceof WorkspaceConflict)
				throw new ConflictError(
					"The document changed; keep your draft and reload before saving",
				);
			throw error;
		}
	}
	assetToken(owner: string, id: string, identity: string) {
		return createHmac("sha256", this.relay.appSecret(owner, id))
			.update("computer-static-assets-v1:" + identity)
			.digest("hex");
	}
	validAssetToken(owner: string, id: string, identity: string, token: string) {
		const expected = this.assetToken(owner, id, identity);
		return (
			/^[a-f0-9]{64}$/.test(token) &&
			timingSafeEqual(Buffer.from(token), Buffer.from(expected))
		);
	}
	async asset(
		owner: string,
		id: string,
		identity: string,
		token: string,
		path: string,
	) {
		if (!this.validAssetToken(owner, id, identity, token))
			throw new NotFoundError();
		const account = await this.authz.account(owner);
		if (!account || account.status !== "active" || account.role === "guest")
			throw new NotFoundError();
		const app = await this.db.owner(
			owner,
			async (tx) =>
				(
					await tx.query(
						`SELECT ${columns} FROM pim_app.computer_apps WHERE id=$1`,
						[id],
					)
				).rows[0],
		);
		if (!app) throw new NotFoundError();
		// The owner has been checked above, and the token is the app's own: the files are read as the owner's, from the one store the app was opened in.
		const space = await this.spaceForApp({ kind: "user", ownerId: account.ownerId, role: account.role, sessionId: "static-assets" }, app, "files");
		const current = await space.staticIdentity(app.root);
		if (current.identity !== identity)
			throw new RefusedError(
				"App code changed; reload the app",
				"code_changed",
			);
		const assetPath = relativePath(path);
		const result = await space.staticRead(app.root, assetPath);
		if (
			!Object.hasOwn(current.files, assetPath) ||
			current.files[assetPath] !== result.revision
		)
			throw new RefusedError(
				"App code changed while loading; reload the app",
				"code_changed",
			);
		return result;
	}
}
