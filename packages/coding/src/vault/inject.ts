import { WORKSPACE_ROOT, type Workspace, WorkspaceFileError, type WorkspaceRef, workspaceRoot } from "../workspace/types";
import { ArchiveError, type ArchiveFile, MAX_ARCHIVE_BYTES, packArchive } from "./archive";
import { HARNESS_FILES, type Harness, isLoginHarness, type LoginHarness } from "@pim/shared/harnesses";
import type { CodingVault, Ownership, VaultEntry } from "./vault";
import type { VaultWriteResult } from "./store";

/**
 * Puts a person's harness login (./vault.ts) into one of their workspaces
 * before the harness runs, and keeps what the CLI changed, such as refreshed
 * tokens, afterwards. Both refuse a workspace whose session isn't one of the
 * person's own coding threads, so one person's login never reaches another
 * person's workspace.
 *
 * The files go in the CLI's config directory under the workspace's home,
 * which is the workspace root, outside the repository's checkout; a harness
 * run points the CLI at it with `harnessEnv`. After the run they are
 * removed again, so they don't sit in the workspace, or its snapshots,
 * between runs.
 */

/** The home the harnesses' config directories are in. */
export const HARNESS_HOME = WORKSPACE_ROOT;

/** Where a harness's config directory is in a workspace. */
export function harnessConfigDir(harness: LoginHarness, home = HARNESS_HOME): string {
	return `${home}/${HARNESS_FILES[harness].dir}`;
}

/** The environment a harness run sets, so the CLI finds its config directory; none for an API-key harness, which keeps no files, nor for a CLI that finds its directory under `HOME`. */
export function harnessEnv(harness: Harness, home = HARNESS_HOME): Record<string, string> {
	if (!isLoginHarness(harness)) return {};
	const { env } = HARNESS_FILES[harness];
	return env ? { [env]: harnessConfigDir(harness, home) } : {};
}

/** A workspace, and the person it is being used for. */
export type HarnessTarget = { readonly userId: string; readonly ref: WorkspaceRef; readonly workspace: Workspace };

/** The workspace isn't one of the person's coding threads. */
export class VaultOwnershipError extends Error {
	constructor() {
		super("This workspace isn't one of this person's coding threads, so their harness logins can't go in it");
		this.name = "VaultOwnershipError";
	}
}

/** What `restoreHarnessCredentials` put in a workspace, to hand to `writeBackHarnessCredentials` after the run. */
export type Restored = {
	readonly userId: string;
	readonly sessionId: string;
	readonly harness: LoginHarness;
	/** The entry's version when read: the write-back is refused if it has moved on. */
	readonly version: number;
	/** Whether a login was put in. */
	readonly connected: boolean;
	/** The SHA-256 of the archive as written, or null when none was, to tell whether the CLI changed anything. */
	readonly fingerprint: string | null;
	/** For a harness kept in step by its login file alone (`LOGIN_ALONE`): the SHA-256 of that file as last put in or saved. */
	readonly login?: string;
};

/** What a write-back did: kept a changed login, found nothing changed or nothing there, was refused for an unsafe file, or lost to a login saved later (a stale one is never kept over it). */
export type WriteBack = { readonly outcome: "saved" | "unchanged" | "absent" | "refused" | "conflict"; readonly version: number };

async function assertOwned(owns: Ownership, target: HarnessTarget): Promise<void> {
	if (typeof target.userId !== "string" || target.userId === "" || !(await owns(target.userId, target.ref.sessionId))) throw new VaultOwnershipError();
}

/** Files are written for their owner alone. */
const ownerOnly = (mode: number) => mode & 0o700 || 0o600;

async function fingerprint(archive: Uint8Array): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", archive as BufferSource));
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Removes a harness's allowlisted files; a symlink is removed itself, never what it points to. */
async function clear(workspace: Workspace, harness: LoginHarness): Promise<void> {
	const root = workspaceRoot(workspace);
	const home = await workspace.list(root);
	const dir = home.find((entry) => entry.name === HARNESS_FILES[harness].dir);
	if (!dir) return;
	if (dir.type !== "dir") {
		await workspace.remove(harnessConfigDir(harness, root));
		return;
	}
	for (const path of HARNESS_FILES[harness].files) {
		try {
			await workspace.remove(`${harnessConfigDir(harness, root)}/${path}`);
		} catch (error) {
			if (!(error instanceof WorkspaceFileError)) throw error;
		}
	}
}

