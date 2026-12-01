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
	RefusedError,
} from "./errors.ts";

export type ComputerApp = {
	id: string;
	root: string;
	title: string;
	entry: string;
	documentRoot: string | null;
	requested: string[];
	grants: string[];
	grantedIdentity: string | null;
	link: string;
};
const columns = `id, root, title, entry, document_root AS "documentRoot", requested, grants, granted_identity AS "grantedIdentity"`;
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
			"Use a relative path within the granted directory",
		);
	return value;
}
export class ComputerApps {
	constructor(
		private db: Db,
		private relay: Relay,
		private authz: Authorizer,
	) {}
	private view(row: Omit<ComputerApp, "link">): ComputerApp {
		return { ...row, link: `/computer-apps/${row.id}` };
	}
	async list(p: Principal): Promise<ComputerApp[]> {
		await this.authz.enforce(p, "computer:use");
		return this.db.owner(p.ownerId, async (tx) =>
			(
				await tx.query(
					`SELECT ${columns} FROM pim_app.computer_apps ORDER BY created_at`,
				)
			).rows.map((r) => this.view(r)),
		);
	}
	async get(p: Principal, id: string): Promise<ComputerApp> {
		await this.authz.enforce(p, "computer:use");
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
	async inspect(p: Principal, root: string) {
		root = computerPath(root);
		let manifest: Record<string, unknown> = {};
		const entries = await this.relay.call<{ entries: { name: string }[] }>(
			p,
			"files",
			"static_list",
			{ root, path: "" },
		);
		if (entries.entries.some((e) => e.name === "pim-app.json")) {
			const file = await this.relay.call<{ data: string }>(
				p,
				"files",
				"static_read",
				{ root, path: "pim-app.json" },
			);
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
		const requested = manifest.capabilities ?? [];
		if (
			!Array.isArray(requested) ||
			requested.some((c) => !["files:read", "files:write"].includes(c))
		)
			throw new BadRequestError(
				"Supported capabilities are files:read and files:write",
			);
		await this.relay.call(p, "files", "static_read", { root, path: entry });
		return {
			root,
			manifestId: manifest.id as string | undefined,
			title:
				typeof manifest.title === "string"
					? manifest.title.slice(0, 200)
					: posix.basename(root),
			entry,
			requested: requested as string[],
		};
	}
	async open(
		p: Principal,
		args: { root: string; documentRoot?: string; document?: string },
	) {
		const info = await this.inspect(p, args.root);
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
		if (info.manifestId)
			await this.db.owner(p.ownerId, async (tx) => {
				await tx.query(
					"UPDATE pim_app.computer_apps SET root=$2, grants='[]', granted_identity=NULL WHERE manifest_id=$1 AND root<>$2",
					[info.manifestId, info.root],
				);
			});
		const row = await this.db.owner(
			p.ownerId,
			async (tx) =>
				(
					await tx.query(
						`INSERT INTO pim_app.computer_apps(id,owner_id,root,title,entry,document_root,requested,manifest_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(owner_id,root) DO UPDATE SET manifest_id=excluded.manifest_id, title=excluded.title, entry=excluded.entry, requested=excluded.requested, document_root=COALESCE(excluded.document_root,computer_apps.document_root), grants=CASE WHEN excluded.document_root IS NOT NULL AND excluded.document_root IS DISTINCT FROM computer_apps.document_root THEN '[]'::jsonb ELSE computer_apps.grants END, granted_identity=CASE WHEN excluded.document_root IS NOT NULL AND excluded.document_root IS DISTINCT FROM computer_apps.document_root THEN NULL ELSE computer_apps.granted_identity END RETURNING ${columns}`,
						[
							randomUUID(),
							p.ownerId,
							info.root,
							info.title,
							info.entry,
							documentRoot,
							JSON.stringify(info.requested),
							info.manifestId ?? null,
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
			throw new RefusedError(
				"This app has no configured document root",
				"capability_absent",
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
		const result = await this.relay.call<{ identity: string }>(
			p,
			"files",
			"static_identity",
			{ root: app.root },
		);
		return result.identity;
	}
	async grant(p: Principal, id: string, capabilities: string[], reviewed?: {identity:string;documentRoot:string|null}) {
		if (p.kind !== "user")
			throw new RefusedError(
				"Only the person can grant an app access to documents",
				"approval_required",
			);
		const app = await this.get(p, id);
		if (
			!Array.isArray(capabilities) ||
			capabilities.some((c) => !app.requested.includes(c))
		)
			throw new BadRequestError(
				"Grant only capabilities requested by this app",
			);
		const identity = await this.identity(p, app);
		if (!reviewed || reviewed.identity !== identity || reviewed.documentRoot !== app.documentRoot) throw new ConflictError("App code or document scope changed; reload and review access again", "code_changed");
		const updated = await this.db.owner(p.ownerId, (tx) =>
			tx.query(
				"UPDATE pim_app.computer_apps SET grants=$2, granted_identity=$3 WHERE id=$1 AND root=$4 AND document_root IS NOT DISTINCT FROM $5 AND requested=$6::jsonb",
				[id, JSON.stringify(capabilities), identity,app.root,app.documentRoot,JSON.stringify(app.requested)],
			),
		);
		if (!updated.rowCount) throw new ConflictError("App scope changed while granting access", "scope_changed");
		return this.get(p, id);
	}
	async file(
		p: Principal,
		id: string,
		op: string,
		args: Record<string, unknown>,
		frameIdentity?: string,
	) {
		if (!args || typeof args !== "object" || Array.isArray(args))
			throw new BadRequestError("File arguments must be an object");
		const app = await this.get(p, id);
		const capability = op === "write" ? "files:write" : "files:read";
		if (!["list", "read", "write"].includes(op))
			throw new BadRequestError("Unsupported file operation");
		if (!app.grants.includes(capability))
			throw new RefusedError(
				`This app needs ${capability} permission for its document root`,
				"capability_absent",
			);
		if (
			!frameIdentity ||
			frameIdentity !== app.grantedIdentity ||
			(await this.identity(p, app)) !== frameIdentity
		)
			throw new RefusedError(
				"App code changed. Review and grant document access again.",
				"code_changed",
			);
		const path = this.documentPath(app, args.path);
		if (op === "list") {
			const result = await this.relay.call<{
				entries: { path: string; name: string; type: string }[];
			}>(p, "files", "static_list", { root: app.documentRoot, path });
			return {
				entries: result.entries.map((e) => ({
					...e,
					path: posix.join(app.documentRoot!, e.path),
				})),
			};
		}
		if (op === "read") {
			const result = await this.relay.call<{ data: string; revision: string }>(
				p,
				"files",
				"static_read",
				{ root: app.documentRoot, path },
			);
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
			return await this.relay.call(p, "files", "static_write", {
				root: app.documentRoot,
				path,
				text: args.text,
				expectedRevision: args.expectedRevision,
			});
		} catch (error) {
			if ((error as { remote?: { code: string } }).remote?.code === "conflict")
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
		const computer = await this.relay.acquire(owner, "files");
		const current = await computer.call<{
			identity: string;
			files: Record<string, string>;
		}>("static_identity", { root: app.root });
		if (current.identity !== identity)
			throw new RefusedError(
				"App code changed; reload the app",
				"code_changed",
			);
		const assetPath = relativePath(path);
		const result = await computer.call<{ data: string; revision: string }>(
			"static_read",
			{ root: app.root, path: assetPath },
		);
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
