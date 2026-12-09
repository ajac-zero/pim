/**
 * Native macOS Outpost bridge for `pim-computer.ts`.
 *
 * Delegates macOS-only native operations (descriptor-relative no-follow scoped file access via
 * POSIX `openat`/`O_NOFOLLOW`/`fstatat`/`renameat`, Keychain secret lookup, authenticated local
 * IPC with the SwiftUI menu-bar app, permissions, and ScreenCaptureKit/AXUIElement/CGEvent desktop
 * control) to the compiled Swift `pim-outpost-helper`. Never falls back to `realpath`-only checks
 * for scoped files on macOS.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export type NativeFileConflict = {
	readonly error: "conflict";
	readonly code: "hash_mismatch" | "missing" | "exists";
	readonly path: string;
	readonly expectedHash: string;
	readonly currentHash: string | null;
	readonly currentSize: number | null;
	readonly currentMtime: number | null;
};

export type NativeFileErrorPayload = {
	readonly code: string;
	readonly message: string;
	readonly conflict?: NativeFileConflict;
};

export type NativeFileOpRequest = {
	readonly op: "static_read" | "static_list" | "static_identity" | "static_mkdir" | "static_write";
	readonly baseRoot: string;
	readonly root: string;
	readonly path?: string;
	readonly text?: string;
	readonly data?: string;
	readonly expectedRevision?: string;
	readonly mode?: number;
	readonly limit?: number;
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPER_TIMEOUT_MS = 30_000;

/**
 * Resolves the native `pim-outpost-helper` executable path on macOS:
 * 1. Explicit `PIM_MACOS_HELPER_BIN` environment variable (used by the `.app` bundle and CI).
 * 2. Sibling `pim-outpost-helper` next to the bundled engine inside `PimOutpost.app/Contents/MacOS/`.
 * 3. Local SwiftPM build outputs under `services/computer/macos/.build/{release,debug}/pim-outpost-helper`.
 */
export async function resolveMacOSHelperBin(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
	if (env.PIM_MACOS_HELPER_BIN !== undefined) {
		const explicit = env.PIM_MACOS_HELPER_BIN.trim();
		if (!explicit) return null;
		return (await fs.access(explicit, fs.constants.X_OK).then(() => true, () => false)) ? explicit : null;
	}
	const candidates = [
		path.resolve(HERE, "..", "..", "MacOS", "pim-outpost-helper"),
		path.join(HERE, "macos", ".build", "release", "pim-outpost-helper"),
		path.join(HERE, "macos", ".build", "debug", "pim-outpost-helper"),
	];
	for (const candidate of candidates) {
		if (await fs.access(candidate, fs.constants.X_OK).then(() => true, () => false)) return candidate;
	}
	return null;
}

/**
 * Invokes `pim-outpost-helper file-op` over stdin/stdout JSON so scoped file operations on macOS
 * execute exclusively through POSIX `openat(..., O_NOFOLLOW | O_CLOEXEC)` descriptor-relative
 * traversal without exposing file contents in argv or environment variables.
 */
export async function runMacOSFileOp<T = unknown>(
	request: NativeFileOpRequest,
	options: { helperBin?: string | null; env?: NodeJS.ProcessEnv } = {},
): Promise<{ ok: true; result?: T } | { ok: false; error: NativeFileErrorPayload }> {
	const helperBin = options.helperBin !== undefined ? options.helperBin : await resolveMacOSHelperBin(options.env);
	if (!helperBin) {
		return {
			ok: false,
			error: {
				code: "ENOTSUP",
				message: "Scoped app files on macOS require the native pim-outpost-helper descriptor-relative adapter",
			},
		};
	}
	return new Promise((resolve) => {
		const child = execFile(
			helperBin,
			["file-op"],
			{ timeout: HELPER_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
			(error, stdout, stderr) => {
				const raw = stdout.trim();
				if (raw) {
					try {
						resolve(JSON.parse(raw) as { ok: true; result?: T } | { ok: false; error: NativeFileErrorPayload });
						return;
					} catch {
						// Fall through to error handling below.
					}
				}
				resolve({
					ok: false,
					error: {
						code: "EIO",
						message: stderr.trim() || error?.message || "Native macOS file helper failed",
					},
				});
			},
		);
		child.stdin?.end(JSON.stringify(request));
	});
}
