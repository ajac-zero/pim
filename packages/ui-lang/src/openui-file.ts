/**
 * First-class `.openui` files: a file under `/workspace` whose text is OpenUI
 * Lang, opened in the canvas and rendered live beside any chat. These helpers
 * are the pure rules both sides share: which paths are a person's workspace
 * files (strictly inside `/workspace`, canonical, with no way out), which
 * roots a share of one file may read under, and what a share link's mode
 * allows. Nothing here runs at module load beyond constants.
 */

/** The root every workspace file lives under, as agents and the web app name it. */
export const OPENUI_FILES_ROOT = "/workspace";

/** The folder agent-registered custom components live in: one folder per component. */
export const OPENUI_COMPONENTS_ROOT = "/workspace/components";

/**
 * A workspace path, canonicalized, or null when `value` is not one strictly
 * inside `/workspace`: it must be absolute, with no backslash or NUL, no empty,
 * `.` or `..` segments and no trailing slash, so a path can never name its way
 * out of the root (`/workspace/../secret` is not a workspace file at all).
 */
export function normalizeWorkspacePath(value: unknown): string | null {
	if (typeof value !== "string") return null;
	if (!value.startsWith(`${OPENUI_FILES_ROOT}/`)) return null;
	if (value.includes("\\") || value.includes("\0")) return null;
	const segments = value.slice(OPENUI_FILES_ROOT.length + 1).split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
	return value;
}

/** Whether `value` names a `.openui` file in the workspace. */
export function isOpenUiPath(value: unknown): value is string {
	return normalizeWorkspacePath(value)?.endsWith(".openui") === true;
}

/** The folder holding `path` (`/workspace` for a file at the root). */
export function parentDirOf(path: string): string {
	const at = path.lastIndexOf("/");
	return at <= 0 ? OPENUI_FILES_ROOT : path.slice(0, at);
}

/**
 * The roots a share of the `.openui` file at `path` may read under: the file's
 * own folder by default (its data files sit beside it), plus any extra roots
 * the owner named, each canonicalized and kept only when valid.
 */
export function shareRootsOf(path: string, extra?: readonly unknown[]): string[] {
	const roots = [parentDirOf(path)];
	for (const root of extra ?? []) {
		const normalized = normalizeWorkspacePath(root);
		if (normalized !== null && !roots.includes(normalized)) roots.push(normalized);
	}
	return roots;
}

/** Whether `path` is exactly `target` or sits under folder `root`. */
export function isUnderRoot(path: string, root: string): boolean {
	return path === root || path.startsWith(`${root}/`);
}

/** Whether a share may read `path`: the shared `.openui` file itself, or anything under its scoped roots. Never anything else. */
export function isInShareScope(path: unknown, sharedPath: string, roots: readonly string[]): boolean {
	const normalized = normalizeWorkspacePath(path);
	if (normalized === null) return false;
	if (normalized === sharedPath) return true;
	return roots.some((root) => isUnderRoot(normalized, root));
}

/** How a shared `.openui` link treats what its viewers may do. `view` is the default. */
export type OpenUiShareMode = "view" | "interactive";

/** What a share mode is being asked about. */
export type OpenUiShareAction = "toAssistant" | "mutation" | "state";

/**
 * Whether `mode` allows `action`: `view` is read-only rendering, so nothing
 * runs and nothing is sent; `interactive` allows local `$state` and form
 * interaction, but still never `@ToAssistant` and never a workspace mutation,
 * which an anonymous viewer must not reach.
 */
export function shareModeAllows(mode: OpenUiShareMode, action: OpenUiShareAction): boolean {
	if (mode === "view") return false;
	return action === "state";
}

/** The share mode a value names, defaulting to `view` for anything else: a link that does not say is read-only. */
export function shareModeOf(value: unknown): OpenUiShareMode {
	return value === "interactive" ? "interactive" : "view";
}

/**
 * Whether a live change to `changedPath` should redraw the `.openui` canvas
 * showing `openPath`: when the `.openui` file itself changed, or a data file
 * one of its `Query`s read.
 */
export function openUiShouldReload(openPath: string, queriedPaths: readonly string[], changedPath: string): boolean {
	return changedPath === openPath || queriedPaths.includes(changedPath);
}
