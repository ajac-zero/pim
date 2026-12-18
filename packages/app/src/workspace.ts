/**
 * The person's files under /workspace, in one of two stores that are never joined. `ObjectWorkspace` is Pim's own: the objects
 * `<owner>/files/workspace/...` (purpose `file`) in PostgreSQL and the object store, so the files screen, `generate_image`, uploads, the agent's
 * file tools, skills and Pim static apps all see the same durable files with no computer paired or online. Every default `/workspace` path means
 * this store. `ComputerWorkspace` is one explicitly bound paired `pim-computer` seen through the same operations, with the same answers
 * (`ENOENT` is a `NotFoundError`, a refused conditional write a `WorkspaceConflict`): an Outpost's files are reached only by naming that Outpost,
 * and fail closed when it is gone, never falling back to the objects or to another computer.
 *
 * A folder is only what the keys under it say, so it is made by writing a file in it and goes when its last file does. The mtime of an object is when it was first stored.
 */
import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { Principal } from "@pim/contracts/identity";
import type { Authorizer } from "./authz.ts";
import type { Db } from "./db.ts";
import { BadRequestError, ConflictError, NotFoundError, PimError } from "./errors.ts";
import { ObjectConflict, type Objects } from "./objects.ts";
import { type Computer, ComputerError } from "./relay.ts";

export const WORKSPACE_ROOT = "/workspace";
/** The most `read` gives at once, as `pim-computer` does. */
export const MAX_READ = 1_048_576;
/** The largest text the search opens: what `file_read` takes of a file. */
export const MAX_TEXT_READ = 524_288;
/** The largest file that is stored, as an upload is. */
export const MAX_FILE_BYTES = 25_000_000;
/** What one static app file may be, as it crosses to a page. */
export const MAX_STATIC_BYTES = 524_288;
const MAX_LISTED = 50_000;
const SNIFF_BYTES = 8192;
const MAX_SKILLS = 500;
const SKILL_HEAD_BYTES = 65_536;
const SKILL_DESCRIPTION_CHARS = 1024;
/** How many files a search opens before it stops, whatever it found. */
const MAX_SEARCHED = 2000;

export type FileStat = { isDirectory: boolean; size: number; sha256: string | null; mtimeMs: number };
/** `sha256` is the hash of the whole file even when only a part was read; null where it is not known. */
export type FileRead = { bytes: Uint8Array; size: number; sha256: string | null };
export type FileWritten = { path: string; sha256: string | null; size: number; mtime: number };
export type DirEntry = { name: string; size: number; isDirectory: boolean; mtimeMs: number };
export type FoundPath = { path: string; type: "file" | "dir" };
export type GrepMatch = { path: string; line: number; text: string };
export type GrepOptions = { path?: string; regex?: boolean; ignoreCase?: boolean; include?: readonly string[]; limit?: number };
export type StaticEntry = { name: string; type: "file" | "directory"; path: string };
export type StaticFile = { data: string; size: number; sha256: string; revision: string };
export type StaticWritten = FileWritten & { revision: string | null };
export type StaticIdentity = { identity: string; files: Record<string, string> };
export type SkillEntry = { name: string; description: string; path: string };
/** A built-in skill as Pim ships it: `shippedSkills()` of the server gives them. */
export type BuiltinFile = { name: string; description: string; content: string; sha256: string };

/** Why a conditional write did not happen, with what the file is now: the shape `pim-computer` answers with. */
export type FileConflict = { error: "conflict"; code: "hash_mismatch" | "missing" | "exists"; path: string; expectedHash: string; currentHash: string | null; currentSize: number | null; currentMtime: number | null };
export class WorkspaceConflict extends ConflictError {
	constructor(readonly conflict: FileConflict) {
		super(`${conflict.path} ${conflict.code === "exists" ? "already exists" : conflict.code === "missing" ? "is gone" : "changed since it was read"}`);
	}
}