/** Writes an entry's files into the workspace, each moved into place whole (a CLI that reads one while it is replaced never sees half of it), and returns the fingerprint of what was written. */
async function install(workspace: Workspace, harness: LoginHarness, entry: readonly ArchiveFile[]): Promise<string> {
	const files = entry.map((file) => ({ ...file, mode: ownerOnly(file.mode) }));
	for (const file of files) await workspace.writeFile(`${harnessConfigDir(harness, workspaceRoot(workspace))}/${file.path}`, file.data, file.mode);
	return fingerprint(packArchive(files, HARNESS_FILES[harness].files));
}

/**
 * Puts the person's login for `harness` into their workspace, replacing
 * whatever of its allowlisted files was there; with no login, it only
 * clears them. Throws `VaultOwnershipError` for someone else's workspace.
 */
export async function restoreHarnessCredentials(vault: CodingVault, owns: Ownership, target: HarnessTarget, harness: LoginHarness): Promise<Restored> {
	await assertOwned(owns, target);
	const entry = await vault.load(target.userId, harness);
	await clear(target.workspace, harness);
	const restored = { userId: target.userId, sessionId: target.ref.sessionId, harness, version: entry.version };
	if (!entry.files) return { ...restored, connected: false, fingerprint: null };
	const installed = await install(target.workspace, harness, entry.files);
	console.info(JSON.stringify({ event: "pim.coding.vault_restored", user: target.userId, session: target.ref.sessionId, harness, version: entry.version }));
	return { ...restored, connected: true, fingerprint: installed, login: await loginPrint(harness, entry.files) };
}

/** The file of each harness's login that holds its credential, for the harnesses whose file `loginProblem` and `loginFreshness` can read. */
const LOGIN_FILE: { readonly [H in LoginHarness]?: string } = { "claude-code": ".credentials.json", muse: "muse/auth.json", antigravity: "antigravity-cli/antigravity-oauth-token" };

/**
 * The harnesses whose CLI rewrites other files of its login while it runs, with the login untouched (Claude Code writes `.claude.json` as it
 * starts and goes on). Between runs that share the login, only the login file is compared and moved: the other files are each run's own until
 * its write-back, so one run's state isn't saved every few seconds and written over another's.
 */
const LOGIN_ALONE: ReadonlySet<LoginHarness> = new Set(["claude-code"]);

/** The fingerprint of the login file alone, for a harness in `LOGIN_ALONE`, and undefined for one whose files are compared together. */
async function loginPrint(harness: LoginHarness, files: readonly ArchiveFile[]): Promise<string | undefined> {
	if (!LOGIN_ALONE.has(harness)) return undefined;
	const file = files.find((each) => each.path === LOGIN_FILE[harness]);
	return file && fingerprint(file.data);
}