/** The files as every caller sees them, in the one store the caller bound. */
export interface SpaceWorkspace {
	/** The explicitly bound computer, or null when the files are Pim's objects alone. */
	readonly computer: Computer | null;
	/** `NotFoundError` (ENOENT) where there is no such file or folder. */
	stat(path: string): Promise<FileStat>;
	read(path: string, offset?: number, length?: number): Promise<FileRead>;
	/** `expectedHash`: the hash of the file as it was read, or `"absent"` to only create it; a file that is otherwise throws `WorkspaceConflict`. Folders are made as needed. */
	write(path: string, data: Uint8Array, expectedHash?: string): Promise<FileWritten>;
	delete(path: string, recursive?: boolean): Promise<void>;
	readdir(path: string, limit?: number): Promise<DirEntry[]>;
	find(pattern: string, basePath?: string, limit?: number): Promise<FoundPath[]>;
	grep(query: string, options?: GrepOptions): Promise<GrepMatch[]>;
	staticList(root: string, path: string): Promise<{ entries: StaticEntry[] }>;
	staticRead(root: string, path: string): Promise<StaticFile>;
	/** `expectedRevision` is `"absent"` or the revision that was read: a static app's file is never written blind. */
	staticWrite(root: string, path: string, text: string, expectedRevision: string): Promise<StaticWritten>;
	staticIdentity(root: string): Promise<StaticIdentity>;
	skillsList(): Promise<SkillEntry[]>;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const enoent = (path: string) => new NotFoundError(`ENOENT: no such file or directory '${path}'`);
const keyOf = (owner: string, path: string) => `${owner}/files${path}`;

/** `path` as an absolute path under /workspace (`.`, `..`, repeated and trailing slashes resolved), or a 400. */
export function workspacePath(path: unknown): string {
	if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0")) throw new BadRequestError(`${String(path)} is not under ${WORKSPACE_ROOT}`);
	const resolved = posix.normalize(path).replace(/\/+$/, "") || "/";
	if (resolved !== WORKSPACE_ROOT && !resolved.startsWith(`${WORKSPACE_ROOT}/`)) throw new BadRequestError(`${path} is not under ${WORKSPACE_ROOT}`);
	return resolved;
}

const TYPES: Record<string, string> = {
	txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8", json: "application/json", csv: "text/csv; charset=utf-8", html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8",
	css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", ts: "text/plain; charset=utf-8", tsx: "text/plain; charset=utf-8", py: "text/plain; charset=utf-8", xml: "application/xml",
	svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf", mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav",
};
/** The content type a file is stored with, by its name. */
export const fileContentType = (name: string): string => TYPES[name.slice(name.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream";

/** A glob as the file tools read it: `*` within a segment, `**` across them, `?` one character, `{a,b}` either. */
export function globPattern(glob: string): RegExp {
	const opens = [...glob].filter((c) => c === "{").length;
	const braces = opens > 0 && opens === [...glob].filter((c) => c === "}").length;
	let source = "";
	let depth = 0;
	for (let index = 0; index < glob.length; index++) {
		const char = glob[index]!;
		if (char === "*" && glob[index + 1] === "*") {
			index++;
			if (glob[index + 1] === "/") {
				index++;
				source += "(?:.*/)?";
			} else source += ".*";
		} else if (char === "*") source += "[^/]*";
		else if (char === "?") source += "[^/]";
		else if (braces && char === "{") {
			depth++;
			source += "(?:";
		} else if (braces && char === "}" && depth > 0) {
			depth--;
			source += ")";
		} else if (braces && char === "," && depth > 0) source += "|";
		else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`);
}

/** Paths in the order a walk visits them: depth first, a folder before what is in it, siblings by name. */
const byWalk = (a: string, b: string): number => {
	const [x, y] = [a.split("/"), b.split("/")];
	for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
	return x.length - y.length;
};

/** The `name` and `description` of a SKILL.md's YAML frontmatter (plain, quoted and block scalars), read as `services/computer/pim-computer.ts` reads them. */
export function skillFrontmatter(text: string): { name?: string; description?: string } {
	const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
	if (!match) return {};
	const lines = match[1]!.split(/\r?\n/);
	const found: Record<string, string> = {};
	for (let i = 0; i < lines.length; i++) {
		const field = /^(name|description):[ \t]*(.*)$/.exec(lines[i]!);
		if (!field) continue;
		const key = field[1]!;
		const raw = field[2]!.trim();
		const more: string[] = [];
		while (i + 1 < lines.length && /^([ \t]+\S|[ \t]*$)/.test(lines[i + 1]!)) more.push(lines[++i]!.trim());
		const block = /^([>|])[+-]?\d*$/.exec(raw);
		let value: string;
		if (block) value = more.join(block[1] === ">" ? " " : "\n");
		else if (raw.startsWith('"')) value = (() => { try { return JSON.parse(raw) as string; } catch { return raw.replace(/^"|"$/g, ""); } })();
		else if (raw.startsWith("'")) value = raw.replace(/^'|'$/g, "").replace(/''/g, "'");
		else value = [raw.replace(/\s+#.*$/, ""), ...more].join(" ");
		found[key] = value.replace(/\s+/g, " ").trim();
	}
	return { ...(found.name ? { name: found.name } : {}), ...(found.description ? { description: found.description } : {}) };
}

/** A static app's root, as `computerPath` of `./computer-apps.ts` has it: canonical, under /workspace/. */
function staticRoot(root: unknown): string {
	if (typeof root !== "string" || !root.startsWith(`${WORKSPACE_ROOT}/`) || root.includes("\\") || root.includes("\0") || posix.normalize(root) !== root || root.split("/").includes("..")) throw new BadRequestError("Use a canonical absolute path under /workspace/");
	return root;
}
/** A path within a static app's root, with no way out of it. */
function staticChild(root: string, child: unknown): string {
	if (typeof child !== "string" || child.includes("\0") || child.includes("\\") || child.startsWith("/") || child.split("/").some((part) => part === ".." || part === ".")) throw new BadRequestError("App paths must be relative to the granted folder without traversal");
	const parts = child.split("/").filter(Boolean);
	return parts.length ? posix.join(root, ...parts) : root;
}
const staticExpectation = (value: unknown): string => {
	if (typeof value !== "string" || !/^(absent|[a-f0-9]{64})$/.test(value)) throw new BadRequestError("A conditional revision is required for app writes");
	return value;
};

/** Folders first, then by name. */
const orderEntries = (entries: DirEntry[]): DirEntry[] => entries.sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1));
const bySkill = (a: SkillEntry, b: SkillEntry) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.path < b.path ? -1 : 1);

/** The frontmatter of the SKILL.md files read so far, by the hash of the file. */
const frontmatters = new Map<string, { name?: string; description?: string }>();

type Listed = { path: string; size: number; sha256: string; at: number };
type TreeEntry = { type: "file" | "dir"; file?: Listed };

/** The files as the objects `<owner>/files/workspace/...`. */
export class ObjectWorkspace implements SpaceWorkspace {
	readonly computer = null;
	readonly #owner: string;
	/** The built-in skills a person has not written themselves are read, listed and found as if their folders were here. */
	readonly #builtins: readonly BuiltinFile[];
	readonly #virtual = new Map<string, { bytes: Uint8Array; sha256: string }>();

	readonly #allowed = new Set<string>();
	private readonly db: Db;
	private readonly objects: Objects;
	private readonly authz: Authorizer;

	/** The host reading for the agent's prompt, or for what a message is told of, asks nothing of the principal: it is no act of theirs, and leaves no audit row. */
	readonly #trusted: boolean;

	constructor(deps: { db: Db; objects: Objects; authz: Authorizer }, private readonly p: Principal, options: { builtins?: readonly BuiltinFile[]; trusted?: boolean } = {}) {
		this.#trusted = options.trusted === true;
		this.db = deps.db;
		this.objects = deps.objects;
		this.authz = deps.authz;
		this.#owner = p.ownerId;
		this.#builtins = options.builtins ?? [];
		for (const skill of this.#builtins) this.#virtual.set(`${WORKSPACE_ROOT}/skills/${skill.name}/SKILL.md`, { bytes: Buffer.from(skill.content), sha256: skill.sha256 });
	}

	/** Whoever asks may read, or write, the owner's files; asked once of each for this workspace. */
	async #may(action: "api:read" | "api:write"): Promise<void> {
		if (this.#trusted || this.#allowed.has(action)) return;
		await this.authz.enforce(this.p, action);
		this.#allowed.add(action);
	}

	async #row(path: string): Promise<Listed | undefined> {
		const row = await this.db.owner(this.#owner, async (tx) => (await tx.query("SELECT size, sha256, created_at FROM pim_app.objects WHERE key = $1 AND purpose = 'file' AND deleted_at IS NULL", [keyOf(this.#owner, path)])).rows[0] as { size: string; sha256: string; created_at: Date } | undefined);
		return row && { path, size: Number(row.size), sha256: row.sha256, at: row.created_at.getTime() };
	}

	/** Every stored file under a folder (not the built-in ones), in key order. */
	async #stored(dir: string): Promise<Listed[]> {
		const prefix = `${keyOf(this.#owner, dir)}/`;
		const rows = (await this.db.owner(this.#owner, async (tx) => (await tx.query("SELECT key, size, sha256, created_at FROM pim_app.objects WHERE purpose = 'file' AND deleted_at IS NULL AND left(key, length($1)) = $1 ORDER BY key LIMIT $2", [prefix, MAX_LISTED])).rows)) as { key: string; size: string; sha256: string; created_at: Date }[];
		const strip = `${this.#owner}/files`.length;
		return rows.map((r) => ({ path: r.key.slice(strip), size: Number(r.size), sha256: r.sha256, at: r.created_at.getTime() }));
	}

	/** Every file under a folder, the built-in skills nobody wrote included. */
	async #files(dir: string): Promise<Listed[]> {
		const files = await this.#stored(dir);
		const have = new Set(files.map((f) => f.path));
		for (const [path, v] of this.#virtual) if (path.startsWith(`${dir}/`) && !have.has(path)) files.push({ path, size: v.bytes.length, sha256: v.sha256, at: 0 });
		return files;
	}

	async #isDirectory(path: string): Promise<boolean> {
		const prefix = `${keyOf(this.#owner, path)}/`;
		const stored = await this.db.owner(this.#owner, async (tx) => (await tx.query("SELECT 1 FROM pim_app.objects WHERE purpose = 'file' AND deleted_at IS NULL AND left(key, length($1)) = $1 LIMIT 1", [prefix])).rowCount);
		return !!stored || [...this.#virtual.keys()].some((v) => v.startsWith(`${path}/`));
	}

	async stat(path: string): Promise<FileStat> {
		await this.#may("api:read");
		path = workspacePath(path);
		if (path === WORKSPACE_ROOT) return { isDirectory: true, size: 0, sha256: null, mtimeMs: 0 };
		const row = await this.#row(path);
		if (row) return { isDirectory: false, size: row.size, sha256: row.sha256, mtimeMs: row.at };
		const built = this.#virtual.get(path);
		if (built) return { isDirectory: false, size: built.bytes.length, sha256: built.sha256, mtimeMs: 0 };
		if (await this.#isDirectory(path)) return { isDirectory: true, size: 0, sha256: null, mtimeMs: 0 };
		throw enoent(path);
	}

	async read(path: string, offset = 0, length = MAX_READ): Promise<FileRead> {
		await this.#may("api:read");
		path = workspacePath(path);
		length = Math.min(length, MAX_READ);
		if (length <= 0 && path !== WORKSPACE_ROOT) {
			const { size, sha256: hash } = await this.stat(path);
			return { bytes: new Uint8Array(), size, sha256: hash };
		}
		if (path !== WORKSPACE_ROOT) {
			try {
				const served = await this.objects.serve(this.p, keyOf(this.#owner, path), `bytes=${offset}-${offset + length - 1}`, { trusted: this.#trusted });
				const total = served.status === 200 ? Number(served.headers["content-length"]) : Number(/\/(\d+)$/.exec(served.headers["content-range"] ?? "")?.[1] ?? served.body.length);
				return { bytes: served.status === 416 ? new Uint8Array() : served.body, size: total, sha256: served.headers.etag?.replace(/"/g, "") ?? null };
			} catch (error) {
				if (!(error instanceof NotFoundError)) throw error;
			}
			const built = this.#virtual.get(path);
			if (built) return { bytes: built.bytes.slice(offset, offset + length), size: built.bytes.length, sha256: built.sha256 };
		}
		if (path === WORKSPACE_ROOT || (await this.#isDirectory(path))) throw new PimError(400, "is_directory", `EISDIR: illegal operation on a directory, read '${path}'`);
		throw enoent(path);
	}

	async write(path: string, data: Uint8Array, expectedHash?: string): Promise<FileWritten> {
		await this.#may("api:write");
		path = workspacePath(path);
		if (path === WORKSPACE_ROOT || (await this.#isDirectory(path))) throw new PimError(400, "is_directory", `EISDIR: illegal operation on a directory, open '${path}'`);
		if (data.length > MAX_FILE_BYTES) throw new PimError(413, "too_large", `A file can be at most ${MAX_FILE_BYTES} bytes`);
		const parents: string[] = [];
		for (let dir = posix.dirname(path); dir !== WORKSPACE_ROOT; dir = posix.dirname(dir)) parents.push(keyOf(this.#owner, dir));
		if (parents.length && (await this.db.owner(this.#owner, async (tx) => (await tx.query("SELECT 1 FROM pim_app.objects WHERE key = ANY($1) AND purpose = 'file' AND deleted_at IS NULL LIMIT 1", [parents])).rowCount))) throw new PimError(400, "not_directory", `ENOTDIR: not a directory, open '${path}'`);
		try {
			await this.objects.put(this.p, { bytes: data, contentType: fileContentType(posix.basename(path)), purpose: "file", key: keyOf(this.#owner, path), ...(expectedHash !== undefined ? { expect: expectedHash } : {}) });
		} catch (error) {
			if (!(error instanceof ObjectConflict)) throw error;
			const code = error.current === null ? "missing" : error.expected === "absent" ? "exists" : "hash_mismatch";
			throw new WorkspaceConflict({ error: "conflict", code, path, expectedHash: error.expected, currentHash: error.current?.sha256 ?? null, currentSize: error.current?.size ?? null, currentMtime: error.current?.at.getTime() ?? null });
		}
		return { path, sha256: sha256(data), size: data.length, mtime: Date.now() };
	}

	async delete(path: string, recursive = false): Promise<void> {
		await this.#may("api:write");
		path = workspacePath(path);
		if (path === WORKSPACE_ROOT) throw new PimError(403, "forbidden", `EPERM: ${WORKSPACE_ROOT} itself can't be deleted`);
		const inside = await this.#stored(path);
		const exact = await this.#row(path);
		if (!exact && inside.length === 0) throw enoent(path);
		if (!exact && !recursive) throw new PimError(400, "is_directory", `${path} is a folder: delete it with recursive: true to delete everything in it.`);
		for (const file of [...(exact ? [exact] : []), ...(recursive ? inside : [])]) await this.objects.delete(this.p, keyOf(this.#owner, file.path));
	}

	async readdir(path: string, limit?: number): Promise<DirEntry[]> {
		await this.#may("api:read");
		path = workspacePath(path);
		if (!(await this.stat(path)).isDirectory) throw new PimError(400, "not_directory", `ENOTDIR: not a directory, scandir '${path}'`);
		const entries = new Map<string, DirEntry>();
		for (const file of await this.#files(path)) {
			const [name, ...more] = file.path.slice(path.length + 1).split("/");
			const known = entries.get(name!);
			if (more.length === 0) {
				if (!known) entries.set(name!, { name: name!, size: file.size, isDirectory: false, mtimeMs: file.at });
			} else entries.set(name!, { name: name!, size: 0, isDirectory: true, mtimeMs: Math.max(known?.mtimeMs ?? 0, file.at) });
		}
		return orderEntries([...entries.values()]).slice(0, limit);
	}

	/** The files and folders under `base`, by their path from it. */
	async #tree(base: string): Promise<Map<string, TreeEntry>> {
		if (!(await this.stat(base)).isDirectory) throw new PimError(400, "not_directory", `ENOTDIR: not a directory, scandir '${base}'`);
		const tree = new Map<string, TreeEntry>();
		for (const file of await this.#files(base)) {
			const relative = file.path.slice(base.length + 1);
			const parts = relative.split("/");
			for (let i = 1; i < parts.length; i++) tree.set(parts.slice(0, i).join("/"), { type: "dir" });
			tree.set(relative, { type: "file", file });
		}
		return tree;
	}

	async find(pattern: string, basePath: string = WORKSPACE_ROOT, limit?: number): Promise<FoundPath[]> {
		await this.#may("api:read");
		const base = workspacePath(basePath);
		const glob = globPattern(pattern);
		const tree = await this.#tree(base);
		return [...tree.keys()].filter((relative) => glob.test(relative)).sort(byWalk).slice(0, limit).map((relative) => ({ path: posix.join(base, relative), type: tree.get(relative)!.type }));
	}

	async grep(query: string, options: GrepOptions = {}): Promise<GrepMatch[]> {
		await this.#may("api:read");
		const base = workspacePath(options.path ?? WORKSPACE_ROOT);
		const matcher = new RegExp(options.regex === true ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), options.ignoreCase === true ? "i" : "");
		const include = options.include?.map(globPattern);
		const target = await this.stat(base);
		const candidates: { path: string; size: number }[] = [];
		if (target.isDirectory) {
			for (const [relative, entry] of await this.#tree(base)) if (entry.type === "file" && (!include || include.some((glob) => glob.test(relative)))) candidates.push({ path: posix.join(base, relative), size: entry.file!.size });
		} else candidates.push({ path: base, size: target.size });
		candidates.sort((a, b) => byWalk(a.path, b.path));
		const matches: GrepMatch[] = [];
		let opened = 0;
		for (const { path, size } of candidates) {
			if (size > MAX_TEXT_READ || ++opened > MAX_SEARCHED) continue;
			const bytes = (await this.read(path, 0, MAX_TEXT_READ).catch(() => null))?.bytes;
			if (!bytes || bytes.subarray(0, SNIFF_BYTES).includes(0)) continue;
			const lines = Buffer.from(bytes).toString("utf8").split(/\r?\n/);
			for (let index = 0; index < lines.length; index++) if (matcher.test(lines[index]!)) matches.push({ path, line: index + 1, text: lines[index]! });
			if (matches.length >= (options.limit ?? Number.POSITIVE_INFINITY)) break;
		}
		return matches.slice(0, options.limit);
	}

	// ---- static apps and documents: a folder of the files, read through a root that cannot be left ----

	async staticList(root: string, path: string): Promise<{ entries: StaticEntry[] }> {
		const entries = await this.readdir(staticChild(staticRoot(root), path));
		return { entries: entries.map((e): StaticEntry => ({ name: e.name, type: e.isDirectory ? "directory" : "file", path: [path, e.name].filter(Boolean).join("/") })).sort((a, b) => a.name.localeCompare(b.name)) };
	}

	async staticRead(root: string, path: string): Promise<StaticFile> {
		const file = staticChild(staticRoot(root), path);
		const stat = await this.stat(file);
		if (stat.isDirectory) throw new BadRequestError("App assets must be regular files");
		if (stat.size > MAX_STATIC_BYTES) throw new PimError(413, "too_large", "App file exceeds the 512 KiB transport limit");
		const { bytes, sha256: hash } = await this.read(file, 0, MAX_STATIC_BYTES);
		const revision = hash ?? sha256(bytes);
		return { data: Buffer.from(bytes).toString("base64"), size: bytes.length, sha256: revision, revision };
	}

	async staticWrite(root: string, path: string, text: string, expectedRevision: string): Promise<StaticWritten> {
		const file = staticChild(staticRoot(root), path);
		const expected = staticExpectation(expectedRevision);
		const data = Buffer.from(text);
		if (data.length > MAX_STATIC_BYTES) throw new PimError(413, "too_large", "App file exceeds the 512 KiB transport limit");
		const written = await this.write(file, data, expected);
		return { ...written, revision: written.sha256 };
	}

	/** A hash over every folder and file under the root, made as `pim-computer` makes it, and each file's own hash. */
	async staticIdentity(root: string): Promise<StaticIdentity> {
		await this.#may("api:read");
		const tree = await this.#tree(staticRoot(root));
		if (tree.size >= 4096) throw new PimError(413, "too_large", "App folder identity exceeds the entry or path limit");
		const hash = createHash("sha256");
		const files: Record<string, string> = Object.create(null);
		let bytes = 0;
		let pathBytes = 0;
		hash.update(JSON.stringify(["", "directory"]));
		for (const relative of [...tree.keys()].sort(byWalk)) {
			const entry = tree.get(relative)!;
			pathBytes += Buffer.byteLength(relative);
			if (pathBytes > 131_072) throw new PimError(413, "too_large", "App folder identity exceeds the entry or path limit");
			if (entry.type === "dir") hash.update(JSON.stringify([relative, "directory"]));
			else {
				if (entry.file!.size > 4_194_304) throw new PimError(413, "too_large", "App file exceeds the 512 KiB transport limit");
				bytes += entry.file!.size;
				if (bytes > 33_554_432) throw new PimError(413, "too_large", "App folders are limited to 32 MiB");
				files[relative] = entry.file!.sha256;
				hash.update(JSON.stringify([relative, "file", entry.file!.sha256]));
			}
		}
		return { identity: hash.digest("hex"), files };
	}

	// ---- skills ----

	/** `/workspace/skills/<name>/SKILL.md` of every skill written here, and each built-in skill nobody wrote. */
	async skillsList(builtins: readonly BuiltinFile[] = this.#builtins): Promise<SkillEntry[]> {
		await this.#may("api:read");
		const folder = new RegExp(`^${WORKSPACE_ROOT}/skills/([^/.][^/]*)/SKILL\\.md$`);
		const found: SkillEntry[] = [];
		for (const file of (await this.#stored(`${WORKSPACE_ROOT}/skills`)).filter((f) => folder.test(f.path)).slice(0, MAX_SKILLS)) {
			// What a SKILL.md says of itself is a function of its bytes, so it is read once for each version of it.
			let named = frontmatters.get(file.sha256);
			if (!named) {
				const head = await this.read(file.path, 0, SKILL_HEAD_BYTES).catch(() => null);
				if (!head) continue;
				named = skillFrontmatter(Buffer.from(head.bytes).toString("utf8"));
				if (frontmatters.size >= 2000) frontmatters.clear();
				frontmatters.set(file.sha256, named);
			}
			found.push({ name: named.name ?? folder.exec(file.path)![1]!, description: (named.description ?? "").slice(0, SKILL_DESCRIPTION_CHARS), path: file.path });
		}
		const have = new Set(found.map((s) => s.path));
		for (const skill of builtins) {
			const path = `${WORKSPACE_ROOT}/skills/${skill.name}/SKILL.md`;
			if (!have.has(path)) found.push({ name: skill.name, description: skill.description.slice(0, SKILL_DESCRIPTION_CHARS), path });
		}
		return found.sort(bySkill);
	}
}

/** A failure of the computer as the workspace answers it: a missing file is a `NotFoundError`, a refused conditional write a `WorkspaceConflict`. */
function fromComputer(error: unknown): never {
	if (error instanceof ComputerError) {
		const code = error.remote?.code;
		if (code === "ENOENT") throw new NotFoundError(error.message);
		if (code === "conflict" && error.remote?.conflict) throw new WorkspaceConflict(error.remote.conflict as FileConflict);
	}
	throw error;
}

/** A paired `pim-computer`'s files. */
export class ComputerWorkspace implements SpaceWorkspace {
	constructor(readonly computer: Computer) {}

	async #call<T>(op: string, args: Record<string, unknown>, timeoutMs?: number): Promise<T> {
		try {
			return await this.computer.call<T>(op, args, timeoutMs);
		} catch (error) {
			return fromComputer(error);
		}
	}

	async stat(path: string): Promise<FileStat> {
		const s = await this.#call<{ isDirectory: boolean; size: number; sha256: string | null; mtime: number }>("stat", { path: workspacePath(path) });
		return { isDirectory: s.isDirectory, size: s.size, sha256: s.sha256 ?? null, mtimeMs: s.mtime };
	}

	async read(path: string, offset = 0, length = MAX_READ): Promise<FileRead> {
		const r = await this.#call<{ data: string; size: number }>("read", { path: workspacePath(path), offset, length });
		const bytes = Buffer.from(r.data, "base64");
		return { bytes, size: r.size, sha256: offset === 0 && bytes.length === r.size ? sha256(bytes) : null };
	}

	async write(path: string, data: Uint8Array, expectedHash?: string): Promise<FileWritten> {
		path = workspacePath(path);
		await this.#call("mkdir", { path: posix.dirname(path), recursive: true });
		const r = await this.#call<{ sha256: string | null; size: number; mtime: number } | null>("write", { path, data: Buffer.from(data).toString("base64"), ...(expectedHash ? { expectedHash } : {}) });
		return { path, sha256: r?.sha256 ?? null, size: r?.size ?? data.length, mtime: r?.mtime ?? Date.now() };
	}

	async delete(path: string, recursive = false): Promise<void> {
		await this.#call("rm", { path: workspacePath(path), recursive });
	}

	async readdir(path: string, limit?: number): Promise<DirEntry[]> {
		const entries = await this.#call<{ name: string; size: number; isDirectory: boolean; mtime: number }[]>("readdir", { path: workspacePath(path), ...(limit ? { limit } : {}) });
		return entries.map((e) => ({ name: e.name, size: e.size, isDirectory: e.isDirectory, mtimeMs: e.mtime }));
	}

	find(pattern: string, basePath: string = WORKSPACE_ROOT, limit?: number): Promise<FoundPath[]> {
		return this.#call("find", { pattern, path: workspacePath(basePath), ...(limit ? { limit } : {}) });
	}

	grep(query: string, options: GrepOptions = {}): Promise<GrepMatch[]> {
		return this.#call("grep", { query, path: workspacePath(options.path ?? WORKSPACE_ROOT), regex: options.regex === true, ignoreCase: options.ignoreCase === true, ...(options.include ? { include: options.include } : {}), ...(options.limit ? { limit: options.limit } : {}) });
	}

	staticList(root: string, path: string): Promise<{ entries: StaticEntry[] }> {
		return this.#call("static_list", { root, path });
	}

	staticRead(root: string, path: string): Promise<StaticFile> {
		return this.#call("static_read", { root, path });
	}

	staticWrite(root: string, path: string, text: string, expectedRevision: string): Promise<StaticWritten> {
		return this.#call("static_write", { root, path, text, expectedRevision });
	}

	staticIdentity(root: string): Promise<StaticIdentity> {
		return this.#call("static_identity", { root });
	}

	async skillsList(): Promise<SkillEntry[]> {
		return (await this.#call<{ skills: SkillEntry[] }>("skills_list", {}, 5_000)).skills;
	}
}