/** Puts the vault's login over the one a run has (for a harness in `LOGIN_ALONE`, its login file only), and returns what to compare the workspace with from now on. */
async function replaceLogin(workspace: Workspace, restored: Restored, files: readonly ArchiveFile[]): Promise<Pick<Restored, "fingerprint" | "login">> {
	const { harness } = restored;
	if (!LOGIN_ALONE.has(harness)) return { fingerprint: await install(workspace, harness, files) };
	await install(workspace, harness, files.filter((file) => file.path === LOGIN_FILE[harness]));
	return { fingerprint: restored.fingerprint, login: await loginPrint(harness, files) };
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const filled = (value: unknown) => typeof value === "string" && value.trim() !== "";

/** A harness's login file as JSON, or null when it isn't there or isn't one whole JSON document (a CLI that writes in place leaves an empty or cut-off file for a moment). */
function loginJson(harness: LoginHarness, files: readonly ArchiveFile[]): Json | null {
	const file = files.find((each) => each.path === LOGIN_FILE[harness]);
	if (!file) return null;
	try {
		const value: unknown = JSON.parse(new TextDecoder().decode(file.data));
		return isObject(value) ? value : null;
	} catch {
		return null;
	}
}

/**
 * Why `files` are no login a CLI could start with, for Claude Code, Muse Code and Antigravity, or null when they are one (and for a harness this doesn't check).
 * When the server refuses Claude Code's refresh token, as it does one another run already spent, the CLI blanks both tokens in its file.
 * Antigravity's `agy` rewrites its token file in place, so two processes that refresh together can leave `{"token":null}` or a cut-off file
 * (google-antigravity/antigravity-cli#2098, #2111); a login like that is never kept, and the last good one is put back in its place.
 */
export function loginProblem(harness: LoginHarness, files: readonly ArchiveFile[]): string | null {
	const path = LOGIN_FILE[harness];
	if (!path) return null;
	const json = loginJson(harness, files);
	if (!json) return `${path} is missing or isn't a whole JSON document`;
	if (harness === "claude-code") {
		const oauth = json.claudeAiOauth;
		return isObject(oauth) && (filled(oauth.accessToken) || filled(oauth.refreshToken)) ? null : `${path} holds no token`;
	}
	if (harness === "muse") {
		const meta = isObject(json.providers) ? json.providers.meta : null;
		return isObject(meta) && (filled(meta.access_token) || filled(meta.refresh_token) || filled(meta.api_key)) ? null : `${path} holds no credential`;
	}
	const token = json.token;
	return isObject(token) && (filled(token.access_token) || filled(token.refresh_token)) && filled(json.auth_method) ? null : `${path} holds no token`;
}

/**
 * When a login was last refreshed, in milliseconds, so that of two copies of one login the later one wins: Codex stamps `last_refresh` in
 * `auth.json` each time it refreshes (and its refresh tokens rotate, so the one refreshed later is the one that still works), Claude Code's
 * `.credentials.json` says when its access token expires (`claudeAiOauth.expiresAt`, a fixed time after the refresh that issued it), Antigravity's
 * token file says when its access token expires, an hour after the refresh, and Muse Code's `auth.json` when its sign-in's does, which only a
 * new sign-in changes (a re-mint of its API key changes neither, so two copies of one sign-in tie). Null for a harness that keeps no such stamp, and for a file that doesn't have one.
 */
export function loginFreshness(harness: LoginHarness, files: readonly ArchiveFile[]): number | null {
	if (harness === "codex") {
		const file = files.find((each) => each.path === "auth.json");
		if (!file) return null;
		try {
			const at = Date.parse((JSON.parse(new TextDecoder().decode(file.data)) as { last_refresh?: unknown }).last_refresh as string);
			return Number.isFinite(at) ? at : null;
		} catch {
			return null;
		}
	}
	const json = loginJson(harness, files);
	if (!json) return null;
	if (harness === "claude-code") {
		const at = isObject(json.claudeAiOauth) ? json.claudeAiOauth.expiresAt : null;
		return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : null;
	}
	if (harness === "antigravity") {
		const at = isObject(json.token) && typeof json.token.expiry === "string" ? Date.parse(json.token.expiry) : NaN;
		return Number.isFinite(at) ? at : null;
	}
	if (harness === "muse") {
		const meta = isObject(json.providers) ? json.providers.meta : null;
		return isObject(meta) && typeof meta.expires_at === "number" && Number.isFinite(meta.expires_at) ? meta.expires_at * 1000 : null;
	}
	return null;
}

/**
 * Saves `files` over the entry the run restored. A save that lost to another run's is tried again over that run's only when ours was
 * refreshed later (`loginFreshness`); otherwise it is refused, so a stale login never replaces a newer one, as Codex's own compare-and-save refuses to.
 * Files that are no login (`loginProblem`) are never saved: this is the only place a run's login goes into the vault.
 */
async function saveNewest(vault: CodingVault, restored: Restored, files: readonly ArchiveFile[]): Promise<VaultWriteResult & { readonly refused?: string }> {
	const { userId, harness } = restored;
	const problem = loginProblem(harness, files);
	if (problem) return { ok: false, version: restored.version, refused: problem };
	let version = restored.version;
	for (let attempt = 0; ; attempt++) {
		const written = await vault.save(userId, harness, files, version);
		if (written.ok || attempt === 2) return written;
		const ours = loginFreshness(harness, files);
		const latest: VaultEntry = await vault.load(userId, harness);
		const theirs = latest.files ? loginFreshness(harness, latest.files) : null;
		if (ours === null || theirs === null || ours <= theirs) return { ok: false, version: latest.version };
		version = latest.version;
	}
}

/** The allowlisted files as the CLI left them, or a reason they can't be kept. */
async function readBack(workspace: Workspace, harness: LoginHarness): Promise<ArchiveFile[] | { refused: string }> {
	const root = workspaceRoot(workspace);
	const dir = harnessConfigDir(harness, root);
	const home = await workspace.list(root);
	const entry = home.find((item) => item.name === HARNESS_FILES[harness].dir);
	if (!entry) return [];
	if (entry.type !== "dir") return { refused: "config directory isn't a directory" };
	const listed = await workspace.list(dir);
	const files: ArchiveFile[] = [];
	for (const path of HARNESS_FILES[harness].files) {
		const slash = path.lastIndexOf("/");
		const parent = slash < 0 ? listed : await workspace.list(`${dir}/${path.slice(0, slash)}`).catch(() => []);
		const stat = parent.find((item) => item.name === path.slice(slash + 1));
		if (!stat) continue;
		if (stat.type !== "file") return { refused: `${path} isn't a regular file` };
		if (stat.size > MAX_ARCHIVE_BYTES) return { refused: `${path} is too big` };
		files.push({ path, mode: ownerOnly(stat.mode), data: await workspace.readFile(`${dir}/${path}`) });
	}
	return files;
}

/**
 * After a harness run, keeps what the CLI changed of its allowlisted files,
 * if the person's entry is still the version that was restored, or this
 * login was refreshed later than the one saved since (`saveNewest`): a newer
 * login, a disconnect, or a login another run refreshed later wins, and this
 * one is dropped. Then the files are removed from the workspace, unless
 * `scrub` is false. Throws `VaultOwnershipError` when the workspace isn't
 * the one the login was restored into or isn't the person's.
 */
export async function writeBackHarnessCredentials(
	vault: CodingVault,
	owns: Ownership,
	restored: Restored,
	target: HarnessTarget,
	options: { scrub?: boolean } = {},
): Promise<WriteBack> {
	if (target.userId !== restored.userId || target.ref.sessionId !== restored.sessionId) throw new VaultOwnershipError();
	await assertOwned(owns, target);
	const { harness } = restored;
	const log = (outcome: WriteBack["outcome"], version: number, reason?: string): WriteBack => {
		console.info(JSON.stringify({ event: "pim.coding.vault_write_back", user: restored.userId, session: restored.sessionId, harness, outcome, version, ...(reason ? { reason } : {}) }));
		return { outcome, version };
	};
	try {
		const files = await readBack(target.workspace, harness);
		if (!Array.isArray(files)) return log("refused", restored.version, files.refused);
		if (files.length === 0) return log("absent", restored.version);
		let archive: Uint8Array;
		try {
			archive = packArchive(files, HARNESS_FILES[harness].files);
		} catch (error) {
			if (error instanceof ArchiveError) return log("refused", restored.version, error.message);
			throw error;
		}
		if ((await fingerprint(archive)) === restored.fingerprint) return log("unchanged", restored.version);
		const written = await saveNewest(vault, restored, files);
		if (written.refused) return log("refused", restored.version, written.refused);
		return log(written.ok ? "saved" : "conflict", written.version);
	} finally {
		if (options.scrub !== false) await clear(target.workspace, harness);
	}
}

/**
 * One step of keeping a running CLI's copy of a login and the vault's in step, for a harness whose runs may share a login (`concurrentLogin`).
 * Each run has a copy of its own, so no two processes ever write one file. It stands in for what the CLI relies on when several sessions share
 * one `auth.json` on a machine: it saves what the CLI refreshed (a refresh the vault doesn't have yet could be reused by no one else), and puts
 * a login another run refreshed into this workspace, where a CLI that reloads its login before it refreshes (Claude Code, Codex) finds it, instead of spending
 * a token that was already spent, and where the next turn starts from it. A copy that is no login (`loginProblem`) is never saved; the vault's
 * last good one is put back instead. For a harness in `LOGIN_ALONE`, only the login file counts as changed and is put into the workspace.
 * Returns what the workspace now holds.
 */
export async function syncHarnessCredentials(vault: CodingVault, owns: Ownership, restored: Restored, target: HarnessTarget): Promise<Restored> {
	if (target.userId !== restored.userId || target.ref.sessionId !== restored.sessionId) throw new VaultOwnershipError();
	await assertOwned(owns, target);
	const { harness, userId } = restored;
	let files = await readBack(target.workspace, harness);
	// A CLI that writes its login in place (Antigravity) leaves it empty or cut off for a moment: only a file that is still no login a moment later is taken for one.
	if (Array.isArray(files) && loginProblem(harness, files) !== null) {
		await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
		files = await readBack(target.workspace, harness);
	}
	if (Array.isArray(files)) {
		const problem = loginProblem(harness, files);
		if (problem !== null) {
			// The run's copy is no login (a null token, a cut-off file, or gone): it is never saved, and the vault's last good login is put back in its place.
			const entry = await vault.load(userId, harness);
			if (!entry.files || loginProblem(harness, entry.files) !== null) return restored;
			const replaced = await replaceLogin(target.workspace, restored, entry.files);
			console.warn(JSON.stringify({ event: "pim.coding.vault_sync", user: userId, session: restored.sessionId, harness, outcome: "repaired", version: entry.version, reason: problem }));
			return { ...restored, version: entry.version, ...replaced };
		}
	}
	if (Array.isArray(files) && files.length > 0) {
		let archive: Uint8Array | null = null;
		try {
			archive = packArchive(files, HARNESS_FILES[harness].files);
		} catch (error) {
			if (!(error instanceof ArchiveError)) throw error;
		}
		const changed = archive ? await fingerprint(archive) : null;
		const login = await loginPrint(harness, files);
		if (changed && (LOGIN_ALONE.has(harness) ? login !== restored.login : changed !== restored.fingerprint)) {
			const written = await saveNewest(vault, restored, files);
			console.info(JSON.stringify({ event: "pim.coding.vault_sync", user: userId, session: restored.sessionId, harness, outcome: written.ok ? "saved" : "stale", version: written.version }));
			if (written.ok) return { ...restored, version: written.version, fingerprint: changed, login };
			// A login refreshed later is in the vault: this one is stale, and replaced below.
		}
	}
	const version = (await vault.status(userId)).find((status) => status.harness === harness)?.version;
	if (version === undefined || version === restored.version) return restored;
	const entry = await vault.load(userId, harness);
	// Disconnected, or unreadable: the run goes on with what it has, and its write-back is refused.
	if (!entry.files || loginProblem(harness, entry.files) !== null) return restored;
	// The version moved and the login didn't (another run saved only what its CLI keeps beside it): nothing to put anywhere.
	if (LOGIN_ALONE.has(harness) && (await loginPrint(harness, entry.files)) === restored.login) return { ...restored, version: entry.version };
	const replaced = await replaceLogin(target.workspace, restored, entry.files);
	console.info(JSON.stringify({ event: "pim.coding.vault_sync", user: userId, session: restored.sessionId, harness, outcome: "pulled", version: entry.version }));
	return { ...restored, version: entry.version, ...replaced };
}

/** How long `syncHarnessCredentials` waits, when a login file is no login, to see whether it was only being written. */
const SETTLE_MS = 250;

/** How long `renewHarnessCredentials` waits for a newer login, and how often it looks. */
export const RENEW_WAIT_MS = 15_000;
const RENEW_POLL_MS = 1000;

/**
 * After a CLI's refresh was refused: puts the vault's login into the workspace once it is newer than `restored`, the one the refused
 * attempt started with, waiting a little for the run that refreshed it to save it. A refresh is refused when another run spent the token
 * first, and that run's login is the one to go on with, even when `syncHarnessCredentials` already put it in the workspace as the attempt
 * ran. Null when none came, or the vault's is the login the attempt already had: the refusal then stands.
 */
export async function renewHarnessCredentials(vault: CodingVault, owns: Ownership, restored: Restored, target: HarnessTarget, options: { waitMs?: number; pollMs?: number } = {}): Promise<Restored | null> {
	if (target.userId !== restored.userId || target.ref.sessionId !== restored.sessionId) throw new VaultOwnershipError();
	await assertOwned(owns, target);
	const { harness, userId } = restored;
	const deadline = Date.now() + (options.waitMs ?? RENEW_WAIT_MS);
	let seen = restored.version;
	for (;;) {
		const version = (await vault.status(userId)).find((status) => status.harness === harness)?.version;
		if (version !== seen) {
			seen = version ?? seen;
			const entry = await vault.load(userId, harness);
			if (!entry.files || loginProblem(harness, entry.files) !== null) return null;
			// A version that moved without the login (`LOGIN_ALONE`) is no newer login: keep waiting for one.
			if (!LOGIN_ALONE.has(harness) || (await loginPrint(harness, entry.files)) !== restored.login) {
				const replaced = await replaceLogin(target.workspace, restored, entry.files);
				console.info(JSON.stringify({ event: "pim.coding.vault_renewed", user: userId, session: restored.sessionId, harness, version: entry.version }));
				return !LOGIN_ALONE.has(harness) && replaced.fingerprint === restored.fingerprint ? null : { ...restored, version: entry.version, ...replaced };
			}
		}
		if (Date.now() >= deadline) return null;
		await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? RENEW_POLL_MS));
	}
}
