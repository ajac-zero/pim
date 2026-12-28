import type { GuestTerminals } from "./guest-terminal.ts";
import type { OutpostCapabilityName, OutpostControl } from "./outpost-control.ts";
/**
 * pim-computer: connects a machine of the person's (a server, a VM, a box at
 * home) to their space on a Pim, so their agents can use it: run commands
 * with `shell`, and keep their files there. Pim shows that folder as Files.
 *
 * It connects out to `<Pim>/api/computer/connect` over a WebSocket with the
 * token Settings → Computer gives, and answers the space's calls; it needs no
 * open port. The calls are this file's `handle`. File calls name paths under
 * `/workspace`, which is the folder `--root` names here (`~/pim` unless set),
 * and never reach outside it, through `..` or a link. Commands run as the user
 * who runs this, with that folder as their working directory. Where the
 * computer has Chrome or Chromium, it is the agents' browser too: the space
 * drives it over the DevTools protocol, through this connection (`Link`).
 * Where it runs Cua's cua-spacesd, as the computers a Pim's host keeps do
 * (./pim-host.ts), its desktop is streamed to the person through this
 * connection too (`spacesdScreen`), and the agents use its apps with Cua
 * Driver's tools (`spacesdDriver`).
 *
 * Runs on Node.js 22.18 or later. The Pim's install script, which Settings
 * shows with the token, gets Node.js where it's missing and runs `install`,
 * which keeps this running as the user's own service (`Service`):
 *
 *   curl -fsSL https://pim.example.com/install.sh | sh -s -- computer pimc_…
 *
 * Or run it in the foreground:
 *
 *   PIM_URL=https://pim.example.com PIM_COMPUTER_TOKEN=pimc_… node pim-computer.ts
 *
 * Settings take flags too: `--url`, `--token`, `--root`, `--chrome`. The token can also
 * be in a file named by `PIM_COMPUTER_TOKEN_FILE`.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, existsSync, type FSWatcher, realpathSync, statSync, watch } from "node:fs";
import fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import type { TriggersHost, TriggersHostOptions } from "./triggers-host.ts";

export const VERSION = "0.2.0";

/**
 * The revision of what the space and this computer say to each other. 2 is
 * where writes became conditional (`expectedHash`), `write` took `from`, and
 * `stat` gave a file's sha256 and `watch` existed; a computer that says less
 * is worked with through fallbacks, and asked to update.
 */
export const PROTOCOL_VERSION = 2;

/** The folder the space's file calls name; it is `root` on this machine. */
export const WORKSPACE = "/workspace";

/** The close code a connection gets when another computer connects in its place. */
export const REPLACED = 4409;

/** The close code the space gives a connection whose computer speaks an older protocol: it should update itself, then connect again. */
export const OUTDATED = 4410;

/** The most bytes one read returns; larger files are read in parts. */
export const MAX_READ_BYTES = 1_048_576;

/** A failure the space gets back, with a code like Node's (`ENOENT`) where there is one. */
export class CallError extends Error {
	readonly code: string | undefined;
	/** Set when a write's condition wasn't met: the space turns it into a typed conflict. */
	readonly conflict: FileConflict | undefined;
	constructor(message: string, code?: string, conflict?: FileConflict) {
		super(message);
		this.code = code;
		this.conflict = conflict;
	}
}

/** The largest file whose sha256 `stat` and `write` give: the hash is the whole file's bytes, so bigger files have none. */
export const HASH_MAX_BYTES = 5 * 1_048_576;

/** Why a conditional write didn't happen, with what the file is now (null where it isn't there, or has no hash). */
export type FileConflict = {
	readonly error: "conflict";
	readonly code: "hash_mismatch" | "missing" | "exists";
	readonly path: string;
	readonly expectedHash: string;
	readonly currentHash: string | null;
	readonly currentSize: number | null;
	readonly currentMtime: number | null;
};

/** What a write gives back: the file as it is now. */
export type WriteResult = { readonly path: string; readonly sha256: string | null; readonly size: number; readonly mtime: number };

/** What a command run gives back. */
export type ExecResult = {
	readonly exitCode: number | null;
	readonly signal: string | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
	/** Output past `maxBytes` was cut from the middle. */
	readonly truncated: boolean;
};

export type ExecArgs = { readonly command: string; readonly cwd?: string; readonly timeoutMs?: number; readonly maxBytes?: number; readonly thread?: string; /** The agent the command is for, which a PimOS computer tells the `pim` command it runs. */ readonly agent?: string; readonly env?: Readonly<Record<string, string>>; /** Variables taken out of the process environment before `env` is added. */ readonly unset?: readonly string[]; /** Hears the output as it comes, stdout and stderr together. */ readonly onOutput?: (text: string) => void; /** Cancels the running command and its entire process group (SIGTERM then SIGKILL). */ readonly signal?: AbortSignal; /** Pre-registered OutpostControl task id so runCommand attaches its pgid instead of duplicating the task. */ readonly taskId?: string; /** Grace period in ms between SIGTERM and SIGKILL when cancelling a process group. */ readonly killGraceMs?: number };

export type TaskObserver = {
	begin(task: { readonly id: string; readonly capability: OutpostCapabilityName; readonly summary: string; readonly agent?: string }): Promise<boolean>;
	end(task: { readonly id: string; readonly capability: OutpostCapabilityName; readonly summary: string; readonly state: "completed" | "failed" | "unknown"; readonly outcome?: string }): Promise<boolean>;
};

/** Where this computer keeps the space's files, how it runs commands, and its browser (tests give their own). */
export type Machine = {
	readonly backend?: "host" | "unkernel" | "pimos" | "macos";
	/** The real path of the folder `/workspace` stands for. */
	readonly root: string;
	exec(args: ExecArgs, cwd: string): Promise<ExecResult>;
	/** The primary browser, where the person signs in, or none where this computer has no Chrome. */
	readonly browser?: BrowserHost;
	/** Each agent's browser, a context of its own in one shared headless Chrome; without it, a call that names a thread gets the primary one (tests give theirs). */
	readonly agentBrowsers?: AgentBrowsers;
	/** Its desktop, for the person to see and use, or none where nothing streams it. */
	readonly screen?: ScreenHost;
	/** Cua Driver, for the agents to use its desktop's apps, or none where cua-spacesd doesn't run. */
	readonly driver?: DriverHost;
	/** Where this computer's displayd leases each thread its own display, or none (tests give their own). */
	readonly displays?: DisplayHost;
	/** The backends of the space's apps that run here, or none where nothing supervises them (tests give their own). */
	readonly apps?: Apps;
	/** The skills in `/workspace/skills`: their index, and the built-in ones Pim ships (tests give their own). */
	readonly skills?: Skills;
	/** What each thread's commands printed, for the person to watch; none where nobody keeps it (tests give their own). */
	readonly terminals?: Terminals;
	readonly guestTerminals?: GuestTerminals;
	/** Local Outpost control plane (pause, local revocation, permissions, epoch fencing, task process-group tracking). */
	readonly control?: OutpostControl;
	/** Coding workspaces for Forge threads on this machine, where this computer can supervise them (`coding_ws_*` calls); absent on a managed guest, whose exec runs elsewhere. */
	readonly codingWorkspaces?: CodingWorkspaceEngine;
	/** Optional lifecycle observer reporting active agent tasks and outcomes to a native Outpost host (e.g. PimOutpost.app). */
	readonly taskObserver?: TaskObserver;
	/** When true (macOS Outpost with native app IPC), closing the WebSocket cancels in-flight calls and kills their shell process groups. Off on Linux so transient disconnects do not kill foreground commands. */
	readonly cancelOnDisconnect?: boolean;
	/** Called after this computer changes a file of `/workspace` for the space (files, and the browser, which saves downloads there): a guest that caches the folder then looks again. */
	workspaceChanged?(): void;
	/** The programs of this machine the guest runs by name, which only the admin's calls change (a managed unkernel computer). */
	readonly hostCommands?: {
		list(): Promise<unknown>;
		add(request: Record<string, unknown>): Promise<unknown>;
		remove(name: string): Promise<boolean>;
	};
};

/**
 * Cua Driver's tools on this computer (Cua's MCP server for using a
 * desktop: windows, apps' accessibility trees, pointer and keys, which act
 * without taking the person's pointer or focus), as cua-spacesd serves them.
 * A call names one of its tools; the answer is the tool's MCP result.
 */
export type DriverHost = {
	call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<DriverResult>;
};

export type DriverResult = { readonly content: readonly unknown[]; readonly structuredContent?: unknown; readonly isError?: boolean };

/**
 * The computer's desktop as a stream the person's app plays: Cua's media
 * plane (rcdp wire v2), whose messages pass through this program and the
 * space unread, text as text and video as binary.
 */
export type ScreenHost = {
	/** Opens a stream of the desktop, with the person's input going back into it. */
	open(onMessage: (data: string | Uint8Array) => void, onClose: () => void): Promise<ScreenChannel>;
	/** The text on the desktop's clipboard, for the person to copy back out; empty when there is none. */
	clipboard(): Promise<string>;
};

export type ScreenChannel = { send(data: string): void; close(): void };

/**
 * A Chrome on this computer, which the space drives over the DevTools
 * protocol: its messages pass through this program unread, so the space
 * works the browser as if it ran beside it.
 */
export type BrowserHost = {
	/** Opens a DevTools connection to the browser, starting it first when it isn't running. */
	connect(onMessage: (data: string) => void, onClose: () => void): Promise<BrowserChannel>;
	/** Whether the browser is running, without starting it. */
	running(): Promise<boolean>;
	/** Quits the browser. Its profile stays, with what's signed in there. */
	stop(): Promise<void>;
};

/** A DevTools connection to a browser; the note, when there is one, is what the agent should read first (as that no sign-ins were copied in). */
export type BrowserChannel = { send(data: string): void; close(): void; readonly note?: string };

/** Redacts tokens and common inline credentials so summaries, receipts, and logs never leak secrets. */
function redactSummarySecrets(input: string): string {
	let out = input.replace(/pimc_[A-Za-z0-9_.-]+/g, "pimc_[REDACTED]");
	out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/@'"]+:[^\s/@'"]+)@/gi, "$1[REDACTED]@");
	out = out.replace(
		/((?:--header|-H)(?:=|\s+)')((?:proxy-)?authorization|x-api-key|x-auth-token|api-key|private-token|cookie)\s*:\s*(?!(?:bearer\s+)?pimc_\[REDACTED\])[^']*(')/gi,
		"$1$2: [REDACTED]$3",
	);
	out = out.replace(
		/((?:--header|-H)(?:=|\s+)")((?:proxy-)?authorization|x-api-key|x-auth-token|api-key|private-token|cookie)\s*:\s*(?!(?:bearer\s+)?pimc_\[REDACTED\])[^"]*(")/gi,
		"$1$2: [REDACTED]$3",
	);
	out = out.replace(
		/((?:--header|-H)(?:=|\s+))((?:proxy-)?authorization|x-api-key|x-auth-token|api-key|private-token|cookie)\s*:\s*(?!pimc_\[REDACTED\])\S+/gi,
		"$1$2: [REDACTED]",
	);
	out = out.replace(
		/\b(Authorization\s*:\s*(?:(?:Bearer|Basic|Token|Digest|ApiKey|OAuth)\s+)?)(?!pimc_\[REDACTED\])(?!\[REDACTED\])[^\s'"]+/gi,
		"$1[REDACTED]",
	);
	out = out.replace(
		/((?:^|\s)-u\s+)(?:'[^'\s]*:[^']*'|"[^"\s]*:[^"]*"|[^\s'"]+:[^\s'"]+)/g,
		"$1[REDACTED]",
	);
	out = out.replace(
		/((?:^|\s)--user(?:=|\s+))(?:'[^']*'|"[^"]*"|\S+)/gi,
		"$1[REDACTED]",
	);
	out = out.replace(
		/((?:^|\s)--(?:(?:access|auth|bearer|refresh|client|api|private|master|session|user|app|bot|device|personal)[-_])?(?:password|passwd|pass|token|api[-_]?key|apikey|secret)(?:=|\s+))(?!pimc_\[REDACTED\])(?!\[REDACTED\])(?:'[^']*'|"[^"]*"|\S+)/gi,
		"$1[REDACTED]",
	);
	out = out.replace(/\b(Bearer\s+)(?!pimc_\[REDACTED\])(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]");
	out = out.replace(
		/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|AUTH_KEY|PRIVATE_KEY)[A-Za-z0-9_]*)=(?!pimc_\[REDACTED\])(?!\[REDACTED\])("[^"]*"|'[^']*'|\S+)/gi,
		"$1=[REDACTED]",
	);
	return out;
}

function formatSummaryLine(input: string, maxLength = 100): string {
	const firstLine = input
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0) ?? "";
	const collapsed = redactSummarySecrets(firstLine).replace(/\s+/g, " ").trim();
	if (collapsed.length <= maxLength) return collapsed;
	return `${collapsed.slice(0, Math.max(1, maxLength - 1))}…`;
}

/**
 * Classifies an incoming RPC call into a user-visible agent task (capability + safe summary)
 * for menu-bar status, Stop cancellation, and durable receipts. Returns `null` for heartbeats
 * and UI/status polling operations. Never includes typed text, file contents, or secrets.
 */
export function describeAgentTask(
	op: string,
	args: Record<string, unknown>,
): { readonly capability: OutpostCapabilityName; readonly summary: string; readonly agent?: string } | null {
	const agent = typeof args.agent === "string" && args.agent.trim() ? args.agent.trim() : undefined;
	const withAgent = (capability: OutpostCapabilityName, summary: string) => ({
		capability,
		summary: formatSummaryLine(summary),
		...(agent ? { agent } : {}),
	});

	if (op === "exec") {
		const cmd = typeof args.command === "string" ? formatSummaryLine(args.command, 88) : "";
		return withAgent("exec", cmd ? `shell: ${cmd}` : "shell command");
	}
	if (op === "driver") {
		const tool = typeof args.tool === "string" && args.tool.trim() ? args.tool.trim() : "action";
		const isRead = tool === "get_desktop_state" || tool === "list_apps" || tool === "get_window_state";
		const cap: OutpostCapabilityName = isRead ? "desktop_read" : "desktop_control";
		if (tool === "launch_app") {
			const toolArgs = typeof args.arguments === "object" && args.arguments !== null ? (args.arguments as Record<string, unknown>) : undefined;
			const appName = typeof toolArgs?.name === "string" && toolArgs.name.trim() ? formatSummaryLine(toolArgs.name, 60) : "";
			return withAgent(cap, appName ? `desktop: launch ${appName}` : "desktop: launch_app");
		}
		// Never include typed text or sensitive input arguments in summaries or receipts.
		return withAgent(cap, `desktop: ${tool}`);
	}
	if (op === "browser_connect" || op === "browser_disconnect" || op === "browser_stop" || op === "browser_path") {
		return withAgent("browser", `browser: ${op.slice("browser_".length)}`);
	}
	if (op === "app_start" || op === "app_stop" || op === "app_restart" || op === "app_request") {
		const appId = typeof args.id === "string" && args.id.trim() ? ` ${formatSummaryLine(args.id, 48)}` : "";
		return withAgent("apps", `apps: ${op.slice("app_".length)}${appId}`);
	}
	if (op === "pty_open" || op === "pty_close" || op === "pty_kill") {
		return withAgent("terminal", `terminal: ${op.slice("pty_".length)}`);
	}
	if (
		op === "stat" ||
		op === "read" ||
		op === "write" ||
		op === "mkdir" ||
		op === "rm" ||
		op === "rename" ||
		op === "readdir" ||
		op === "find" ||
		op === "grep" ||
		op === "static_read" ||
		op === "static_write" ||
		op === "static_list" ||
		op === "static_mkdir" ||
		op === "static_identity" ||
		op === "skills_status" ||
		op === "skills_sync" ||
		op === "skills_reset"
	) {
		const target = typeof args.path === "string" && args.path.trim()
			? ` ${formatSummaryLine(args.path, 70)}`
			: typeof args.root === "string" && args.root.trim()
				? ` ${formatSummaryLine(args.root, 70)}`
				: "";
		return withAgent("files", `files: ${op}${target}`);
	}
	return null;
}

function summarizeTaskOutcome(op: string, result: unknown): { readonly state: "completed" | "failed"; readonly outcome: string } {
	if (op === "exec" && typeof result === "object" && result !== null) {
		const execRes = result as { exitCode?: unknown; signal?: unknown; timedOut?: unknown };
		if (execRes.timedOut === true) return { state: "failed", outcome: "Timed out" };
		if (typeof execRes.exitCode === "number") {
			return { state: execRes.exitCode === 0 ? "completed" : "failed", outcome: `Exit code ${execRes.exitCode}` };
		}
		if (typeof execRes.signal === "string") return { state: "failed", outcome: `Ended by ${execRes.signal}` };
	}
	if (op === "driver" && typeof result === "object" && result !== null) {
		const drv = result as { isError?: unknown };
		if (drv.isError === true) return { state: "failed", outcome: "Desktop action returned error" };
	}
	return { state: "completed", outcome: "Completed" };
}

function raceWithAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		const reason = signal.reason instanceof CallError
			? signal.reason
			: new CallError(signal.reason instanceof Error ? signal.reason.message : "Task was cancelled", "ECANCELED");
		return Promise.reject(reason);
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			const reason = signal.reason instanceof CallError
				? signal.reason
				: new CallError(signal.reason instanceof Error ? signal.reason.message : "Task was cancelled", "ECANCELED");
			reject(reason);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		work.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/**
 * Coding workspaces on this machine, for Forge threads pinned to this Outpost:
 * - Visible per-thread Git worktrees/checkouts live under a configurable personal projects root
 *   (default `~/Developer/Pim`), separated from Pim's app state (`~/.pim/coding-workspaces`) and
 *   harness auth/config files (`<stateDir>/<sessionId>/auth`).
 * - Commands keep the user's real `HOME`, installed toolchain `PATH`, and `~/.gitconfig`, layering
 *   Pim's per-session broker credential helper via `GIT_CONFIG_COUNT` (`include.path`) so the user's
 *   personal Git configuration is never modified. Only a harness with an explicit isolated-home
 *   exception (`PIM_HARNESS_ISOLATED_HOME=1`, currently Antigravity) receives an isolated Pim-owned
 *   `HOME` (`<authDir>`) so restored vault credentials never overwrite personal CLI config.
 * - Legacy v1 sessions (`<stateDir>/<sessionId>/{work,home,tmp}` without `version: 2`) continue to
 *   resume, inspect, and discard with their original layout and paths without silent migration.
 * - Neither a normal folder nor an alternate `HOME` is a security boundary: sessions run as this
 *   machine's user. Admission, file mutation, quiesce and destroy for one session are serialized,
 *   ownership metadata is verified fail-closed before any destructive cleanup, and every spawned
 *   command is recorded in the session's persisted ledger.
 */
export class CodingWorkspaceError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "CodingWorkspaceError";
		this.code = code;
	}
}

export type CodingExecEvent = { type: "stdout" | "stderr"; data: string } | { type: "exit"; code: number | null; signal?: string; timedOut?: boolean };
export type CodingExecInput = {
	readonly sessionId: string;
	readonly cmd: readonly string[];
	readonly cwd?: string;
	readonly env?: Record<string, string>;
	readonly stdin?: string;
	readonly timeoutMs: number;
	readonly quiesceToken?: string;
};
export interface CodingExecHandle {
	write(data: string): void;
	endStdin(): void;
	abort(): void;
	setPaused(paused: boolean): void;
}
export type CodingSourceOwnership = "pim_owned_worktree" | "pim_owned_dir" | "attached_user_path";
export type CodingCreateOptions = {
	readonly repo?: { readonly url?: string; readonly ref?: string; readonly branch?: string };
	readonly ephemeral?: boolean;
	readonly attachedPath?: string;
};
export type CodingSessionInfo = {
	sessionId: string;
	createdAt: number;
	layoutVersion?: 1 | 2;
	sourcePath?: string;
	sourceOwnership?: CodingSourceOwnership;
};
export type CodingWorkspaceConfig = {
	projectsRoot: string;
	defaultProjectsRoot: string;
	stateDir: string;
};
export type CodingDeviceStat = { name: string; type: "file" | "dir" | "symlink"; size: number; mode: number; mtimeMs: number };

type CodingFrozen = { token: string; instanceId: string; at: number };
type CodingLedgerEntry = { pid: number | undefined; pgid: number | undefined; startedAt: number; endedAt: number | null; descendants: number[] };
type CodingSourceIdentity = { dev: number; ino: number };
type CodingWorktreeBinding = { mirrorPath: string; worktreeName: string; gitDir: string };
type CodingMetaV1 = {
	version: 1;
	createdAt: number;
	frozen: CodingFrozen | null;
	executions: CodingLedgerEntry[];
	everSpawned: boolean;
	uncertain: boolean;
};
type CodingMetaV2 = {
	version: 2;
	sessionId: string;
	createdAt: number;
	projectsRoot: string | null;
	projectsRootReal: string | null;
	sourcePath: string;
	sourceOwnership: CodingSourceOwnership;
	sourceIdentity: CodingSourceIdentity | null;
	ephemeral: boolean;
	stateDir: string;
	authDir: string;
	gitConfigPath: string;
	tmpDir: string;
	worktree: CodingWorktreeBinding | null;
	frozen: CodingFrozen | null;
	executions: CodingLedgerEntry[];
	everSpawned: boolean;
	uncertain: boolean;
};
type CodingMeta = CodingMetaV1 | CodingMetaV2;
type CodingSessionState = { meta: CodingMeta; execs: Set<CodingRunningExec>; writes: number };
type CodingRunningExec = {
	child: ChildProcess;
	entry: CodingLedgerEntry;
	frozenToken?: string;
	paused: boolean;
	pending: { type: "stdout" | "stderr"; data: string }[];
	pendingBytes: number;
	finished: boolean;
	timedOut: boolean;
	decOut: StringDecoder;
	decErr: StringDecoder;
	timer: ReturnType<typeof setTimeout> | undefined;
	killTimer: ReturnType<typeof setTimeout> | undefined;
	pollTimer: ReturnType<typeof setInterval> | undefined;
	onEvent: (event: CodingExecEvent) => void;
};

const CODING_SESSION_ID = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const CODING_KILL_GRACE_MS = 300;
const CODING_MAX_STDIN_FRAME = 64 * 1024;
const CODING_MAX_PENDING_BYTES = 4 * 1024 * 1024;
const CODING_FRAME_CHARS = 32 * 1024;
/** Pim-internal environment names no coding command inherits (mirrors outpost-control's scrub list). */
const CODING_INTERNAL_ENV = new Set(["PIM_COMPUTER_TOKEN", "PIM_COMPUTER_TOKEN_FILE", "PIM_MACOS_HELPER_BIN", "PIM_OUTPOST_IPC_SOCKET", "PIM_KEYCHAIN_ACCOUNT", "PIM_OUTPOST_HEADLESS", "PIM_URL", "PIM_COMPUTER_ROOT", "PIM_BROWSER_DATA_DIR", "PIM_CHROME", "PIM_SPACESD_URL", "PIM_SPACESD_TOKEN_FILE", "DISPLAYD_URL", "DISPLAYD_TOKEN", "DISPLAYD_TOKEN_FILE", "PIM_CODING_PROJECTS_DIR", "PIM_CODING_STATE_DIR", "PIM_CODING_WORKSPACE_DIR"]);

/** Allowlist of safe user/toolchain variables inherited by personal Outpost coding commands on Linux (no blanket env dump or secret inheritance). */
const LINUX_CODING_CHILD_ENV_ALLOWLIST = new Set([
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"PATH",
	"TMPDIR",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"LC_MESSAGES",
	"LC_COLLATE",
	"LC_NUMERIC",
	"LC_TIME",
	"TERM",
	"COLORTERM",
	"NO_COLOR",
	"FORCE_COLOR",
	"TZ",
	"EDITOR",
	"VISUAL",
	"PAGER",
	"SSH_AUTH_SOCK",
	"GPG_TTY",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_RUNTIME_DIR",
	"DISPLAY",
	"WAYLAND_DISPLAY",
	"DBUS_SESSION_BUS_ADDRESS",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"ALL_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"all_proxy",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"NODE_EXTRA_CA_CERTS",
	"REQUESTS_CA_BUNDLE",
	"CURL_CA_BUNDLE",
	"MISE_DATA_DIR",
	"MISE_CONFIG_DIR",
	"MISE_CACHE_DIR",
	"MISE_STATE_DIR",
	"MISE_SHIMS_DIR",
	"NVM_DIR",
	"NVM_BIN",
	"PYENV_ROOT",
	"RBENV_ROOT",
	"ASDF_DATA_DIR",
	"ASDF_DIR",
	"GOPATH",
	"GOROOT",
	"GOMODCACHE",
	"GOCACHE",
	"CARGO_HOME",
	"RUSTUP_HOME",
	"VOLTA_HOME",
	"PNPM_HOME",
	"NPM_CONFIG_CACHE",
	"YARN_CACHE_FOLDER",
	"BUN_INSTALL",
	"DENO_INSTALL",
	"DENO_DIR",
	"JAVA_HOME",
	"ANDROID_HOME",
	"ANDROID_SDK_ROOT",
	"DOTNET_ROOT",
	"HOMEBREW_PREFIX",
	"HOMEBREW_CELLAR",
	"HOMEBREW_REPOSITORY",
	"VIRTUAL_ENV",
	"CONDA_PREFIX",
	"UV_CACHE_DIR",
	"UV_PYTHON_INSTALL_DIR",
]);

/** Default visible folder for personal Outpost coding project worktrees (`~/Developer/Pim`). */
export const defaultCodingProjectsDir = (homeDir = os.homedir()): string => path.join(path.resolve(homeDir), "Developer", "Pim");
/** Default Pim app state folder for Outpost coding metadata, mirrors, and harness auth (`~/.pim/coding-workspaces`). */
export const defaultCodingStateDir = (homeDir = os.homedir()): string => path.join(path.resolve(homeDir), ".pim", "coding-workspaces");
/** Persisted Linux/macOS CLI configuration file for the Outpost coding projects folder (`~/.pim-computer/coding-config.json`). */
export const defaultCodingConfigFile = (homeDir = os.homedir()): string => path.join(path.resolve(homeDir), ".pim-computer", "coding-config.json");

/** Expands a leading `~` or `~/` against `homeDir`. */
export function expandHomeDir(input: string, homeDir = os.homedir()): string {
	const trimmed = input.trim();
	if (trimmed === "~") return path.resolve(homeDir);
	if (trimmed.startsWith("~/")) return path.join(path.resolve(homeDir), trimmed.slice(2));
	return trimmed;
}

const CODING_DISALLOWED_EXACT_ROOTS = new Set(["/", "/var", "/private", "/private/var", "/opt"]);
const CODING_DISALLOWED_PREFIX_ROOTS = ["/etc", "/private/etc", "/usr", "/bin", "/sbin", "/System", "/Library", "/Applications", "/proc", "/sys", "/dev"];
const CODING_DISALLOWED_HOME_SUBDIRS = [".ssh", ".gnupg", ".config", ".pim", ".pim-computer", "Library"];

function isWithinOrEqual(candidate: string, parent: string): boolean {
	return candidate === parent || candidate.startsWith(parent === path.sep ? path.sep : `${parent}${path.sep}`);
}

/**
 * Validates a personal Outpost coding projects folder so misconfiguration can never point cleanup at
 * `/`, the user's home directory, sensitive system/account folders, Pim's own state directory, a symlink,
 * or an existing Git repository (or subdirectory inside one).
 */
export async function validateCodingProjectsRoot(
	rawCandidate: string,
	options: { homeDir?: string; stateDir?: string } = {},
): Promise<string> {
	if (typeof rawCandidate !== "string" || rawCandidate.trim() === "" || rawCandidate.includes("\0")) {
		codingFail("EINVAL", "coding projects folder must be a non-empty path");
	}
	const homeDir = path.resolve(options.homeDir ?? os.homedir());
	const expanded = expandHomeDir(rawCandidate, homeDir);
	if (!path.isAbsolute(expanded)) {
		codingFail("EINVAL", `coding projects folder must be an absolute path (got ${rawCandidate})`);
	}
	const resolved = path.resolve(expanded);
	// Reject a symlink placed directly at the configured root path itself.
	try {
		const selfStat = await fs.lstat(resolved);
		if (selfStat.isSymbolicLink()) codingFail("EINVAL", "coding projects folder must be a real directory, not a symlink");
		if (!selfStat.isDirectory()) codingFail("ENOTDIR", "coding projects folder exists and is not a directory");
	} catch (error) {
		if (error instanceof CodingWorkspaceError) throw error;
		if (codingCodeOf(error) !== "ENOENT") throw error;
	}
	// Resolve the nearest existing ancestor so symlinked parents (including /tmp -> /private/tmp or a symlink to ~) are checked honestly.
	let existing = resolved;
	for (;;) {
		try {
			await fs.lstat(existing);
			break;
		} catch (error) {
			if (codingCodeOf(error) !== "ENOENT") throw error;
			const parent = path.dirname(existing);
			if (parent === existing) break;
			existing = parent;
		}
	}
	const existingReal = await fs.realpath(existing).catch(() => existing);
	const tail = path.relative(existing, resolved);
	const canonical = tail ? path.join(existingReal, tail) : existingReal;
	const homeReal = await fs.realpath(homeDir).catch(() => homeDir);

	if (canonical === path.sep || CODING_DISALLOWED_EXACT_ROOTS.has(canonical)) {
		codingFail("EINVAL", `coding projects folder cannot be ${canonical}`);
	}
	if (canonical === homeReal || homeReal.startsWith(`${canonical}${path.sep}`)) {
		codingFail("EINVAL", "coding projects folder cannot be your home directory or an ancestor of it; choose a subfolder such as ~/Developer/Pim");
	}
	for (const forbidden of CODING_DISALLOWED_PREFIX_ROOTS) {
		if (isWithinOrEqual(canonical, forbidden)) {
			codingFail("EINVAL", `coding projects folder cannot live under ${forbidden}`);
		}
	}
	for (const sub of CODING_DISALLOWED_HOME_SUBDIRS) {
		const forbidden = path.join(homeReal, sub);
		if (isWithinOrEqual(canonical, forbidden)) {
			codingFail("EINVAL", `coding projects folder cannot live inside ~/${sub}`);
		}
	}
	if (options.stateDir) {
		const stateResolved = path.resolve(options.stateDir);
		const stateReal = await fs.realpath(stateResolved).catch(() => stateResolved);
		if (canonical === stateReal || stateReal.startsWith(`${canonical}${path.sep}`)) {
			codingFail("EINVAL", "coding projects folder cannot be or contain Pim's coding state directory");
		}
	}
	// Refuse an existing Git repository root or any folder inside an existing Git repository.
	let probe = existingReal;
	for (;;) {
		if (existsSync(path.join(probe, ".git"))) {
			codingFail("EINVAL", `coding projects folder cannot be inside an existing Git repository (${probe})`);
		}
		if (probe === homeReal || probe === path.sep) break;
		const parent = path.dirname(probe);
		if (parent === probe) break;
		probe = parent;
	}
	return canonical;
}

/** Reads the persisted personal Outpost coding projects folder from `configFile`, or null when absent/unreadable. */
export async function readCodingConfigFile(configFile = defaultCodingConfigFile()): Promise<{ projectsRoot?: string } | null> {
	try {
		const raw = JSON.parse(await fs.readFile(configFile, "utf8")) as { projectsRoot?: unknown };
		return typeof raw?.projectsRoot === "string" && raw.projectsRoot.trim() !== "" ? { projectsRoot: raw.projectsRoot.trim() } : null;
	} catch {
		return null;
	}
}

/** Persists the validated personal Outpost coding projects folder atomically with 0600 permissions. */
export async function writeCodingConfigFile(projectsRoot: string, configFile = defaultCodingConfigFile()): Promise<void> {
	await fs.mkdir(path.dirname(configFile), { recursive: true, mode: 0o700 });
	const tmp = `${configFile}.${randomUUID()}.tmp`;
	await fs.writeFile(tmp, `${JSON.stringify({ version: 1, projectsRoot }, null, "\t")}\n`, { mode: 0o600 });
	await fs.rename(tmp, configFile);
}

/** Builds an allowlist-based child environment on Linux for personal Outpost coding commands. */
export function buildLinuxCodingChildEnv(source: Record<string, string | undefined>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(source)) {
		if (typeof value !== "string") continue;
		if (CODING_INTERNAL_ENV.has(key)) continue;
		if (LINUX_CODING_CHILD_ENV_ALLOWLIST.has(key)) out[key] = value;
	}
	return out;
}

/** Sanitizes one folder slug component for human-readable project/worktree directories. */
function codingSlug(raw: string, maxLen = 48): string {
	const cleaned = raw
		.trim()
		.replace(/^refs\/heads\//, "")
		.replace(/^pim\//, "")
		.replace(/\.git$/i, "")
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^[.-]+|[.-]+$/g, "")
		.slice(0, maxLen)
		.replace(/[.-]+$/, "");
	if (!cleaned || cleaned === "." || cleaned === "..") return "";
	return cleaned;
}

/** Extracts a readable repo slug (`owner-repo` or `repo`) from a repository URL or `owner/name`. */
function codingRepoSlug(repoUrl?: string): string {
	if (!repoUrl) return "";
	const trimmed = repoUrl.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
	if (!trimmed) return "";
	const parts = trimmed.split("/").filter(Boolean);
	if (parts.length >= 2) {
		const owner = codingSlug(parts[parts.length - 2]!, 24);
		const name = codingSlug(parts[parts.length - 1]!, 36);
		if (owner && name && owner !== "git" && owner !== "coding") return `${owner}-${name}`;
		if (name) return name;
	}
	return codingSlug(parts[parts.length - 1] ?? "", 48);
}

function codingFail(code: string, message: string): never {
	throw new CodingWorkspaceError(code, message);
}
const codingCodeOf = (error: unknown): string => (error as { code?: string })?.code ?? "EIO";

/** The one shell command Forge generates as a whole argv element: the git credential helper it stores in the workspace's global git config. Git later runs it through a shell on this host, so the virtual workspace path in it must become this session's real helper path, quoted so a path with spaces or shell metacharacters stays one word. */
const CREDENTIAL_HELPER_COMMAND = `!node ${WORKSPACE}/.config/pim/git/helper.mjs`;
/** Codex's untrusted-project config override referencing the virtual checkout root. */
const CODEX_UNTRUSTED_PROJECT_ARG = `projects={${JSON.stringify(`${WORKSPACE}/repo`)}={trust_level="untrusted"}}`;

/** The process table as pid to (parent, process group), or null where the platform cannot say. */
async function codingProcessTable(): Promise<Map<number, { ppid: number; pgid: number }> | null> {
	try {
		if (process.platform === "linux") {
			const table = new Map<number, { ppid: number; pgid: number }>();
			for (const name of await fs.readdir("/proc")) {
				if (!/^\d+$/.test(name)) continue;
				try {
					const stat = await fs.readFile(`/proc/${name}/stat`, "utf8");
					const close = stat.lastIndexOf(")");
					const fields = stat.slice(close + 2).split(" ");
					table.set(Number(name), { ppid: Number(fields[1]), pgid: Number(fields[2]) });
				} catch {}
			}
			return table;
		}
		const stdout = await new Promise<string>((resolve, reject) => execFile("ps", ["-eo", "pid=,ppid=,pgid="], { timeout: 10_000 }, (error, out) => (error ? reject(error) : resolve(out))));
		const table = new Map<number, { ppid: number; pgid: number }>();
		for (const line of stdout.split("\n")) {
			const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
			if (m) table.set(Number(m[1]), { ppid: Number(m[2]), pgid: Number(m[3]) });
		}
		return table;
	} catch {
		return null;
	}
}

const codingAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return codingCodeOf(error) === "EPERM";
	}
};
const codingGroupAlive = (pgid: number): boolean => {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		return codingCodeOf(error) === "EPERM";
	}
};

/** Pids whose working directory is inside `workReal`, where the platform can say; null where it cannot. */
async function codingProcessesInDir(workReal: string): Promise<Set<number> | null> {
	try {
		if (process.platform === "linux") {
			const found = new Set<number>();
			for (const name of await fs.readdir("/proc")) {
				if (!/^\d+$/.test(name)) continue;
				try {
					const cwd = await fs.readlink(`/proc/${name}/cwd`);
					if (cwd === workReal || cwd.startsWith(`${workReal}/`)) found.add(Number(name));
				} catch {}
			}
			return found;
		}
		const stdout = await new Promise<string>((resolve, reject) => execFile("lsof", ["-n", "-a", "-d", "cwd", "-Fn"], { timeout: 10_000 }, (error, out) => (error ? reject(error) : resolve(out))));
		const found = new Set<number>();
		let pid = 0;
		for (const line of stdout.split("\n")) {
			if (line.startsWith("p")) pid = Number(line.slice(1));
			else if (line.startsWith("n") && pid > 0) {
				const cwd = line.slice(1);
				if (cwd === workReal || cwd.startsWith(`${workReal}/`)) found.add(pid);
			}
		}
		return found;
	} catch {
		return null;
	}
}

export type CodingWorkspaceEngineOptions = {
	/** Backwards-compatible alias for `stateDir`; when given without `projectsRoot`, puts project checkouts under `<baseDir>/projects` so isolated tests stay inside their temp folder. */
	baseDir?: string;
	/** Pim app state directory for metadata, mirrors, and per-session harness auth (`~/.pim/coding-workspaces`). */
	stateDir?: string;
	/** Configurable visible folder for personal Outpost project worktrees (`~/Developer/Pim` by default). */
	projectsRoot?: string;
	/** Optional persisted config file updated when `setProjectsRoot` is called (`~/.pim-computer/coding-config.json`). */
	configFile?: string;
	/** Real user home directory (defaults to `process.env.HOME ?? os.homedir()`); exposed to v2 commands instead of a synthetic HOME. */
	homeDir?: string;
	darwinChildEnv?: (source: Record<string, string | undefined>) => Record<string, string>;
	/** Called after `setProjectsRoot` updates the configured projects folder, so the connection can broadcast updated capabilities. */
	onConfigChange?: (config: CodingWorkspaceConfig) => void;
};

/** Normalizes a `/workspace` relative path into safe segments, refusing NUL bytes, other absolute roots, and `..` escapes past `/workspace`. */
function normalizeCodingRel(rel: string): string[] {
	if (typeof rel !== "string" || rel.includes("\0")) codingFail("EINVAL", "invalid path");
	let r = rel;
	if (r === WORKSPACE) r = "";
	else if (r.startsWith(`${WORKSPACE}/`)) r = r.slice(WORKSPACE.length + 1);
	else if (r.startsWith("/")) codingFail("EACCES", `${rel} is outside the coding workspace`);
	const parts: string[] = [];
	for (const part of r.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (parts.length === 0) codingFail("EACCES", `${rel} is outside the coding workspace`);
			parts.pop();
		} else {
			parts.push(part);
		}
	}
	return parts;
}

/** Verifies that `candidate` stays strictly within `root` (following symlinks as requested), refusing any escape. */
async function resolveWithinRoot(root: string, parts: readonly string[], rel: string, followFinal: boolean): Promise<string> {
	const rootStat = await fs.lstat(root).catch(() => null);
	if (rootStat?.isSymbolicLink()) codingFail("EACCES", `${rel} escapes the coding workspace through a symlinked root`);
	const rootReal = await fs.realpath(root).catch(() => root);
	const candidate = parts.length === 0 ? rootReal : path.resolve(rootReal, ...parts);
	if (candidate !== rootReal && !candidate.startsWith(`${rootReal}${path.sep}`)) codingFail("EACCES", `${rel} is outside the coding workspace`);
	if (candidate === rootReal) return candidate;
	let existing = candidate;
	for (;;) {
		try {
			const real = followFinal || existing !== candidate ? await fs.realpath(existing) : await fs.realpath(path.dirname(existing));
			if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) codingFail("EACCES", `${rel} escapes the coding workspace through a symlink`);
			return candidate;
		} catch (error) {
			if (error instanceof CodingWorkspaceError) throw error;
			if (codingCodeOf(error) !== "ENOENT") throw error;
			const parent = path.dirname(existing);
			if (parent === existing) return candidate;
			existing = parent;
		}
	}
}

/** Walks every segment from `ancestor` down to `target` with `lstat`, failing closed if any segment is a symlink. */
async function assertNoSymlinkBetween(ancestor: string, target: string, missingFinalOk = false): Promise<boolean> {
	const rel = path.relative(ancestor, target);
	if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
		codingFail("ownership_mismatch", `path ${target} is not strictly inside ${ancestor}`);
	}
	const segments = rel.split(path.sep).filter(Boolean);
	let current = ancestor;
	for (let i = 0; i < segments.length; i++) {
		current = path.join(current, segments[i]!);
		try {
			const st = await fs.lstat(current);
			if (st.isSymbolicLink()) codingFail("ownership_mismatch", `refusing to operate through symlinked path ${current}`);
			if (i < segments.length - 1 && !st.isDirectory()) codingFail("ownership_mismatch", `expected directory at ${current}`);
		} catch (error) {
			if (error instanceof CodingWorkspaceError) throw error;
			if (codingCodeOf(error) === "ENOENT") {
				if (missingFinalOk) return false;
				codingFail("ownership_mismatch", `expected path ${current} is missing`);
			}
			throw error;
		}
	}
	return true;
}

/** True only for a canonical absolute path with no NUL bytes, no `.`/`..` traversal segments, and no trailing separator. */
function isCanonicalAbsolutePath(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.includes("\0")) return false;
	if (!path.isAbsolute(value)) return false;
	if (value.length > 1 && value.endsWith(path.sep)) return false;
	const segments = value.split(path.sep);
	if (segments.some((s) => s === "." || s === "..")) return false;
	return path.normalize(value) === value;
}

const CODING_V2_ONLY_META_KEYS = [
	"sessionId",
	"projectsRoot",
	"projectsRootReal",
	"sourcePath",
	"sourceOwnership",
	"sourceIdentity",
	"ephemeral",
	"stateDir",
	"authDir",
	"gitConfigPath",
	"tmpDir",
	"worktree",
] as const;

const CODING_MIRROR_DIR_NAME = /^[a-zA-Z0-9._-]+\.git$/;
const CODING_WORKTREE_NAME = /^[a-zA-Z0-9._-]+$/;

/** Verifies a real non-symlink file or directory at `targetPath` whose canonical path equals `targetPath`. */
async function assertExactRealEntry(targetPath: string, kind: "dir" | "file", allowMissing: boolean, code: string, label: string): Promise<boolean> {
	let st: Awaited<ReturnType<typeof fs.lstat>>;
	try {
		st = await fs.lstat(targetPath);
	} catch (error) {
		if (codingCodeOf(error) === "ENOENT" && allowMissing) return false;
		codingFail(code, `${label} is missing or unreadable`);
	}
	if (st.isSymbolicLink()) codingFail(code, `${label} must not be a symlink`);
	if (kind === "dir" && !st.isDirectory()) codingFail(code, `${label} must be a directory`);
	if (kind === "file" && !st.isFile()) codingFail(code, `${label} must be a regular file`);
	const real = await fs.realpath(targetPath);
	if (real !== targetPath) codingFail(code, `${label} canonical path does not match recorded location`);
	return true;
}

/** Verifies a linked worktree admin directory's reverse `gitdir` -> `<sourcePath>/.git` and `commondir` -> `<mirrorPath>` pointers. */
async function verifyWorktreeReverseBinding(
	gitDir: string,
	expectedSourcePath: string,
	expectedMirrorPath: string,
	errorCode: string,
): Promise<void> {
	const reverseFile = path.join(gitDir, "gitdir");
	let revStat: Awaited<ReturnType<typeof fs.lstat>>;
	try {
		revStat = await fs.lstat(reverseFile);
	} catch {
		codingFail(errorCode, "worktree admin directory is missing its reverse gitdir pointer");
	}
	if (revStat.isSymbolicLink() || !revStat.isFile()) {
		codingFail(errorCode, "worktree reverse gitdir pointer must be a regular file");
	}
	const reverseRaw = (await fs.readFile(reverseFile, "utf8")).slice(0, 4096).trim();
	if (!reverseRaw || reverseRaw.includes("\0")) {
		codingFail(errorCode, "worktree reverse gitdir pointer is empty or invalid");
	}
	const reverseResolved = path.resolve(gitDir, reverseRaw);
	if (path.basename(reverseResolved) !== ".git") {
		codingFail(errorCode, "worktree reverse gitdir pointer does not reference a .git file");
	}
	const reverseParent = path.dirname(reverseResolved);
	let reverseParentCanonical = path.normalize(reverseParent);
	if (existsSync(reverseParent)) {
		const pStat = await fs.lstat(reverseParent);
		if (pStat.isSymbolicLink() || !pStat.isDirectory()) {
			codingFail(errorCode, "worktree reverse gitdir target directory is invalid or symlinked");
		}
		reverseParentCanonical = await fs.realpath(reverseParent);
	}
	if (reverseParentCanonical !== expectedSourcePath) {
		codingFail(errorCode, "worktree admin directory does not point back to this session's sourcePath");
	}

	const commonFile = path.join(gitDir, "commondir");
	let commonStat: Awaited<ReturnType<typeof fs.lstat>>;
	try {
		commonStat = await fs.lstat(commonFile);
	} catch {
		codingFail(errorCode, "worktree admin directory is missing commondir");
	}
	if (commonStat.isSymbolicLink() || !commonStat.isFile()) {
		codingFail(errorCode, "worktree commondir must be a regular file");
	}
	const commonRaw = (await fs.readFile(commonFile, "utf8")).slice(0, 4096).trim();
	if (!commonRaw || commonRaw.includes("\0")) {
		codingFail(errorCode, "worktree commondir is empty or invalid");
	}
	const commonResolved = path.resolve(gitDir, commonRaw);
	const commonReal = await fs.realpath(commonResolved).catch(() => null);
	if (!commonReal || commonReal !== expectedMirrorPath) {
		codingFail(errorCode, "worktree commondir does not resolve to the bound Pim mirror");
	}
}

/** True only when two metadata snapshots agree on every identity, layout, and ownership field. */
function metaOwnershipMatches(a: CodingMeta, b: CodingMeta): boolean {
	if (a.version !== b.version || a.createdAt !== b.createdAt) return false;
	if (a.version === 1 && b.version === 1) return true;
	if (a.version !== 2 || b.version !== 2) return false;
	if (
		a.sessionId !== b.sessionId ||
		a.stateDir !== b.stateDir ||
		a.sourcePath !== b.sourcePath ||
		a.sourceOwnership !== b.sourceOwnership ||
		a.ephemeral !== b.ephemeral ||
		a.projectsRoot !== b.projectsRoot ||
		a.projectsRootReal !== b.projectsRootReal ||
		a.authDir !== b.authDir ||
		a.gitConfigPath !== b.gitConfigPath ||
		a.tmpDir !== b.tmpDir
	) {
		return false;
	}
	if ((a.sourceIdentity === null) !== (b.sourceIdentity === null)) return false;
	if (a.sourceIdentity && b.sourceIdentity && (a.sourceIdentity.dev !== b.sourceIdentity.dev || a.sourceIdentity.ino !== b.sourceIdentity.ino)) {
		return false;
	}
	if ((a.worktree === null) !== (b.worktree === null)) return false;
	if (
		a.worktree &&
		b.worktree &&
		(a.worktree.mirrorPath !== b.worktree.mirrorPath || a.worktree.worktreeName !== b.worktree.worktreeName || a.worktree.gitDir !== b.worktree.gitDir)
	) {
		return false;
	}
	return true;
}

export type CodingVerifiedSiblingWorktrees = {
	mirrorPath: string;
	selfSourcePath: string;
	siblings: { sessionId: string; sourcePath: string; gitDir: string }[];
};

export class CodingWorkspaceEngine {
	/** This boot's identity: a freeze taken by an earlier boot can never destroy here. */
	readonly instanceId = randomUUID();
	readonly #homeDir: string;
	readonly #stateDir: string;
	#projectsRoot: string;
	readonly #configFile?: string;
	readonly #darwinChildEnv?: (source: Record<string, string | undefined>) => Record<string, string>;
	readonly #onConfigChange?: (config: CodingWorkspaceConfig) => void;
	readonly #sessions = new Map<string, CodingSessionState>();
	readonly #locks = new Map<string, Promise<void>>();
	readonly #mirrorLocks = new Map<string, Promise<void>>();

	constructor(options: CodingWorkspaceEngineOptions = {}) {
		this.#homeDir = path.resolve(options.homeDir ?? process.env.HOME ?? os.homedir());
		this.#stateDir = path.resolve(options.stateDir ?? options.baseDir ?? defaultCodingStateDir(this.#homeDir));
		this.#projectsRoot = options.projectsRoot
			? path.resolve(expandHomeDir(options.projectsRoot, this.#homeDir))
			: options.baseDir && !options.stateDir
				? path.join(this.#stateDir, "projects")
				: defaultCodingProjectsDir(this.#homeDir);
		this.#configFile = options.configFile ? path.resolve(options.configFile) : undefined;
		this.#darwinChildEnv = options.darwinChildEnv;
		this.#onConfigChange = options.onConfigChange;
	}

	get projectsRoot(): string {
		return this.#projectsRoot;
	}

	get stateDir(): string {
		return this.#stateDir;
	}

	getConfig(): CodingWorkspaceConfig {
		return {
			projectsRoot: this.#projectsRoot,
			defaultProjectsRoot: defaultCodingProjectsDir(this.#homeDir),
			stateDir: this.#stateDir,
		};
	}

	/** Validates and updates the projects folder for future sessions only; existing sessions keep their recorded paths untouched. */
	async setProjectsRoot(nextRoot: string): Promise<CodingWorkspaceConfig> {
		const validated = await validateCodingProjectsRoot(nextRoot, { homeDir: this.#homeDir, stateDir: this.#stateDir });
		if (this.#configFile) await writeCodingConfigFile(validated, this.#configFile);
		this.#projectsRoot = validated;
		const cfg = this.getConfig();
		this.#onConfigChange?.(cfg);
		return cfg;
	}

	/** Runs `fn` alone for this session: admission, mutation, quiesce and destroy can never overlap. */
	async #withSession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
		const previous = this.#locks.get(sessionId) ?? Promise.resolve();
		let release!: () => void;
		const mine = new Promise<void>((resolve) => {
			release = resolve;
		});
		const chain = previous.then(() => mine);
		this.#locks.set(sessionId, chain);
		await previous;
		try {
			return await fn();
		} finally {
			release();
			if (this.#locks.get(sessionId) === chain) this.#locks.delete(sessionId);
		}
	}

	async #withMirror<T>(mirrorPath: string, fn: () => Promise<T>): Promise<T> {
		const previous = this.#mirrorLocks.get(mirrorPath) ?? Promise.resolve();
		let release!: () => void;
		const mine = new Promise<void>((resolve) => {
			release = resolve;
		});
		const chain = previous.then(() => mine);
		this.#mirrorLocks.set(mirrorPath, chain);
		await previous;
		try {
			return await fn();
		} finally {
			release();
			if (this.#mirrorLocks.get(mirrorPath) === chain) this.#mirrorLocks.delete(mirrorPath);
		}
	}

	#dir(sessionId: string): string {
		if (!CODING_SESSION_ID.test(sessionId)) codingFail("EINVAL", `session id ${sessionId} is not a name a coding session may have`);
		return path.join(this.#stateDir, sessionId);
	}

	#mirrorsDir(): string {
		return path.join(this.#stateDir, "mirrors");
	}

	#v1Work(sessionId: string): string {
		return path.join(this.#dir(sessionId), "work");
	}

	/** Canonical path of `<stateDir>/mirrors` (resolving `<stateDir>` so comparisons are always canonical). */
	async #canonicalMirrorsDir(): Promise<string> {
		const stateBaseReal = await fs.realpath(this.#stateDir).catch(() => path.resolve(this.#stateDir));
		const mirrorsPath = path.join(stateBaseReal, "mirrors");
		if (existsSync(mirrorsPath)) {
			const st = await fs.lstat(mirrorsPath);
			if (st.isSymbolicLink() || !st.isDirectory()) {
				codingFail("ownership_mismatch", "Pim mirrors directory must be a real directory, not a symlink");
			}
			return await fs.realpath(mirrorsPath);
		}
		return mirrorsPath;
	}

	/** Always reads and strictly validates a session's `meta.json` directly from disk, refusing traversal, symlinks, version stripping, or tamper. */
	async #readMetaFromDisk(sessionId: string): Promise<CodingMeta> {
		const dir = this.#dir(sessionId);
		const metaFile = path.join(dir, "meta.json");
		if (!existsSync(metaFile)) {
			if (existsSync(dir)) codingFail("metadata_invalid", `coding session ${sessionId} is missing meta.json`);
			codingFail("session_not_found", `no such coding session ${sessionId}`);
		}
		const stateBaseReal = await fs.realpath(this.#stateDir).catch(() => null);
		if (!stateBaseReal) codingFail("metadata_invalid", "coding state root is missing");
		const dirStat = await fs.lstat(dir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) codingFail("metadata_invalid", `coding session state directory ${sessionId} is invalid`);
		const actualStateReal = await fs.realpath(dir);
		if (actualStateReal !== path.join(stateBaseReal, sessionId)) {
			codingFail("metadata_invalid", `coding session state directory ${sessionId} resolved outside state root`);
		}
		const metaStat = await fs.lstat(metaFile);
		if (metaStat.isSymbolicLink() || !metaStat.isFile()) codingFail("metadata_invalid", `coding session metadata for ${sessionId} is invalid`);
		let raw: Record<string, unknown>;
		try {
			const parsed = JSON.parse(await fs.readFile(metaFile, "utf8")) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
			raw = parsed as Record<string, unknown>;
		} catch {
			codingFail("metadata_invalid", `coding session ${sessionId} has corrupt metadata`);
		}
		const executions = Array.isArray(raw.executions) ? (raw.executions as CodingLedgerEntry[]) : [];
		const frozen = (raw.frozen ?? null) as CodingFrozen | null;
		const createdAt = typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : null;
		if (createdAt === null) codingFail("metadata_invalid", `coding session ${sessionId} metadata is missing createdAt`);
		const everSpawned = raw.everSpawned === true || executions.length > 0;
		const uncertain = raw.uncertain === true || executions.some((e) => e.endedAt === null);

		if (raw.version === undefined || raw.version === 1) {
			// Refuse version-stripped v2 metadata or v2 session directories masquerading as legacy v1.
			for (const key of CODING_V2_ONLY_META_KEYS) {
				if (key in raw) {
					codingFail("metadata_invalid", `coding session ${sessionId} carries v2 metadata key ${key} without version 2`);
				}
			}
			if (existsSync(path.join(actualStateReal, "auth")) || existsSync(path.join(actualStateReal, "gitconfig"))) {
				codingFail("metadata_invalid", `coding session ${sessionId} has v2 layout on disk but legacy version metadata`);
			}
			await assertExactRealEntry(path.join(actualStateReal, "work"), "dir", false, "metadata_invalid", `legacy session ${sessionId} work dir`);
			await assertExactRealEntry(path.join(actualStateReal, "home"), "dir", false, "metadata_invalid", `legacy session ${sessionId} home dir`);
			await assertExactRealEntry(path.join(actualStateReal, "tmp"), "dir", true, "metadata_invalid", `legacy session ${sessionId} tmp dir`);
			return { version: 1, createdAt, frozen, executions, everSpawned, uncertain };
		}

		if (raw.version !== 2) {
			codingFail("metadata_invalid", `coding session ${sessionId} has unsupported metadata version ${String(raw.version)}`);
		}

		if (raw.sessionId !== sessionId) codingFail("metadata_invalid", `coding session ${sessionId} metadata sessionId mismatch`);
		if (!isCanonicalAbsolutePath(raw.stateDir) || raw.stateDir !== actualStateReal) {
			codingFail("metadata_invalid", `coding session ${sessionId} stateDir does not match current state path (possible copy or tamper)`);
		}
		if (raw.sourceOwnership !== "pim_owned_worktree" && raw.sourceOwnership !== "pim_owned_dir" && raw.sourceOwnership !== "attached_user_path") {
			codingFail("metadata_invalid", `coding session ${sessionId} has invalid sourceOwnership`);
		}
		const expectedAuthDir = path.join(actualStateReal, "auth");
		const expectedGitConfigPath = path.join(actualStateReal, "gitconfig");
		const expectedTmpDir = path.join(actualStateReal, "tmp");
		if (!isCanonicalAbsolutePath(raw.authDir) || raw.authDir !== expectedAuthDir) {
			codingFail("metadata_invalid", `coding session ${sessionId} has invalid authDir`);
		}
		if (!isCanonicalAbsolutePath(raw.gitConfigPath) || raw.gitConfigPath !== expectedGitConfigPath) {
			codingFail("metadata_invalid", `coding session ${sessionId} has invalid gitConfigPath`);
		}
		if (!isCanonicalAbsolutePath(raw.tmpDir) || raw.tmpDir !== expectedTmpDir) {
			codingFail("metadata_invalid", `coding session ${sessionId} has invalid tmpDir`);
		}
		await assertExactRealEntry(expectedAuthDir, "dir", false, "metadata_invalid", `session ${sessionId} authDir`);
		await assertExactRealEntry(expectedGitConfigPath, "file", true, "metadata_invalid", `session ${sessionId} gitConfigPath`);
		await assertExactRealEntry(expectedTmpDir, "dir", true, "metadata_invalid", `session ${sessionId} tmpDir`);

		if (!isCanonicalAbsolutePath(raw.sourcePath)) {
			codingFail("metadata_invalid", `coding session ${sessionId} has non-canonical or invalid sourcePath`);
		}
		const ephemeral = raw.ephemeral === true;
		let projectsRoot: string | null = null;
		let projectsRootReal: string | null = null;
		if (raw.sourceOwnership === "attached_user_path") {
			if (ephemeral) codingFail("metadata_invalid", `attached session ${sessionId} cannot be ephemeral`);
			if (raw.projectsRoot !== null && raw.projectsRoot !== undefined) codingFail("metadata_invalid", `attached session ${sessionId} cannot set projectsRoot`);
			if (raw.projectsRootReal !== null && raw.projectsRootReal !== undefined) codingFail("metadata_invalid", `attached session ${sessionId} cannot set projectsRootReal`);
			if (existsSync(raw.sourcePath)) {
				await assertExactRealEntry(raw.sourcePath, "dir", false, "ownership_mismatch", `attached session ${sessionId} sourcePath`);
			}
		} else if (ephemeral) {
			const expectedEphemeralSource = path.join(actualStateReal, "work", "repo");
			if (raw.sourcePath !== expectedEphemeralSource) {
				codingFail("ownership_mismatch", `ephemeral session ${sessionId} sourcePath does not match expected state path`);
			}
			if (raw.projectsRootReal !== null && raw.projectsRootReal !== undefined) {
				codingFail("metadata_invalid", `ephemeral session ${sessionId} cannot set projectsRootReal`);
			}
			await assertNoSymlinkBetween(actualStateReal, raw.sourcePath, true);
		} else {
			if (!isCanonicalAbsolutePath(raw.projectsRootReal)) {
				codingFail("metadata_invalid", `coding session ${sessionId} has invalid projectsRootReal`);
			}
			projectsRootReal = raw.projectsRootReal;
			projectsRoot = typeof raw.projectsRoot === "string" && isCanonicalAbsolutePath(raw.projectsRoot) ? raw.projectsRoot : projectsRootReal;
			const relSource = path.relative(projectsRootReal, raw.sourcePath);
			if (!relSource || relSource === "." || relSource.startsWith("..") || path.isAbsolute(relSource)) {
				codingFail("ownership_mismatch", `coding session ${sessionId} sourcePath is outside recorded projectsRootReal`);
			}
			if (existsSync(projectsRootReal)) {
				await assertExactRealEntry(projectsRootReal, "dir", false, "ownership_mismatch", `session ${sessionId} projectsRootReal`);
				await assertNoSymlinkBetween(projectsRootReal, raw.sourcePath, true);
			}
		}

		const sourceIdentity =
			raw.sourceIdentity &&
			typeof raw.sourceIdentity === "object" &&
			typeof (raw.sourceIdentity as CodingSourceIdentity).dev === "number" &&
			Number.isFinite((raw.sourceIdentity as CodingSourceIdentity).dev) &&
			typeof (raw.sourceIdentity as CodingSourceIdentity).ino === "number" &&
			Number.isFinite((raw.sourceIdentity as CodingSourceIdentity).ino)
				? { dev: (raw.sourceIdentity as CodingSourceIdentity).dev, ino: (raw.sourceIdentity as CodingSourceIdentity).ino }
				: null;

		let worktree: CodingWorktreeBinding | null = null;
		if (raw.worktree !== null && raw.worktree !== undefined) {
			if (raw.sourceOwnership !== "pim_owned_worktree") {
				codingFail("metadata_invalid", `coding session ${sessionId} has worktree binding without pim_owned_worktree ownership`);
			}
			const w = raw.worktree as Partial<CodingWorktreeBinding>;
			if (
				typeof w !== "object" ||
				!isCanonicalAbsolutePath(w.mirrorPath) ||
				!isCanonicalAbsolutePath(w.gitDir) ||
				typeof w.worktreeName !== "string" ||
				!CODING_WORKTREE_NAME.test(w.worktreeName) ||
				w.worktreeName === "." ||
				w.worktreeName === ".."
			) {
				codingFail("metadata_invalid", `coding session ${sessionId} has malformed worktree binding`);
			}
			const mirrorsReal = await this.#canonicalMirrorsDir();
			const mirrorBase = path.basename(w.mirrorPath);
			if (!CODING_MIRROR_DIR_NAME.test(mirrorBase) || w.mirrorPath !== path.join(mirrorsReal, mirrorBase)) {
				codingFail("ownership_mismatch", `coding session ${sessionId} worktree mirrorPath escapes Pim's mirrors directory`);
			}
			if (w.gitDir !== path.join(w.mirrorPath, "worktrees", w.worktreeName)) {
				codingFail("ownership_mismatch", `coding session ${sessionId} worktree gitDir does not match mirrorPath/worktrees/worktreeName`);
			}
			if (existsSync(mirrorsReal)) {
				await assertNoSymlinkBetween(mirrorsReal, w.mirrorPath, true);
				if (existsSync(w.mirrorPath)) {
					await assertNoSymlinkBetween(w.mirrorPath, w.gitDir, true);
				}
			}
			worktree = { mirrorPath: w.mirrorPath, worktreeName: w.worktreeName, gitDir: w.gitDir };
		} else if (raw.sourceOwnership === "pim_owned_worktree") {
			codingFail("metadata_invalid", `coding session ${sessionId} declares pim_owned_worktree without a worktree binding`);
		}

		return {
			version: 2,
			sessionId,
			createdAt,
			projectsRoot,
			projectsRootReal,
			sourcePath: raw.sourcePath,
			sourceOwnership: raw.sourceOwnership,
			sourceIdentity,
			ephemeral,
			stateDir: raw.stateDir,
			authDir: raw.authDir,
			gitConfigPath: raw.gitConfigPath,
			tmpDir: raw.tmpDir,
			worktree,
			frozen,
			executions,
			everSpawned,
			uncertain,
		};
	}

	/** Loads a session's state from cache or validates it from disk fail-closed. */
	async #load(sessionId: string): Promise<CodingSessionState> {
		const cached = this.#sessions.get(sessionId);
		if (cached) return cached;
		const meta = await this.#readMetaFromDisk(sessionId);
		const fresh: CodingSessionState = { meta, execs: new Set<CodingRunningExec>(), writes: 0 };
		this.#sessions.set(sessionId, fresh);
		return fresh;
	}

	async #save(sessionId: string, meta: CodingMeta): Promise<void> {
		const dir = this.#dir(sessionId);
		const tmp = path.join(dir, `meta-${randomUUID()}.tmp`);
		await fs.writeFile(tmp, JSON.stringify(meta), { mode: 0o600 });
		await fs.rename(tmp, path.join(dir, "meta.json"));
	}

	#checkFrozen(session: { meta: CodingMeta }, token?: string, writable = false): void {
		const frozen = session.meta.frozen;
		if (!frozen) return;
		if (writable) codingFail("session_frozen", "the coding session is frozen for verified teardown");
		if (!token || token !== frozen.token) codingFail("session_frozen", "the coding session is frozen for verified teardown");
	}

	/** Picks a unique, clean source path under `projectsRootReal` for a new personal Outpost session. */
	#pickProjectSourcePath(projectsRootReal: string, sessionId: string, repo?: CodingCreateOptions["repo"]): string {
		const repoSlug = codingRepoSlug(repo?.url);
		const branchSlug = codingSlug(repo?.branch ?? "", 32);
		const shortId = sessionId.slice(-8);
		if (repoSlug) {
			const wtName = branchSlug ? `${branchSlug}-${shortId}` : sessionId;
			const preferred = path.join(projectsRootReal, repoSlug, wtName);
			if (!existsSync(preferred)) return preferred;
			return path.join(projectsRootReal, repoSlug, sessionId);
		}
		return path.join(projectsRootReal, sessionId);
	}

	/**
	 * Reads and strictly validates a Pim-managed Git worktree `.git` pointer on `meta.sourcePath`,
	 * including canonical containment inside `<stateDir>/mirrors/<repo>.git/worktrees/<name>`,
	 * symlink checks, reverse `<gitDir>/gitdir` -> `<sourcePath>/.git` and `<gitDir>/commondir` -> `<mirrorPath>`
	 * verification, and exact agreement with any already-recorded `meta.worktree` binding.
	 */
	async #inspectBoundWorktree(meta: CodingMetaV2, errorCode: string): Promise<CodingWorktreeBinding> {
		if (meta.sourceOwnership === "attached_user_path") {
			codingFail(errorCode, "attached user repositories do not expose a Pim mirror worktree binding");
		}
		const dotGit = path.join(meta.sourcePath, ".git");
		let st: Awaited<ReturnType<typeof fs.lstat>>;
		try {
			st = await fs.lstat(dotGit);
		} catch (error) {
			if (codingCodeOf(error) === "ENOENT") codingFail(errorCode === "EACCES" ? "ENOENT" : errorCode, "worktree .git pointer does not exist");
			throw error;
		}
		if (st.isSymbolicLink() || !st.isFile()) {
			codingFail(errorCode, "worktree .git must be a regular file pointing to Pim's mirror");
		}
		const content = (await fs.readFile(dotGit, "utf8")).slice(0, 4096);
		const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
		if (!match?.[1]) codingFail(errorCode, "worktree .git file is malformed");
		const rawTarget = path.resolve(meta.sourcePath, match[1]);
		const mirrorsDir = this.#mirrorsDir();
		if (!existsSync(mirrorsDir)) codingFail(errorCode, "worktree gitdir escapes Pim's mirrors directory");
		const mirrorsReal = await this.#canonicalMirrorsDir();
		if (!rawTarget.startsWith(`${mirrorsReal}${path.sep}`)) {
			codingFail(errorCode, "worktree gitdir points outside Pim's mirrors directory");
		}
		await assertNoSymlinkBetween(mirrorsReal, rawTarget, false).catch((err) => {
			if (err instanceof CodingWorkspaceError) codingFail(errorCode, err.message);
			throw err;
		});
		const targetStat = await fs.lstat(rawTarget).catch(() => null);
		if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
			codingFail(errorCode, "worktree gitdir target is missing or not a real directory");
		}
		const targetReal = await fs.realpath(rawTarget);
		if (targetReal !== rawTarget || !targetReal.startsWith(`${mirrorsReal}${path.sep}`)) {
			codingFail(errorCode, "worktree gitdir points outside Pim's mirrors directory");
		}
		const relFromMirrors = path.relative(mirrorsReal, targetReal).split(path.sep);
		// Expected structure: <repoHash>.git / worktrees / <worktreeName>
		if (
			relFromMirrors.length !== 3 ||
			!CODING_MIRROR_DIR_NAME.test(relFromMirrors[0]!) ||
			relFromMirrors[1] !== "worktrees" ||
			!CODING_WORKTREE_NAME.test(relFromMirrors[2]!) ||
			relFromMirrors[2] === "." ||
			relFromMirrors[2] === ".."
		) {
			codingFail(errorCode, "worktree gitdir does not match a Pim mirror worktree admin directory");
		}
		const mirrorPath = path.join(mirrorsReal, relFromMirrors[0]!);
		const worktreeName = relFromMirrors[2]!;
		await verifyWorktreeReverseBinding(targetReal, meta.sourcePath, mirrorPath, errorCode);
		if (meta.worktree !== null || meta.sourceOwnership === "pim_owned_worktree") {
			if (
				!meta.worktree ||
				meta.worktree.gitDir !== targetReal ||
				meta.worktree.mirrorPath !== mirrorPath ||
				meta.worktree.worktreeName !== worktreeName
			) {
				codingFail(errorCode, "worktree .git target does not match this session's bound worktree gitdir");
			}
		}
		return { mirrorPath, worktreeName, gitDir: targetReal };
	}

	/**
	 * Reads and strictly validates a Pim-managed Git worktree `.git` pointer on `meta.sourcePath`.
	 * Transitions an unbound `pim_owned_dir` to `pim_owned_worktree` on first verified bind;
	 * once bound, refuses any mismatched `.git` pointer fail-closed.
	 */
	async #resolveWorktreeGitDir(session: CodingSessionState): Promise<string> {
		if (session.meta.version !== 2) codingFail("EACCES", "legacy v1 session has no separated worktree gitdir");
		const meta = session.meta;
		const binding = await this.#inspectBoundWorktree(meta, "EACCES");
		if (meta.sourceOwnership === "pim_owned_dir" && meta.worktree === null) {
			session.meta = {
				...meta,
				sourceOwnership: "pim_owned_worktree",
				worktree: binding,
			};
			await this.#save(meta.sessionId, session.meta);
		}
		return binding.gitDir;
	}

	/**
	 * Returns verified Pim-owned sibling worktrees sharing the same Pim bare mirror as `sessionId`,
	 * or `null` when `sessionId` is not a verified v2 Pim-mirror linked worktree.
	 * Only sibling sessions with valid on-disk v2 metadata, matching directory inode, and valid
	 * bidirectional `.git` <-> mirror `gitdir`/`commondir` bindings are included.
	 */
	async verifiedSiblingWorktrees(sessionId: string, token?: string): Promise<CodingVerifiedSiblingWorktrees | null> {
		return this.#withSession(sessionId, async () => {
			const session = await this.#load(sessionId);
			this.#checkFrozen(session, token);
			if (session.meta.version !== 2) return null;
			const meta = session.meta;
			if (meta.ephemeral || meta.sourceOwnership === "attached_user_path") return null;
			const selfBinding = await this.#inspectBoundWorktree(meta, "EACCES").catch(() => null);
			if (!selfBinding) return null;

			const siblings: { sessionId: string; sourcePath: string; gitDir: string }[] = [];
			const entries = await fs.readdir(this.#stateDir).catch(() => [] as string[]);
			for (const otherId of entries) {
				if (otherId === sessionId || otherId === "mirrors" || !CODING_SESSION_ID.test(otherId)) continue;
				let otherMeta: CodingMeta;
				try {
					otherMeta = await this.#readMetaFromDisk(otherId);
				} catch {
					continue;
				}
				if (otherMeta.version !== 2 || otherMeta.ephemeral || otherMeta.sourceOwnership === "attached_user_path") continue;
				if (!otherMeta.projectsRootReal || !otherMeta.sourceIdentity) continue;
				try {
					await assertNoSymlinkBetween(otherMeta.projectsRootReal, otherMeta.sourcePath, false);
					const st = await fs.lstat(otherMeta.sourcePath);
					if (st.isSymbolicLink() || !st.isDirectory()) continue;
					if (st.dev !== otherMeta.sourceIdentity.dev || st.ino !== otherMeta.sourceIdentity.ino) continue;
					if ((await fs.realpath(otherMeta.sourcePath)) !== otherMeta.sourcePath) continue;
					const otherBinding = await this.#inspectBoundWorktree(otherMeta, "ownership_mismatch");
					if (otherBinding.mirrorPath !== selfBinding.mirrorPath) continue;
					if (otherBinding.gitDir === selfBinding.gitDir) continue;
					siblings.push({ sessionId: otherId, sourcePath: otherMeta.sourcePath, gitDir: otherBinding.gitDir });
				} catch {
					continue;
				}
			}
			return { mirrorPath: selfBinding.mirrorPath, selfSourcePath: meta.sourcePath, siblings };
		});
	}

	/** Verifies v2 ownership metadata, containment, absence of symlinks, inode identity, and exact worktree bindings before destructive operations. */
	async #verifyV2SourceForDestroy(meta: CodingMetaV2): Promise<{ exists: boolean; mirrorPath: string | null }> {
		const actualStateReal = await fs.realpath(this.#dir(meta.sessionId));
		if (meta.stateDir !== actualStateReal) {
			codingFail("ownership_mismatch", "session state directory does not match recorded metadata");
		}
		if (meta.sourceOwnership === "attached_user_path") {
			return { exists: false, mirrorPath: null };
		}
		const container = meta.ephemeral ? meta.stateDir : meta.projectsRootReal;
		if (!container || !isCanonicalAbsolutePath(container)) {
			codingFail("ownership_mismatch", "session metadata is missing its owning container root");
		}
		if (!meta.ephemeral) {
			await validateCodingProjectsRoot(container, { homeDir: this.#homeDir, stateDir: this.#stateDir }).catch((err) => {
				codingFail("ownership_mismatch", `recorded projects root is unsafe for cleanup: ${err instanceof Error ? err.message : String(err)}`);
			});
		}
		const containerReal = await fs.realpath(container).catch(() => null);
		if (!containerReal || containerReal !== container) {
			codingFail("ownership_mismatch", "recorded projects root no longer matches its canonical path");
		}
		const relSource = path.relative(containerReal, meta.sourcePath);
		if (!relSource || relSource === "." || relSource.startsWith("..") || path.isAbsolute(relSource)) {
			codingFail("ownership_mismatch", "recorded sourcePath is outside its owning container root");
		}
		const present = await assertNoSymlinkBetween(containerReal, meta.sourcePath, true);
		if (!present) {
			// Source folder is already absent: never prune an arbitrary metadata mirrorPath without verifying a bound worktree admin dir pointing back to this exact sourcePath.
			if (!meta.worktree) return { exists: false, mirrorPath: null };
			const mirrorsReal = await this.#canonicalMirrorsDir();
			const mirrorBase = path.basename(meta.worktree.mirrorPath);
			if (
				!CODING_MIRROR_DIR_NAME.test(mirrorBase) ||
				meta.worktree.mirrorPath !== path.join(mirrorsReal, mirrorBase) ||
				meta.worktree.gitDir !== path.join(meta.worktree.mirrorPath, "worktrees", meta.worktree.worktreeName)
			) {
				codingFail("ownership_mismatch", "recorded worktree binding escapes Pim's mirrors directory; refusing cleanup");
			}
			if (!existsSync(meta.worktree.mirrorPath)) return { exists: false, mirrorPath: null };
			await assertNoSymlinkBetween(mirrorsReal, meta.worktree.mirrorPath, false);
			const adminPresent = await assertNoSymlinkBetween(meta.worktree.mirrorPath, meta.worktree.gitDir, true);
			if (!adminPresent) return { exists: false, mirrorPath: null };
			const adminStat = await fs.lstat(meta.worktree.gitDir);
			if (adminStat.isSymbolicLink() || !adminStat.isDirectory()) {
				codingFail("ownership_mismatch", "bound worktree admin dir is invalid; refusing cleanup");
			}
			await verifyWorktreeReverseBinding(meta.worktree.gitDir, meta.sourcePath, meta.worktree.mirrorPath, "ownership_mismatch");
			return { exists: false, mirrorPath: meta.worktree.mirrorPath };
		}
		const st = await fs.lstat(meta.sourcePath);
		if (st.isSymbolicLink() || !st.isDirectory()) {
			codingFail("ownership_mismatch", "sourcePath is no longer a real directory; refusing to delete");
		}
		if (!meta.sourceIdentity || st.dev !== meta.sourceIdentity.dev || st.ino !== meta.sourceIdentity.ino) {
			codingFail("ownership_mismatch", "sourcePath inode identity does not match the directory Pim created; refusing to delete");
		}
		const sourceReal = await fs.realpath(meta.sourcePath);
		if (sourceReal !== meta.sourcePath || !sourceReal.startsWith(`${containerReal}${path.sep}`)) {
			codingFail("ownership_mismatch", "sourcePath resolved outside its owning container root; refusing to delete");
		}
		let mirrorPath: string | null = null;
		const dotGit = path.join(meta.sourcePath, ".git");
		if (existsSync(dotGit)) {
			const gitStat = await fs.lstat(dotGit);
			if (gitStat.isSymbolicLink()) codingFail("ownership_mismatch", "sourcePath .git is a symlink; refusing to delete");
			if (gitStat.isFile()) {
				const verifiedBinding = await this.#inspectBoundWorktree(meta, "ownership_mismatch");
				mirrorPath = verifiedBinding.mirrorPath;
			} else if (meta.sourceOwnership === "pim_owned_worktree") {
				codingFail("ownership_mismatch", "expected Pim-owned worktree .git file, found directory; refusing to delete");
			}
		} else if (meta.sourceOwnership === "pim_owned_worktree") {
			codingFail("ownership_mismatch", "expected Pim-owned worktree .git file is missing; refusing to delete");
		}
		return { exists: true, mirrorPath };
	}

	async create(sessionId: string, options: CodingCreateOptions = {}): Promise<CodingSessionInfo> {
		return this.#withSession(sessionId, async () => {
			const dir = this.#dir(sessionId);
			if (existsSync(path.join(dir, "meta.json"))) {
				// Idempotent reconciliation keeps the live session object and preserves its original layout/paths (v1 or v2).
				const existing = await this.#load(sessionId);
				return {
					sessionId,
					createdAt: existing.meta.createdAt,
					layoutVersion: existing.meta.version,
					...(existing.meta.version === 2 ? { sourcePath: existing.meta.sourcePath, sourceOwnership: existing.meta.sourceOwnership } : {}),
				};
			}
			if (existsSync(dir)) {
				codingFail("metadata_invalid", `coding session directory ${sessionId} already exists without meta.json`);
			}
			await fs.mkdir(this.#stateDir, { recursive: true, mode: 0o700 });
			await fs.mkdir(this.#mirrorsDir(), { recursive: true, mode: 0o700 });
			await fs.mkdir(dir, { recursive: true, mode: 0o700 });
			const stateReal = await fs.realpath(dir);
			const authDir = path.join(stateReal, "auth");
			const tmpDir = path.join(stateReal, "tmp");
			const gitConfigPath = path.join(stateReal, "gitconfig");
			await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
			await fs.mkdir(tmpDir, { recursive: true, mode: 0o700 });
			await fs.writeFile(gitConfigPath, "", { mode: 0o600 });

			const isAttached = typeof options.attachedPath === "string" && options.attachedPath.trim() !== "";
			const ephemeral = !isAttached && (options.ephemeral === true || (options.repo !== undefined && !options.repo.url) || /^(?:login|quota)-/.test(sessionId));

			let projectsRoot: string | null = null;
			let projectsRootReal: string | null = null;
			let sourcePath: string;
			let sourceOwnership: CodingSourceOwnership;
			let sourceIdentity: CodingSourceIdentity | null = null;

			try {
				if (isAttached) {
					const rawAttached = expandHomeDir(options.attachedPath!, this.#homeDir);
					if (!path.isAbsolute(rawAttached)) codingFail("EINVAL", "attachedPath must be an absolute path");
					const attachedReal = await fs.realpath(rawAttached);
					const st = await fs.lstat(attachedReal);
					if (!st.isDirectory()) codingFail("ENOTDIR", "attachedPath is not a directory");
					const homeReal = await fs.realpath(this.#homeDir).catch(() => this.#homeDir);
					if (attachedReal === path.sep || attachedReal === homeReal) {
						codingFail("EINVAL", "attachedPath cannot be / or your home directory");
					}
					sourcePath = attachedReal;
					sourceOwnership = "attached_user_path";
					sourceIdentity = { dev: st.dev, ino: st.ino };
				} else if (ephemeral) {
					sourcePath = path.join(stateReal, "work", "repo");
					await fs.mkdir(sourcePath, { recursive: true, mode: 0o700 });
					const st = await fs.lstat(sourcePath);
					sourceOwnership = "pim_owned_dir";
					sourceIdentity = { dev: st.dev, ino: st.ino };
				} else {
					const validatedRoot = await validateCodingProjectsRoot(this.#projectsRoot, { homeDir: this.#homeDir, stateDir: this.#stateDir });
					await fs.mkdir(validatedRoot, { recursive: true });
					projectsRoot = validatedRoot;
					projectsRootReal = await fs.realpath(validatedRoot);
					const chosen = this.#pickProjectSourcePath(projectsRootReal, sessionId, options.repo);
					const parent = path.dirname(chosen);
					if (parent !== projectsRootReal) {
						if (existsSync(parent)) {
							await assertNoSymlinkBetween(projectsRootReal, parent, false);
						} else {
							await fs.mkdir(parent, { recursive: true });
						}
					}
					await fs.mkdir(chosen);
					await assertNoSymlinkBetween(projectsRootReal, chosen, false);
					const st = await fs.lstat(chosen);
					sourcePath = await fs.realpath(chosen);
					if (!sourcePath.startsWith(`${projectsRootReal}${path.sep}`)) {
						codingFail("EACCES", "created project workspace resolved outside projectsRoot");
					}
					sourceOwnership = "pim_owned_dir";
					sourceIdentity = { dev: st.dev, ino: st.ino };
				}
			} catch (error) {
				await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
				throw error;
			}

			const meta: CodingMetaV2 = {
				version: 2,
				sessionId,
				createdAt: Date.now(),
				projectsRoot,
				projectsRootReal,
				sourcePath,
				sourceOwnership,
				sourceIdentity,
				ephemeral,
				stateDir: stateReal,
				authDir,
				gitConfigPath,
				tmpDir,
				worktree: null,
				frozen: null,
				executions: [],
				everSpawned: false,
				uncertain: false,
			};
			await this.#save(sessionId, meta);
			this.#sessions.set(sessionId, { meta, execs: new Set(), writes: 0 });
			return { sessionId, createdAt: meta.createdAt, layoutVersion: 2, sourcePath: meta.sourcePath, sourceOwnership: meta.sourceOwnership };
		});
	}

	async listSessions(): Promise<CodingSessionInfo[]> {
		await fs.mkdir(this.#stateDir, { recursive: true, mode: 0o700 });
		const out: CodingSessionInfo[] = [];
		for (const name of (await fs.readdir(this.#stateDir)).sort()) {
			if (!CODING_SESSION_ID.test(name)) continue;
			if (name === "mirrors") continue;
			try {
				const raw = JSON.parse(await fs.readFile(path.join(this.#stateDir, name, "meta.json"), "utf8")) as Record<string, unknown>;
				if (typeof raw.createdAt === "number") {
					const isV2 = raw.version === 2;
					out.push({
						sessionId: name,
						createdAt: raw.createdAt,
						layoutVersion: isV2 ? 2 : 1,
						...(isV2 && typeof raw.sourcePath === "string" ? { sourcePath: raw.sourcePath } : {}),
						...(isV2 && typeof raw.sourceOwnership === "string" ? { sourceOwnership: raw.sourceOwnership as CodingSourceOwnership } : {}),
					});
				}
			} catch {
				// A half-made or non-session directory is not a session.
			}
		}
		return out;
	}

	async #resolveForSession(sessionId: string, session: CodingSessionState, rel: string, followFinal: boolean): Promise<string> {
		const parts = normalizeCodingRel(rel);
		if (session.meta.version === 1) {
			return resolveWithinRoot(this.#v1Work(sessionId), parts, rel, followFinal);
		}
		const meta = session.meta;
		if (parts.length === 0) return meta.authDir;
		if (parts[0] === "repo") {
			if (!meta.ephemeral && meta.sourceOwnership !== "attached_user_path" && meta.projectsRootReal) {
				await assertNoSymlinkBetween(meta.projectsRootReal, meta.sourcePath, false);
			}
			return resolveWithinRoot(meta.sourcePath, parts.slice(1), rel, followFinal);
		}
		if (parts[0] === ".pim-gitdir") {
			const gitDir = await this.#resolveWorktreeGitDir(session);
			return resolveWithinRoot(gitDir, parts.slice(1), rel, followFinal);
		}
		return resolveWithinRoot(meta.authDir, parts, rel, followFinal);
	}

	async #statOf(file: string, nameOverride?: string): Promise<CodingDeviceStat> {
		const link = await fs.lstat(file);
		return { name: nameOverride ?? path.basename(file), type: link.isSymbolicLink() ? "symlink" : link.isDirectory() ? "dir" : "file", size: link.size, mode: link.mode, mtimeMs: link.mtimeMs };
	}

	stat(sessionId: string, rel: string, token?: string): Promise<CodingDeviceStat> {
		return this.#withSession(sessionId, async () => {
			const session = await this.#load(sessionId);
			this.#checkFrozen(session, token);
			const parts = normalizeCodingRel(rel);
			const target = await this.#resolveForSession(sessionId, session, rel, false);
			return this.#statOf(target, parts.length === 1 && parts[0] === "repo" ? "repo" : undefined);
		});
	}

	list(sessionId: string, rel: string, token?: string): Promise<CodingDeviceStat[]> {
		return this.#withSession(sessionId, async () => {
			const session = await this.#load(sessionId);
			this.#checkFrozen(session, token);
			const parts = normalizeCodingRel(rel);
			const dir = await this.#resolveForSession(sessionId, session, rel, true);
			if (!(await fs.stat(dir)).isDirectory()) codingFail("ENOTDIR", `${rel} is not a directory`);
			const out: CodingDeviceStat[] = [];
			const seen = new Set<string>();
			for (const name of (await fs.readdir(dir)).sort()) {
				seen.add(name);
				out.push(await this.#statOf(path.join(dir, name)));
			}
			if (session.meta.version === 2 && parts.length === 0 && !seen.has("repo") && existsSync(session.meta.sourcePath)) {
				const st = await fs.lstat(session.meta.sourcePath).catch(() => null);
				if (st && !st.isSymbolicLink() && st.isDirectory()) {
					out.push({ name: "repo", type: "dir", size: st.size, mode: st.mode, mtimeMs: st.mtimeMs });
					out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
				}
			}
			return out;
		});
	}

	read(sessionId: string, rel: string, offset: number, length: number, token?: string): Promise<{ data: string }> {
		return this.#withSession(sessionId, async () => {
			const session = await this.#load(sessionId);
			this.#checkFrozen(session, token);
			const file = await this.#resolveForSession(sessionId, session, rel, true);
			const handle = await fs.open(file, "r");
			try {
				if (!(await handle.stat()).isFile()) codingFail("EISDIR", `${rel} is not a file`);
				const at = Math.max(0, Math.floor(offset) || 0);
				const want = Math.max(0, Math.min(Math.floor(length) || 0, 1024 * 1024));
				const buffer = Buffer.alloc(want);
				const { bytesRead } = want === 0 ? { bytesRead: 0 } : await handle.read(buffer, 0, want, at);
				return { data: buffer.subarray(0, bytesRead).toString("base64") };
			} finally {
				await handle.close();
			}
		});
	}

	write(sessionId: string, rel: string, offset: number, dataB64: string, options: { truncate?: boolean; mode?: number; token?: string }): Promise<void> {
		return this.#withSession(sessionId, async () => {
			const session = await this.#load(sessionId);
			this.#checkFrozen(session, options.token, true);
			const parts = normalizeCodingRel(rel);
			if (parts.length === 0) codingFail("EISDIR", `${rel} is the workspace directory`);
			if (session.meta.version === 2 && parts.length === 1 && (parts[0] === "repo" || parts[0] === ".pim-gitdir")) {
				codingFail("EISDIR", `${rel} is a workspace root directory`);
			}
			session.writes += 1;
			try {
				const file = await this.#resolveForSession(sessionId, session, rel, true);
				const data = Buffer.from(dataB64, "base64");
				await fs.mkdir(path.dirname(file), { recursive: true });
				const mode = options.mode === undefined ? undefined : options.mode & 0o777;
				const handle = await fs.open(file, "r+", 0o644).catch(async (error) => {
					if (codingCodeOf(error) !== "ENOENT") throw error;
					return fs.open(file, "w", mode ?? 0o644);
				});
				try {
					if (options.truncate === true) await handle.truncate(0);
					const at = Math.max(0, Math.floor(offset) || 0);
					if (data.length > 0) await handle.write(data, 0, data.length, at);
					if (mode !== undefined) await handle.chmod(mode);
				} finally {
					await handle.close();
				}
			} finally {
				session.writes -= 1;
			}
		});
	}

	remove(sessionId: string, rel: string, token?: string): Promise<void> {
		return this.#withSession(sessionId, async () => {
			const session = await this.#load(sessionId);
			this.#checkFrozen(session, token, true);
			const parts = normalizeCodingRel(rel);
			if (parts.length === 0) codingFail("EPERM", "the workspace root itself cannot be removed");
			if (session.meta.version === 2 && parts.length === 1 && (parts[0] === "repo" || parts[0] === ".pim-gitdir")) {
				codingFail("EPERM", `${rel} cannot be removed directly`);
			}
			session.writes += 1;
			try {
				const file = await this.#resolveForSession(sessionId, session, rel, false);
				await fs.rm(file, { recursive: true });
			} finally {
				session.writes -= 1;
			}
		});
	}

	/** Alive processes the ledger and directory scans can still see; `scanned` false means the platform could not say. */
	async #scanAlive(sessionId: string, meta: CodingMeta): Promise<{ alive: number; scanned: boolean }> {
		let alive = 0;
		for (const entry of meta.executions) {
			if (entry.pgid !== undefined && codingGroupAlive(entry.pgid)) alive += 1;
			else if (entry.pid !== undefined && codingAlive(entry.pid)) alive += 1;
			for (const pid of entry.descendants) if (codingAlive(pid)) alive += 1;
		}
		const dirs = meta.version === 2 ? [meta.sourcePath, meta.authDir] : [this.#v1Work(sessionId)];
		const seenPids = new Set<number>();
		for (const d of dirs) {
			const real = await fs.realpath(d).catch(() => d);
			const inside = await codingProcessesInDir(real);
			if (!inside) return { alive, scanned: false };
			for (const pid of inside) if (pid !== process.pid) seenPids.add(pid);
		}
		alive += seenPids.size;
		return { alive, scanned: true };
	}

	async quiesce(sessionId: string): Promise<{ token: string; instanceId: string }> {
		return this.#withSession(sessionId, async () => {
			const session = await this.#load(sessionId);
			if (session.meta.frozen) {
				if (session.meta.frozen.instanceId === this.instanceId) return { token: session.meta.frozen.token, instanceId: this.instanceId };
				codingFail("session_freeze_mismatch", "the coding session was frozen by another engine instance");
			}
			if (session.execs.size > 0 || session.writes > 0) codingFail("session_busy", "the coding session still has running commands or writes");
			// Process groups going quiet is not proof on a host: a daemonized child keeps neither the group nor, within one poll gap, the process tree. Only a session nothing ever ran in, with clean scans, can be proven still.
			const scan = await this.#scanAlive(sessionId, session.meta);
			if (session.meta.uncertain || session.meta.everSpawned || !scan.scanned || scan.alive > 0) codingFail("quiesce_unverifiable", "this coding session cannot be proven free of running commands, so it is retained instead of being backed up and deleted");
			const frozen: CodingFrozen = { token: randomUUID(), instanceId: this.instanceId, at: Date.now() };
			session.meta = { ...session.meta, frozen };
			await this.#save(sessionId, session.meta);
			return { token: frozen.token, instanceId: frozen.instanceId };
		});
	}

	async unfreeze(sessionId: string, token: string, instanceId?: string): Promise<void> {
		return this.#withSession(sessionId, async () => {
			let session: CodingSessionState;
			try {
				session = await this.#load(sessionId);
			} catch (error) {
				if (error instanceof CodingWorkspaceError && error.code === "session_not_found") return;
				throw error;
			}
			const frozen = session.meta.frozen;
			if (!frozen) codingFail("session_not_frozen", "the coding session is not frozen");
			if (frozen.token !== token) codingFail("session_freeze_mismatch", "the freeze token does not match this coding session");
			if (instanceId !== undefined && instanceId !== frozen.instanceId) codingFail("session_instance_mismatch", "the coding session belongs to another engine instance");
			session.meta = { ...session.meta, frozen: null };
			await this.#save(sessionId, session.meta);
		});
	}

	async destroy(sessionId: string, options: { force?: boolean; safe?: boolean; token?: string; instanceId?: string } = {}): Promise<void> {
		return this.#withSession(sessionId, async () => {
			const dir = this.#dir(sessionId);
			if (!existsSync(dir)) return;
			// Always re-read and revalidate disk metadata before any destructive operation — never rely solely on cached in-memory state.
			const diskMeta = await this.#readMetaFromDisk(sessionId);
			const cached = this.#sessions.get(sessionId);
			if (cached && !metaOwnershipMatches(cached.meta, diskMeta)) {
				codingFail("metadata_invalid", `on-disk metadata for coding session ${sessionId} changed unexpectedly since load; refusing to delete`);
			}
			const session: CodingSessionState = cached ?? { meta: diskMeta, execs: new Set<CodingRunningExec>(), writes: 0 };
			if (options.safe === true) {
				const frozen = session.meta.frozen;
				const diskFrozen = diskMeta.frozen;
				if (!frozen || !diskFrozen || frozen.token !== diskFrozen.token || frozen.instanceId !== diskFrozen.instanceId) {
					codingFail("session_not_frozen", "a safe destroy needs a matching freeze first");
				}
				if (!options.token || options.token !== frozen.token) codingFail("session_freeze_mismatch", "the freeze token does not match this coding session");
				if (options.instanceId !== undefined && options.instanceId !== frozen.instanceId) codingFail("session_instance_mismatch", "the coding session belongs to another engine instance");
				if (frozen.instanceId !== this.instanceId) codingFail("session_instance_mismatch", "the coding session was frozen by another engine instance; refusing to delete it");
				if (session.meta.uncertain || session.meta.everSpawned || diskMeta.uncertain || diskMeta.everSpawned) {
					codingFail("quiesce_unverifiable", "this coding session cannot be proven free of running commands; refusing to delete it");
				}
				if (session.execs.size > 0 || session.writes > 0) codingFail("session_busy", "the coding session still has running commands or writes");
				const scan = await this.#scanAlive(sessionId, diskMeta);
				if (!scan.scanned || scan.alive > 0) codingFail("quiesce_unverifiable", "this coding session cannot be proven free of running commands; refusing to delete it");
			} else {
				if (session.writes > 0) codingFail("session_busy", "the coding session still has active file writes");
				for (const exec of [...session.execs]) this.#kill(exec, "SIGTERM");
				const deadline = Date.now() + 500;
				while (session.execs.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
				for (const exec of [...session.execs]) this.#kill(exec, "SIGKILL");
				const deadline2 = Date.now() + 300;
				while (session.execs.size > 0 && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 20));
				if (session.execs.size > 0) codingFail("session_busy", "the coding session still has running commands that did not exit");
				const scan = await this.#scanAlive(sessionId, diskMeta);
				if (scan.alive > 0) codingFail("session_busy", "the coding session still has active processes; stop them before discarding");
			}

			if (diskMeta.version === 2) {
				const verified = await this.#verifyV2SourceForDestroy(diskMeta);
				if (diskMeta.sourceOwnership !== "attached_user_path" && verified.exists) {
					await fs.rm(diskMeta.sourcePath, { recursive: true, force: false });
					// Remove an empty repo-slug parent inside projectsRoot, never touching non-empty siblings or projectsRoot itself.
					if (!diskMeta.ephemeral && diskMeta.projectsRootReal) {
						const parent = path.dirname(diskMeta.sourcePath);
						if (parent !== diskMeta.projectsRootReal && parent.startsWith(`${diskMeta.projectsRootReal}${path.sep}`)) {
							await fs.rmdir(parent).catch(() => {});
						}
					}
				}
				if (verified.mirrorPath && existsSync(verified.mirrorPath)) {
					await this.#withMirror(verified.mirrorPath, async () => {
						await new Promise<void>((resolve) => {
							execFile("git", ["-C", verified.mirrorPath!, "worktree", "prune"], { timeout: 15_000 }, () => resolve());
						});
					});
				}
			} else {
				const dirStat = await fs.lstat(dir);
				if (dirStat.isSymbolicLink()) codingFail("ownership_mismatch", "legacy session directory is a symlink; refusing to delete");
			}
			await fs.rm(dir, { recursive: true, force: true });
			this.#sessions.delete(sessionId);
		});
	}

	#kill(exec: CodingRunningExec, signal: string): void {
		const pid = exec.child.pid;
		if (pid === undefined) return;
		try {
			process.kill(-pid, signal as NodeJS.Signals);
		} catch {
			try {
				exec.child.kill(signal as NodeJS.Signals);
			} catch {}
		}
	}

	/** Maps a virtual `/workspace` path segment to its host path for `session`. */
	#mapVirtualPath(sessionId: string, session: CodingSessionState, part: string, worktreeGitDir?: string): string {
		if (session.meta.version === 1) {
			const work = this.#v1Work(sessionId);
			return part === WORKSPACE ? work : part.startsWith(`${WORKSPACE}/`) ? work + part.slice(WORKSPACE.length) : part;
		}
		const meta = session.meta;
		if (part === `${WORKSPACE}/repo`) return meta.sourcePath;
		if (part.startsWith(`${WORKSPACE}/repo/`)) return path.join(meta.sourcePath, part.slice(`${WORKSPACE}/repo/`.length));
		if (part === `${WORKSPACE}/.pim-gitdir` || part.startsWith(`${WORKSPACE}/.pim-gitdir/`)) {
			if (!worktreeGitDir) codingFail("EACCES", `${part} requires a verified Pim-owned worktree`);
			return part === `${WORKSPACE}/.pim-gitdir` ? worktreeGitDir : path.join(worktreeGitDir, part.slice(`${WORKSPACE}/.pim-gitdir/`.length));
		}
		if (part === WORKSPACE) return meta.authDir;
		if (part.startsWith(`${WORKSPACE}/`)) return path.join(meta.authDir, part.slice(`${WORKSPACE}/`.length));
		return part;
	}

	#childEnv(sessionId: string, session: CodingSessionState, extra?: Record<string, string>, worktreeGitDir?: string): Record<string, string> {
		const base = process.platform === "darwin" && this.#darwinChildEnv ? this.#darwinChildEnv(process.env) : buildLinuxCodingChildEnv(process.env);
		const clean: Record<string, string> = {};
		const hostValue = (value: string) =>
			value
				.split(":")
				.map((part) => this.#mapVirtualPath(sessionId, session, part, worktreeGitDir))
				.join(":");

		if (session.meta.version === 1) {
			const dir = this.#dir(sessionId);
			const work = this.#v1Work(sessionId);
			for (const [key, value] of Object.entries(extra ?? {})) {
				if (typeof value === "string" && !CODING_INTERNAL_ENV.has(key)) clean[key] = hostValue(value);
			}
			return {
				...base,
				...clean,
				HOME: path.join(dir, "home"),
				TMPDIR: path.join(dir, "tmp"),
				PIM_GIT_HELPER: path.join(work, ".config", "pim", "git", "helper.mjs"),
			};
		}

		const meta = session.meta;
		// Explicit narrow isolated-HOME exception (only for harnesses like Antigravity that hardcode `$HOME/.gemini/antigravity-cli` with no vendor config-dir override).
		const isolatedHome = extra?.PIM_HARNESS_ISOLATED_HOME === "1" || extra?.HOME === WORKSPACE;
		for (const [key, value] of Object.entries(extra ?? {})) {
			if (typeof value !== "string" || CODING_INTERNAL_ENV.has(key)) continue;
			if (key === "HOME" || key === "PIM_HARNESS_ISOLATED_HOME") continue;
			clean[key] = hostValue(value);
		}
		const env: Record<string, string> = {
			...base,
			...clean,
			HOME: isolatedHome ? meta.authDir : this.#homeDir,
			PIM_GIT_HELPER: path.join(meta.authDir, ".config", "pim", "git", "helper.mjs"),
		};
		// Even under the narrow isolated-HOME exception, let Git keep reading the user's real `~/.gitconfig` without ever mutating it.
		if (isolatedHome && env.GIT_CONFIG_GLOBAL === undefined) {
			const userGitConfig = path.join(this.#homeDir, ".gitconfig");
			if (existsSync(userGitConfig)) env.GIT_CONFIG_GLOBAL = userGitConfig;
		}
		// Layer Pim's per-session broker credential config via GIT_CONFIG_COUNT so user ~/.gitconfig is preserved and never mutated.
		if (existsSync(meta.gitConfigPath)) {
			const existingCount = Number(env.GIT_CONFIG_COUNT);
			const idx = Number.isInteger(existingCount) && existingCount > 0 ? existingCount : 0;
			env.GIT_CONFIG_COUNT = String(idx + 1);
			env[`GIT_CONFIG_KEY_${idx}`] = "include.path";
			env[`GIT_CONFIG_VALUE_${idx}`] = meta.gitConfigPath;
		}
		if (!meta.ephemeral && meta.sourceOwnership !== "attached_user_path") {
			env.PIM_OUTPOST_MIRRORS_DIR = this.#mirrorsDir();
		}
		return env;
	}

	#finish(sessionId: string, exec: CodingRunningExec, code: number | null, signal?: string): void {
		if (exec.finished) return;
		exec.finished = true;
		if (exec.timer) clearTimeout(exec.timer);
		if (exec.killTimer) clearTimeout(exec.killTimer);
		if (exec.pollTimer) clearInterval(exec.pollTimer);
		const session = this.#sessions.get(sessionId);
		if (session) {
			session.execs.delete(exec);
			exec.entry.endedAt = Date.now();
			// A command that ran under a freeze spends it: whatever it spawned cannot be proven gone, so the freeze no longer proves anything.
			if (exec.frozenToken && session.meta.frozen?.token === exec.frozenToken) {
				session.meta = { ...session.meta, frozen: null, uncertain: true };
			}
		}
		for (const pending of exec.pending.splice(0)) exec.onEvent(pending);
		const flush = (type: "stdout" | "stderr", text: string) => {
			if (text) exec.onEvent({ type, data: text });
		};
		flush("stdout", exec.decOut.end());
		flush("stderr", exec.decErr.end());
		exec.onEvent({ type: "exit", code, ...(signal ? { signal } : {}), ...(exec.timedOut ? { timedOut: true } : {}) });
		if (session) {
			void this.#withSession(sessionId, async () => {
				if (!existsSync(path.join(this.#dir(sessionId), "meta.json"))) return;
				await this.#save(sessionId, session.meta);
			}).catch(() => {});
		}
	}

	/** Admits and spawns one command under the session lock, then streams it outside the lock until its one exit. */
	async openExec(input: CodingExecInput, onEvent: (event: CodingExecEvent) => void): Promise<CodingExecHandle> {
		if (!CODING_SESSION_ID.test(input.sessionId)) codingFail("EINVAL", `session id ${input.sessionId} is not a name a coding session may have`);
		// An empty argument is a real POSIX argv element (git config's empty-value helper reset is the standing example); only an empty argv0 is nonsense. The other exec backends admit empty elements, so this one does too.
		if (!Array.isArray(input.cmd) || input.cmd.length === 0 || input.cmd[0] === "" || input.cmd.some((c) => typeof c !== "string" || c.includes("\0"))) codingFail("EINVAL", "cmd must be a non-empty argv");
		if (input.stdin !== undefined && Buffer.byteLength(input.stdin) > CODING_MAX_STDIN_FRAME) codingFail("EINVAL", "stdin must arrive in frames, not in the exec request");
		if (process.platform === "win32") codingFail("ENOSYS", "coding exec needs a POSIX host");
		const sessionId = input.sessionId;
		const exec = await this.#withSession(sessionId, async (): Promise<CodingRunningExec> => {
			const session = await this.#load(sessionId);
			this.#checkFrozen(session, input.quiesceToken);
			const cwd = await this.#resolveForSession(sessionId, session, input.cwd ?? "", true);
			if (!(await fs.stat(cwd)).isDirectory()) codingFail("ENOTDIR", "cwd is not a directory");

			// Resolve worktree gitdir eagerly when argv or env references `/workspace/.pim-gitdir`.
			const needsGitDir =
				input.cmd.some((a) => a === `${WORKSPACE}/.pim-gitdir` || a.startsWith(`${WORKSPACE}/.pim-gitdir/`)) ||
				Object.values(input.env ?? {}).some((v) => typeof v === "string" && v.includes(`${WORKSPACE}/.pim-gitdir`));
			const worktreeGitDir = needsGitDir ? await this.#resolveWorktreeGitDir(session) : undefined;

			const helperHostPath =
				session.meta.version === 2
					? path.join(session.meta.authDir, ".config/pim/git/helper.mjs")
					: path.join(this.#v1Work(sessionId), ".config/pim/git/helper.mjs");
			const mappedCmd = input.cmd.map((a) => {
				if (a === CREDENTIAL_HELPER_COMMAND) return `!node ${shellQuote(helperHostPath)}`;
				if (session.meta.version === 2 && a === CODEX_UNTRUSTED_PROJECT_ARG) {
					return `projects={${JSON.stringify(session.meta.sourcePath)}={trust_level="untrusted"}}`;
				}
				return this.#mapVirtualPath(sessionId, session, a, worktreeGitDir);
			});

			// On v2 sessions, redirect Forge's `git config --global ... credential.<url>.(helper|useHttpPath)` writes into Pim's per-session overlay file so user `~/.gitconfig` is never mutated.
			let hostArgv = mappedCmd;
			if (
				session.meta.version === 2 &&
				mappedCmd[0] === "git" &&
				mappedCmd[1] === "config" &&
				mappedCmd[2] === "--global" &&
				mappedCmd.some((a) => /^credential\..+\.(?:helper|useHttpPath)$/.test(a)) &&
				!mappedCmd.some((a) => a === "--get" || a === "--get-all" || a === "--list" || a === "-l")
			) {
				if (!existsSync(session.meta.gitConfigPath)) await fs.writeFile(session.meta.gitConfigPath, "", { mode: 0o600 });
				hostArgv = ["git", "config", "--file", session.meta.gitConfigPath, ...mappedCmd.slice(3)];
			}

			const child = spawn(hostArgv[0]!, hostArgv.slice(1), { cwd, env: this.#childEnv(sessionId, session, input.env, worktreeGitDir), detached: true, stdio: ["pipe", "pipe", "pipe"] });
			const entry: CodingLedgerEntry = { pid: child.pid, pgid: child.pid, startedAt: Date.now(), endedAt: null, descendants: [] };
			const running: CodingRunningExec = {
				child,
				entry,
				...(session.meta.frozen && input.quiesceToken ? { frozenToken: input.quiesceToken } : {}),
				paused: false,
				pending: [],
				pendingBytes: 0,
				finished: false,
				timedOut: false,
				decOut: new StringDecoder("utf8"),
				decErr: new StringDecoder("utf8"),
				timer: undefined,
				killTimer: undefined,
				pollTimer: undefined,
				onEvent,
			};
			session.execs.add(running);
			const emit = (type: "stdout" | "stderr", text: string) => {
				let rest = text;
				while (rest.length > 0) {
					let cut = Math.min(CODING_FRAME_CHARS, rest.length);
					if (cut < rest.length) {
						const code = rest.charCodeAt(cut - 1);
						if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
					}
					const piece = rest.slice(0, cut);
					rest = rest.slice(cut);
					if (running.paused || running.pending.length > 0) {
						running.pending.push({ type, data: piece });
						running.pendingBytes += Buffer.byteLength(piece);
						if (running.pendingBytes > CODING_MAX_PENDING_BYTES) this.#kill(running, "SIGTERM");
					} else onEvent({ type, data: piece });
				}
			};
			const offer = (type: "stdout" | "stderr", chunk: Buffer) => emit(type, (type === "stdout" ? running.decOut : running.decErr).write(chunk));
			child.stdout?.on("data", (chunk: Buffer) => offer("stdout", chunk));
			child.stderr?.on("data", (chunk: Buffer) => offer("stderr", chunk));
			child.on("error", (error) => {
				onEvent({ type: "stderr", data: `failed to start ${input.cmd[0]}: ${error.message}\n` });
				this.#finish(sessionId, running, null, codingCodeOf(error) === "ENOENT" ? "ENOENT" : "SIGKILL");
			});
			child.on("close", (code, signal) => this.#finish(sessionId, running, code, signal ?? undefined));
			child.stdin?.on("error", () => {});
			if (input.stdin !== undefined) child.stdin?.end(input.stdin);
			const timeoutMs = Math.max(1, Math.floor(input.timeoutMs) || 120_000);
			running.timer = setTimeout(() => {
				running.timedOut = true;
				this.#kill(running, "SIGTERM");
				running.killTimer = setTimeout(() => this.#kill(running, "SIGKILL"), CODING_KILL_GRACE_MS);
			}, timeoutMs);
			running.timer.unref?.();
			// Remember every descendant seen while the command runs, so a later scan can ask after each of them by pid.
			running.pollTimer = setInterval(() => {
				void (async () => {
					if (running.finished || child.pid === undefined) return;
					const table = await codingProcessTable();
					if (!table) {
						session.meta = { ...session.meta, uncertain: true };
						return;
					}
					const children = new Map<number, number[]>();
					for (const [pid, info] of table) {
						const list = children.get(info.ppid) ?? [];
						list.push(pid);
						children.set(info.ppid, list);
					}
					const seen = new Set<number>([child.pid, ...entry.descendants]);
					const stack = [child.pid, ...entry.descendants];
					while (stack.length > 0) {
						for (const kid of children.get(stack.pop()!) ?? []) {
							if (!seen.has(kid)) {
								seen.add(kid);
								entry.descendants.push(kid);
								stack.push(kid);
							}
						}
					}
				})().catch(() => {});
			}, 25);
			running.pollTimer.unref?.();
			// Handlers are wired before this save: a command that exits at once must not lose its exit to the await.
			session.meta = { ...session.meta, everSpawned: true, executions: [...session.meta.executions.slice(-64), entry] };
			await this.#save(sessionId, session.meta);
			return running;
		});
		return {
			write: (data) => {
				try {
					exec.child.stdin?.write(data);
				} catch {}
			},
			endStdin: () => {
				try {
					exec.child.stdin?.end();
				} catch {}
			},
			setPaused: (paused) => {
				if (exec.finished) return;
				exec.paused = paused;
				if (paused) {
					exec.child.stdout?.pause();
					exec.child.stderr?.pause();
				} else {
					for (const pending of exec.pending.splice(0)) exec.onEvent(pending);
					exec.pendingBytes = 0;
					exec.child.stdout?.resume();
					exec.child.stderr?.resume();
				}
			},
			abort: () => {
				if (exec.finished) return;
				this.#kill(exec, "SIGTERM");
				if (!exec.killTimer) exec.killTimer = setTimeout(() => this.#kill(exec, "SIGKILL"), CODING_KILL_GRACE_MS);
				try {
					exec.child.stdin?.end();
				} catch {}
			},
		};
	}

	/** Kills every running coding exec with escalation (the connection or the engine is going away); sessions and their files stay. */
	close(): void {
		for (const session of this.#sessions.values()) {
			for (const exec of [...session.execs]) {
				this.#kill(exec, "SIGTERM");
				if (!exec.killTimer) exec.killTimer = setTimeout(() => this.#kill(exec, "SIGKILL"), CODING_KILL_GRACE_MS);
			}
		}
	}
}

/**
 * One connection to the space: answers its calls, and carries DevTools
 * messages between it and the browsers, and the desktop's stream between it
 * and the person's app. The space has one DevTools connection for each
 * thread (and one for calls that name none); opening another for the same
 * one closes the one before, which may have been left by a space that went
 * to sleep. It may have several streams of the desktop,
 * one for each app showing it.
 */
export class Link {
	readonly #machine: Machine;
	readonly #send: (message: string | Uint8Array) => void;
	/** The viewer channel holding each window, or the shared browser, while the person uses it. */
	readonly #browserOwners = new Map<string, number>();
	/** The DevTools connections, by the thread they're for ("" for the primary browser). */
	readonly #channels = new Map<string, { id: number; browser: BrowserChannel; scope?: string; viewer?: boolean }>();
	#next = 1;
	readonly #screens = new Map<number, ScreenChannel>();
	/** Open streamed coding execs by their channel, until each sends its one exit. */
	readonly #codingExecs = new Map<number, CodingExecHandle>();
	/** Active in-flight calls on this connection, keyed by call id, so cancel/abort/close can stop them immediately. */
	readonly #inFlight = new Map<string, { readonly controller: AbortController; readonly op: string }>();
	/** The files the space watches, whose changes go to it as `event` messages. */
	readonly #watches: Watches;

	constructor(machine: Machine, send: (message: string | Uint8Array) => void) {
		this.#machine = machine;
		this.#send = send;
		this.#watches = new Watches(machine, (event) => this.#send(JSON.stringify(event)));
	}

	/** A message from the space: a call, which gets a reply, a DevTools message for the browser, or the person's input to the desktop. */
	receive(raw: string): void {
		let message: { type?: unknown; id?: unknown; op?: unknown; args?: unknown; channel?: unknown; data?: unknown; end?: unknown; paused?: unknown };
		try {
			message = JSON.parse(raw);
		} catch {
			return;
		}
		if (message.type === "cancel" || message.type === "abort") {
			if (typeof message.id === "string") {
				this.cancelCall(message.id, "The call was cancelled.");
			} else {
				this.cancelActiveCalls("The call was cancelled.");
			}
			return;
		}
		if (message.type === "cdp") {
			this.#machine.workspaceChanged?.();
			const channel = [...this.#channels.values()].find((one) => one.id === message.channel);
			if (channel && typeof message.data === "string") {
				let command: { id?: number; sessionId?: string; method?: string };
				try { command = JSON.parse(message.data); } catch { return; }
				if (!command || typeof command !== "object") return;
				if (!channel.viewer && this.#browserOwners.has(channel.scope ?? "") && /^(Input\.|DOM.setFileInputFiles|Page.navigate|Page.reload|Page.handleJavaScriptDialog|Target.createTarget|Target.closeTarget|Browser.close)/.test(command.method ?? "")) {
					this.#send(JSON.stringify({ type: "cdp", channel: channel.id, data: JSON.stringify({ id: command.id, sessionId: command.sessionId, error: { code: -32000, message: "browser_user_controlled The person is using this browser. Wait until they hand back control." } }) }));
				} else channel.browser.send(message.data);
			}
			return;
		}
		if (message.type === "screen") {
			if (typeof message.data === "string") this.#screens.get(Number(message.channel))?.send(message.data);
			return;
		}
		if (message.type === "ws_exec_in" || message.type === "ws_exec_pause" || message.type === "ws_exec_close") {
			const handle = this.#codingExecs.get(Number(message.channel));
			if (handle) {
				if (message.type === "ws_exec_in") {
					// Stdin arrives in bounded frames; an oversize frame is a protocol violation and is dropped, never written whole.
					if (typeof message.data === "string" && Buffer.byteLength(message.data) <= 256 * 1024) handle.write(message.data);
					if (message.end === true) handle.endStdin();
				} else if (message.type === "ws_exec_pause") handle.setPaused(message.paused === true);
				else {
					this.#codingExecs.delete(Number(message.channel));
					handle.abort();
				}
			}
			return;
		}
		if (message.type !== "call" || typeof message.id !== "string" || typeof message.op !== "string") return;
		const { id } = message;
		this.#call(id, message.op, (message.args ?? {}) as Args).then(
			(result) => this.#send(JSON.stringify({ type: "reply", id, result })),
			(error: CallError) => this.#send(JSON.stringify({ type: "reply", id, error: { message: error.message, code: error.code, ...(error.conflict ? { conflict: error.conflict } : {}) } })),
		);
	}

	/** Cancels a single in-flight call by id, aborting its signal and killing its process group if any. */
	cancelCall(id: string, reason = "Task was cancelled"): boolean {
		const active = this.#inFlight.get(id);
		if (!active) return false;
		active.controller.abort(new CallError(reason, "ECANCELED"));
		return true;
	}

	/** Cancels all in-flight calls and closes active agent browser channels on this connection. */
	cancelActiveCalls(reason = "Stopped by user"): number {
		for (const handle of this.#codingExecs.values()) handle.abort();
		this.#codingExecs.clear();
		let count = 0;
		for (const active of [...this.#inFlight.values()]) {
			active.controller.abort(new CallError(reason, "ECANCELED"));
			count += 1;
		}
		for (const [key, channel] of [...this.#channels.entries()]) {
			if (!channel.viewer) this.#closeChannel(key);
		}
		return count;
	}

	/** The space went away: DevTools and desktop streams close, supervised apps keep running, and on macOS Outposts in-flight calls are also aborted so shell process groups are cleaned up. */
	close(): void {
		for (const handle of this.#codingExecs.values()) handle.abort();
		this.#codingExecs.clear();
		if (this.#machine.cancelOnDisconnect) this.cancelActiveCalls("Connection closed");
		for (const key of [...this.#channels.keys()]) this.#closeChannel(key);
		for (const screen of this.#screens.values()) screen.close();
		this.#screens.clear();
		this.#watches.closeAll();
	}

	#closeChannel(key: string): void {
		const channel = this.#channels.get(key);
		this.#channels.delete(key);
		for (const [scope, owner] of this.#browserOwners) if (owner === channel?.id) this.#browserOwners.delete(scope);
		channel?.browser.close();
	}

	/**
	 * Opens a stream of the desktop on the channel the space numbered, so it
	 * knows the stream's first messages. Its text messages go to the space
	 * as `screen` messages; its binary ones as binary, after the channel's
	 * number in four bytes.
	 */
	async #openScreen(channel: unknown, display?: string): Promise<null> {
		const screen = display ? await this.#displayScreen(display) : this.#machine.screen;
		if (!screen) throw new CallError("This computer doesn't stream its desktop: it needs Cua's cua-spacesd.", "ENOSYS");
		if (typeof channel !== "number" || !Number.isInteger(channel) || channel < 1 || channel > 0xffffffff || this.#screens.has(channel)) {
			throw new CallError(`${String(channel)} isn't a channel for a new stream`, "EINVAL");
		}
		let closed = false;
		let timer: ReturnType<typeof setInterval> | undefined;
		const opened = await screen.open(
			(data) => {
				if (closed) return;
				if (typeof data === "string") {
					this.#send(JSON.stringify({ type: "screen", channel, data }));
					return;
				}
				const framed = new Uint8Array(data.byteLength + 4);
				new DataView(framed.buffer).setUint32(0, channel);
				framed.set(data, 4);
				this.#send(framed);
			},
			() => {
				if (closed) return;
				closed = true;
				clearInterval(timer);
				this.#screens.delete(channel);
				this.#send(JSON.stringify({ type: "screen_closed", channel }));
			},
		);
		let watched: ScreenChannel = opened;
		if (!closed && display) {
			// A watched display must not idle out: the person's viewing is a touch, every 30 seconds while the stream is open.
			const touch = () => void this.#machine.displays?.touchViewer?.(display).catch(() => undefined);
			touch();
			timer = setInterval(touch, VIEWER_TOUCH_MS);
			watched = {
				send: (data) => opened.send(data),
				close: () => {
					clearInterval(timer);
					opened.close();
				},
			};
		}
		if (!closed) this.#screens.set(channel, watched);
		return null;
	}

	/** The stream source of the display a thread holds now, never leasing one. */
	async #displayScreen(display: string): Promise<ScreenHost> {
		const displays = this.#machine.displays;
		if (!displays?.screenOf) throw new CallError(NO_DISPLAY, "ENOSYS");
		return displays.screenOf(display);
	}

	/** One `coding_ws_*` file or lifecycle call on the coding engine; a computer without one refuses it as an older one would. */
	async #codingCall(op: string, args: Args): Promise<unknown> {
		const engine = this.#machine.codingWorkspaces;
		if (!engine) throw new CallError(`This computer doesn't offer coding workspaces (${op}). Update pim-computer.`, "ENOSYS");
		const sessionId = typeof args.sessionId === "string" ? args.sessionId : "";
		const rel = typeof args.path === "string" ? args.path : "";
		const token = typeof args.quiesceToken === "string" ? args.quiesceToken : undefined;
		const instanceId = typeof args.instanceId === "string" ? args.instanceId : undefined;
		try {
			switch (op) {
				case "coding_ws_create": {
					const repo = args.repo && typeof args.repo === "object" && !Array.isArray(args.repo)
						? {
								...(typeof (args.repo as Record<string, unknown>).url === "string" ? { url: (args.repo as Record<string, unknown>).url as string } : {}),
								...(typeof (args.repo as Record<string, unknown>).ref === "string" ? { ref: (args.repo as Record<string, unknown>).ref as string } : {}),
								...(typeof (args.repo as Record<string, unknown>).branch === "string" ? { branch: (args.repo as Record<string, unknown>).branch as string } : {}),
							}
						: undefined;
					return await engine.create(sessionId, {
						...(repo ? { repo } : {}),
						...(args.ephemeral === true ? { ephemeral: true } : {}),
						...(typeof args.attachedPath === "string" && args.attachedPath.trim() ? { attachedPath: args.attachedPath } : {}),
					});
				}
				case "coding_ws_config_get":
					return engine.getConfig();
				case "coding_ws_config_set": {
					const nextRoot = typeof args.projectsRoot === "string" ? args.projectsRoot : "";
					return await engine.setProjectsRoot(nextRoot);
				}
				case "coding_ws_list_sessions":
					return await engine.listSessions();
				case "coding_ws_verified_siblings":
					return await engine.verifiedSiblingWorktrees(sessionId, token);
				case "coding_ws_stat":
					return await engine.stat(sessionId, rel, token);
				case "coding_ws_list":
					return await engine.list(sessionId, rel, token);
				case "coding_ws_read":
					return await engine.read(sessionId, rel, Number(args.offset ?? 0), Number(args.length ?? 0), token);
				case "coding_ws_write":
					await engine.write(sessionId, rel, Number(args.offset ?? 0), typeof args.data === "string" ? args.data : "", { truncate: args.truncate === true, ...(typeof args.mode === "number" ? { mode: args.mode } : {}), token });
					return null;
				case "coding_ws_remove":
					await engine.remove(sessionId, rel, token);
					return null;
				case "coding_ws_quiesce":
					return await engine.quiesce(sessionId);
				case "coding_ws_unfreeze":
					if (!token) throw new CallError("quiesceToken must name the freeze to release", "EINVAL");
					await engine.unfreeze(sessionId, token, instanceId);
					return null;
				case "coding_ws_destroy":
					await engine.destroy(sessionId, { force: args.force === true, safe: args.safe === true, token, instanceId });
					return null;
				default:
					throw new CallError(`This computer doesn't know the call ${op}. Update pim-computer.`, "ENOSYS");
			}
		} catch (error) {
			if (error instanceof CodingWorkspaceError) throw new CallError(error.message, error.code);
			// A raw filesystem failure already carries its code; say it as a CallError so the reply's code is structured on every path, not only when the recipient happens to read `.code` off a raw error.
			const code = (error as { code?: unknown })?.code;
			if (typeof code === "string" && code !== "") throw new CallError(error instanceof Error ? error.message : String(error), code);
			throw error;
		}
	}

	/**
	 * Opens one streamed coding exec on the channel the space numbered and answers at once; output then
	 * arrives as `ws_exec` frames until its one exit. The exec is registered with the local control plane
	 * for as long as it runs, so the person's Stop kills its process group and nothing else.
	 */
	async #openCodingExec(args: Args): Promise<null> {
		const engine = this.#machine.codingWorkspaces;
		if (!engine) throw new CallError("This computer doesn't offer coding exec streams. Update pim-computer.", "ENOSYS");
		const channel = Number(args.channel);
		if (!Number.isInteger(channel) || channel < 1 || channel > 0xffffffff || this.#codingExecs.has(channel)) throw new CallError(`${String(args.channel)} isn't a channel for a new coding exec`, "EINVAL");
		const cmd = Array.isArray(args.cmd) ? args.cmd.filter((c): c is string => typeof c === "string") : [];
		if (cmd.length === 0) throw new CallError("cmd must be a non-empty argv", "EINVAL");
		const input: CodingExecInput = {
			sessionId: typeof args.sessionId === "string" ? args.sessionId : "",
			cmd,
			timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : 120_000,
			...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
			...(args.env && typeof args.env === "object" && !Array.isArray(args.env) ? { env: args.env as Record<string, string> } : {}),
			...(typeof args.stdin === "string" ? { stdin: args.stdin } : {}),
			...(typeof args.quiesceToken === "string" ? { quiesceToken: args.quiesceToken } : {}),
		};
		const controller = new AbortController();
		const taskId = `coding-exec-${channel}-${randomUUID().slice(0, 8)}`;
		this.#machine.control?.registerTask({ taskId, capability: "exec", description: formatSummaryLine(`coding: ${cmd.join(" ")}`, 88), abort: controller, startedAt: Date.now() });
		let handle: CodingExecHandle | undefined;
		const onAbort = () => handle?.abort();
		try {
			handle = await engine.openExec(input, (event) => {
				this.#send(JSON.stringify({ type: "ws_exec", channel, event }));
				if (event.type === "exit") {
					this.#codingExecs.delete(channel);
					controller.signal.removeEventListener("abort", onAbort);
					this.#machine.control?.clearTask(taskId);
				}
			});
		} catch (error) {
			this.#machine.control?.clearTask(taskId);
			if (error instanceof CodingWorkspaceError) throw new CallError(error.message, error.code);
			const code = (error as { code?: unknown })?.code;
			if (typeof code === "string" && code !== "") throw new CallError(error instanceof Error ? error.message : String(error), code);
			throw error;
		}
		controller.signal.addEventListener("abort", onAbort, { once: true });
		if (controller.signal.aborted) handle.abort();
		this.#codingExecs.set(channel, handle);
		return null;
	}

	async #call(callId: string, op: string, args: Args): Promise<unknown> {
		const denial = this.#machine.control?.checkCall(op, args);
		if (denial) throw new CallError(denial.message, denial.code);

		const taskInfo = describeAgentTask(op, args);
		const controller = new AbortController();
		const taskId = taskInfo ? `task-${callId}-${randomUUID().slice(0, 8)}` : undefined;
		this.#inFlight.set(callId, { controller, op });

		let beginPromise: Promise<boolean> | undefined;
		if (taskInfo && taskId) {
			this.#machine.control?.registerTask({
				taskId,
				capability: taskInfo.capability,
				description: taskInfo.summary,
				...(taskInfo.agent ? { agent: taskInfo.agent } : {}),
				abort: controller,
				startedAt: Date.now(),
			});
			if (this.#machine.taskObserver) {
				beginPromise = this.#machine.taskObserver
					.begin({
						id: taskId,
						capability: taskInfo.capability,
						summary: taskInfo.summary,
						...(taskInfo.agent ? { agent: taskInfo.agent } : {}),
					})
					.catch(() => false);
			}
		}

		let finalState: "completed" | "failed" = "completed";
		let finalOutcome = "Completed";
		try {
			const result = await raceWithAbort(
				this.#executeCall(op, args, controller.signal, taskId),
				controller.signal,
			);
			if (controller.signal.aborted) {
				const reason = controller.signal.reason;
				throw reason instanceof CallError
					? reason
					: new CallError(reason instanceof Error ? reason.message : "Task was cancelled", "ECANCELED");
			}
			const summary = summarizeTaskOutcome(op, result);
			finalState = summary.state;
			finalOutcome = summary.outcome;
			return result;
		} catch (error) {
			finalState = "failed";
			if (controller.signal.aborted) {
				const reason = controller.signal.reason;
				const err = reason instanceof CallError
					? reason
					: new CallError(reason instanceof Error ? reason.message : "Task was cancelled", "ECANCELED");
				finalOutcome = redactSummarySecrets(err.message);
				throw err;
			}
			finalOutcome = redactSummarySecrets(error instanceof Error ? error.message : String(error)).slice(0, 120);
			throw error;
		} finally {
			this.#inFlight.delete(callId);
			if (taskId) this.#machine.control?.clearTask(taskId);
			if (taskInfo && taskId && this.#machine.taskObserver) {
				// Wait for task_begin to complete before sending task_end so the native app never sees out-of-order events.
				await beginPromise;
				await this.#machine.taskObserver
					.end({
						id: taskId,
						capability: taskInfo.capability,
						summary: taskInfo.summary,
						state: finalState,
						outcome: finalOutcome,
					})
					.catch(() => false);
			}
		}
	}

	async #executeCall(op: string, args: Args, signal: AbortSignal, taskId?: string): Promise<unknown> {
		if (this.#machine.backend === "unkernel" && (op === "driver" || op.startsWith("desktop_") || op.startsWith("screen_") || op.startsWith("displays_") || ["display_control", "clipboard"].includes(op))) throw new CallError("Desktop tools are unsupported by the managed unkernel computer: this runtime has no desktop. Use shell, file, or browser tools.", "ENOSYS");
		if (op === "driver" && typeof args.thread === "string" && args.thread !== "") {
			if (!this.#machine.displays) throw new CallError(NO_DISPLAY, "ENOSYS");
			if (typeof args.tool !== "string") throw new CallError("tool must name one of Cua Driver's tools", "EINVAL");
			return this.#machine.displays.call(args.thread, args.tool, (args.arguments ?? {}) as Args);
		}
		if (op === "driver") {
			const driver = this.#machine.driver;
			if (!driver) throw new CallError("This computer has no desktop tools: they need Cua's cua-spacesd.", "ENOSYS");
			if (typeof args.tool !== "string") throw new CallError("tool must name one of Cua Driver's tools", "EINVAL");
			return driver.call(args.tool, (args.arguments ?? {}) as Args, signal);
		}
		if (this.#machine.backend === "unkernel" && op.startsWith("app_")) throw new CallError("App backends are unsupported by the managed unkernel computer; use shell tools inside the guest.", "ENOSYS");
		if (op === "coding_ws_exec_open") return this.#openCodingExec(args);
		if (op.startsWith("coding_ws_")) return this.#codingCall(op, args);
		if (op.startsWith("app_")) return appCall(this.#machine, op, args);
		// The space times its round trip to here, for the Computer dialog.
		if (op === "ping") return null;
		if (op === "watch") return this.#watches.watch(args.path);
		if (op === "unwatch") return this.#watches.unwatch(args.path);
		if (op === "unwatch_all") return this.#watches.reset();
		if (op === "write") {
			const written = await handle(this.#machine, op, args, signal, taskId);
			if (written) await this.#watches.noteWrite((written as WriteResult).path, written as WriteResult);
			return written;
		}
		const display = typeof args.display === "string" && args.display !== "" ? args.display : undefined;
		if (op === "screen_open") return this.#openScreen(args.channel, display);
		if (op === "displays_list") {
			if (!this.#machine.displays?.list) throw new CallError(NO_DISPLAY, "ENOSYS");
			return this.#machine.displays.list();
		}
		if (op === "display_control") {
			if (!this.#machine.displays?.control) throw new CallError(NO_DISPLAY, "ENOSYS");
			if (typeof args.thread !== "string" || args.thread === "") throw new CallError("thread must name the thread whose display it is", "EINVAL");
			if (args.mode !== "user" && args.mode !== "agent") throw new CallError("mode must be 'user' or 'agent'", "EINVAL");
			return this.#machine.displays.control(args.thread, args.mode);
		}
		if (op === "screen_clipboard") {
			const screen = display ? await this.#displayScreen(display) : this.#machine.screen;
			if (!screen) throw new CallError("This computer doesn't stream its desktop: it needs Cua's cua-spacesd.", "ENOSYS");
			return screen.clipboard();
		}
		if (op === "screen_close") {
			const screen = this.#screens.get(Number(args.channel));
			this.#screens.delete(Number(args.channel));
			screen?.close();
			return null;
		}
		if (op === "browser_path" || !op.startsWith("browser_")) return handle(this.#machine, op, args, signal, taskId);
		const browser = this.#machine.browser;
		// A call that names a thread is for the browser of the agent it names (or, from a viewer, of the agent the thread browses as); never the primary one.
		const thread = typeof args.thread === "string" && args.thread !== "" ? args.thread : undefined;
		const agent = typeof args.agent === "string" && args.agent !== "" ? args.agent : undefined;
		const agentBrowsers = thread === undefined ? undefined : this.#machine.agentBrowsers;
		// A viewer of a thread's window (which names no agent) has a channel beside the agent's own, so watching doesn't cut the agent off.
		const key = thread === undefined ? "" : agentBrowsers && !agent ? `view ${thread}` : thread;
		if (op === "browser_control") {
			const scope = agentBrowsers ? thread! : "";
			const channel = Number(args.channel);
			if (![...this.#channels.values()].some((one) => one.id === channel && one.viewer && one.scope === scope)) throw new CallError("Browser viewer disconnected", "EBROWSER");
			const owner = this.#browserOwners.get(scope);
			if (args.mode !== "user" && args.mode !== "agent") throw new CallError("Browser control mode must be user or agent", "EINVAL");
			if (args.mode === "user") {
				if (owner !== undefined && owner !== channel) throw new CallError("browser_user_controlled Another viewer has control", "EBUSY");
				this.#browserOwners.set(scope, channel);
			} else if (owner === channel) this.#browserOwners.delete(scope);
			return { userControlled: this.#browserOwners.get(scope) === channel };
		}
		if (op === "browser_assert_control" || (op === "browser_stop" && args.user !== true)) {
			if (this.#browserOwners.has(agentBrowsers ? thread! : "")) throw new CallError("browser_user_controlled The person is using this browser. Wait until they hand back control.", "EBUSY");
			if (op === "browser_assert_control") return null;
		}
		if (op === "browser_status") {
			const running = agentBrowsers ? await agentBrowsers.running(thread!, agent) : browser ? await browser.running() : false;
			// `agents` says the agents browse in a browser of their own here, never in the primary one.
			return { available: browser !== undefined, running, ...(this.#machine.agentBrowsers ? { agents: true } : {}) };
		}
		if (!browser) throw new CallError("This computer has no browser: install Google Chrome or Chromium there, or name one with PIM_CHROME, and restart pim-computer.", "ENOSYS");
		switch (op) {
			case "browser_connect": {
				this.#closeChannel(key);
				const id = this.#next++;
				const onMessage = (data: string) => {
					this.#machine.workspaceChanged?.();
					if (this.#channels.get(key)?.id === id) this.#send(JSON.stringify({ type: "cdp", channel: id, data }));
				};
				const onClose = () => {
					if (this.#channels.get(key)?.id !== id) return;
					this.#channels.delete(key);
					for (const [scope, owner] of this.#browserOwners) if (owner === id) this.#browserOwners.delete(scope);
					this.#send(JSON.stringify({ type: "cdp_closed", channel: id }));
				};
				const link: BrowserChannel & { context?: string } = await (agentBrowsers ? agentBrowsers.connect(thread!, agent, onMessage, onClose) : browser.connect(onMessage, onClose));
				this.#channels.set(key, { id, browser: link, scope: agentBrowsers ? thread! : "", viewer: !agent });
				return { channel: id, ...(link.context ? { context: link.context } : {}), ...(link.note ? { note: link.note } : {}) };
			}
			case "browser_disconnect": {
				// By the channel it names, whoever it was opened for.
				const open = [...this.#channels].find(([, one]) => one.id === args.channel);
				if (open) this.#closeChannel(open[0]);
				return null;
			}
			case "browser_stop":
				if (!agentBrowsers) this.#closeChannel(key);
				await (agentBrowsers ? agentBrowsers.stop(thread!, agent) : browser.stop());
				return null;
			default:
				throw new CallError(`This computer doesn't know the call ${op}. Update pim-computer.`, "ENOSYS");
		}
	}
}

/** `/workspace/a/b` as a path relative to the root (`a/b`), or a refusal for anything outside it. */
function relative(virtual: unknown): string {
	if (typeof virtual !== "string" || !virtual.startsWith("/") || virtual.includes("\0")) {
		throw new CallError(`${String(virtual)} is not an absolute path under ${WORKSPACE}`, "EINVAL");
	}
	const resolved = path.posix.resolve(virtual);
	if (resolved === WORKSPACE) return "";
	if (!resolved.startsWith(`${WORKSPACE}/`)) throw new CallError(`${virtual} is outside ${WORKSPACE}`, "EACCES");
	return resolved.slice(WORKSPACE.length + 1);
}

/** A path on this machine as the space names it. */
function virtualOf(machine: Machine, local: string): string {
	const rest = path.relative(machine.root, local);
	return rest === "" ? WORKSPACE : `${WORKSPACE}/${rest.split(path.sep).join("/")}`;
}

/**
 * The local path for a space's path, checked to be in the root after links
 * are followed: the deepest part of it that exists must resolve inside.
 */
async function local(machine: Machine, virtual: unknown): Promise<string> {
	const rest = relative(virtual);
	const target = rest === "" ? machine.root : path.join(machine.root, ...rest.split("/"));
	let existing = target;
	while (true) {
		try {
			const real = await fs.realpath(existing);
			if (real !== machine.root && !real.startsWith(`${machine.root}${path.sep}`)) {
				throw new CallError(`${String(virtual)} leads outside ${WORKSPACE}`, "EACCES");
			}
			return target;
		} catch (error) {
			if ((error as { code?: string }).code !== "ENOENT" || existing === machine.root) throw failure(error, String(virtual));
			existing = path.dirname(existing);
		}
	}
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Participating writes share a queue by canonical target across connections.
 * Shell programs do not participate and may replace files independently.
 */
const writes = new Map<string, Promise<void>>();
async function withWriteLock<T>(target: string, run: () => Promise<T>): Promise<T> {
	const parent = await fs.stat(path.dirname(target));
	target = parent.dev + ":" + parent.ino + ":" + path.basename(target);
	const previous = writes.get(target) ?? Promise.resolve();
	let release!: () => void;
	const done = new Promise<void>((resolve) => { release = resolve; });
	const tail = previous.then(() => done);
	writes.set(target, tail);
	await previous;
	try { return await run(); } finally {
		release();
		if (writes.get(target) === tail) writes.delete(target);
	}
}

/** Writes a synced temporary file and renames it after checking the revision. */
async function replace(virtual: string, file: string, source: { data: Buffer } | { temp: string }, expected: string | undefined, mode: number | undefined, scoped = false): Promise<WriteResult> {
	// A dangling link has no target to follow: it is replaced, not written through.
	const target = scoped ? file : await fs.realpath(file).catch((error) => {
		if ((error as { code?: string }).code === "ENOENT") return file;
		throw error;
	});
	return withWriteLock(target, async () => {
		const temp = "temp" in source ? source.temp : path.join(path.dirname(target), `.${path.basename(target)}.pim-${randomUUID()}`);
		let stagedHandle: fs.FileHandle | undefined;
		try {
			if (!("temp" in source)) {
				const handle = await fs.open(temp, "wx", mode ?? 0o666);
				if (scoped) stagedHandle = handle;
				try {
					await handle.writeFile(source.data);
					await handle.sync();
				} finally {
					if (!scoped) await handle.close();
				}
			}
			const before = await (scoped ? fs.lstat(target) : fs.stat(target)).catch((error) => {
				if ((error as { code?: string }).code === "ENOENT") return null;
				throw error;
			});
			if (scoped && before?.isSymbolicLink()) throw new CallError("App files cannot be symbolic links", "EACCES");
			if (before?.isDirectory()) throw new CallError(`EISDIR: is a directory, open '${virtual}'`, "EISDIR");
			if (expected !== undefined) {
				const now = before;
				// A conditional write naming a version hashes the file it would replace whatever its size; only the reported hash stays bounded.
				const hash = now && (now.size <= HASH_MAX_BYTES || (!scoped && expected !== "absent")) ? sha256(scoped ? Buffer.from((await staticReadFromPath(target)).data, "base64") : await fs.readFile(target)) : null;
				const code = now === null ? (expected === "absent" ? undefined : "missing") : expected === "absent" ? "exists" : hash === expected ? undefined : "hash_mismatch";
				if (code) {
					const conflict: FileConflict = { error: "conflict", code, path: virtual, expectedHash: expected, currentHash: hash, currentSize: now?.size ?? null, currentMtime: now?.mtimeMs ?? null };
					throw new CallError(`${virtual} ${code === "exists" ? "already exists" : code === "missing" ? "is gone" : "changed since it was read"}`, "conflict", conflict);
				}
			}
			if (before) {
				if (stagedHandle) await stagedHandle.chmod(before.mode & 0o7777);
				else await fs.chmod(temp, before.mode & 0o7777);
			}
			const written = stagedHandle ? await stagedHandle.stat() : await fs.stat(temp);
			const hash = written.size <= HASH_MAX_BYTES ? sha256("data" in source ? source.data : await fs.readFile(temp)) : null;
			await fs.rename(temp, target);
			return { path: virtual, sha256: hash, size: written.size, mtime: written.mtimeMs };
		} catch (error) {
			await fs.rm(temp, { force: true }).catch(() => undefined);
			throw error;
		} finally { await stagedHandle?.close(); }
	});
}

/** A Node error as the space reads it: its code, and the space's path instead of this machine's. */
function failure(error: unknown, virtual: string): CallError {
	if (error instanceof CallError) return error;
	const code = (error as { code?: string }).code;
	const syscall = (error as { syscall?: string }).syscall;
	const reasons: Record<string, string> = {
		ENOENT: "no such file or directory",
		EEXIST: "file already exists",
		ENOTDIR: "not a directory",
		EISDIR: "is a directory",
		ENOTEMPTY: "directory not empty",
		EACCES: "permission denied",
		EPERM: "operation not permitted",
	};
	if (code && reasons[code]) return new CallError(`${code}: ${reasons[code]}${syscall ? `, ${syscall}` : ""} '${virtual}'`, code);
	return new CallError(error instanceof Error ? error.message : String(error), code);
}

/** How long a file must be quiet before its change is reported: a burst of writes is one event. */
export const WATCH_DEBOUNCE_MS = 100;
/** The most files one connection may watch at once; the next `watch` fails with `EWATCHLIMIT`. */
export const MAX_WATCHES = 64;
/** How many watched files are read and hashed at once; a burst across many files waits its turn. */
const MAX_CONCURRENT_HASHES = 4;

/** What the space hears when a file it watches changes (or its watcher fails); `path` is the one the space named. */
export type WatchEvent =
	| { readonly type: "event"; readonly event: "file_changed"; readonly path: string; readonly kind: "modified" | "created" | "deleted" | "renamed"; readonly sha256: string | null; readonly size: number | null; readonly mtime: number | null }
	| { readonly type: "event"; readonly event: "watch_error"; readonly path: string; readonly code: string | null };

type FileState = { readonly exists: boolean; readonly ino: number | null; readonly sha256: string | null; readonly size: number | null; readonly mtime: number | null };

/** What changes in a file, as far as the space cares: its bytes (or, past the hash limit, its size and time). */
function signature(state: FileState): string {
	return state.exists ? (state.sha256 ?? `${state.size}:${state.mtime}`) : "gone";
}

let hashing = 0;
const hashQueue: (() => void)[] = [];

async function fileState(file: string): Promise<FileState> {
	while (hashing >= MAX_CONCURRENT_HASHES) await new Promise<void>((resolve) => hashQueue.push(resolve));
	hashing++;
	try {
		return await readState(file);
	} finally {
		hashing--;
		hashQueue.shift()?.();
	}
}

async function readState(file: string): Promise<FileState> {
	try {
		const stat = await fs.stat(file);
		const hash = stat.isFile() && stat.size <= HASH_MAX_BYTES ? sha256(await fs.readFile(file)) : null;
		return { exists: true, ino: stat.ino, sha256: hash, size: stat.size, mtime: stat.mtimeMs };
	} catch {
		return { exists: false, ino: null, sha256: null, size: null, mtime: null };
	}
}

type Watched = {
	refs: number;
	/** The path as the space first named it, which its events carry. */
	virtual: string;
	file: string;
	folder: Folder;
	timer: ReturnType<typeof setTimeout> | undefined;
	/** What was last reported (or seeded by `watch`, or written by this computer): events only come from a different state. */
	last: FileState;
	/** The checks run one after another. */
	chain: Promise<void>;
	closed: boolean;
};

/** The one OS watch on a folder, shared by every watched file in it. */
type Folder = {
	dir: string;
	watcher: FSWatcher;
	/** The folder's inode when it was watched: a folder deleted and made again (or renamed over) is a different one, and the OS watch on the old goes quiet without an error. */
	ino: number;
	timer: ReturnType<typeof setTimeout> | undefined;
	/** The OS named the folder itself in an event, as it does when the folder is deleted or moved: its watch is made again even when a new folder has the same inode, which is common. */
	named: boolean;
	entries: Set<Watched>;
};

/**
 * The files a space watches. The folder holding each file is what's watched,
 * by name, rather than the file: a write that renames a new file over it (as
 * every write of ours does) leaves a watcher on the file itself on the old
 * one, and a file that isn't there yet is seen when it's made. Files in one
 * folder share its watcher. A watch counts how many times it was asked for,
 * and its file is let go with the last. When a folder's events come, the
 * folder is looked at again once they are quiet: if it is no longer the same
 * folder, the watch is made again on the new one, or, with no folder there,
 * each of its files sends `watch_error` once and is dropped.
 */
class Watches {
	readonly #watched = new Map<string, Watched>();
	readonly #folders = new Map<string, Folder>();
	readonly #machine: Machine;
	readonly #emit: (event: WatchEvent) => void;

	constructor(machine: Machine, emit: (event: WatchEvent) => void) {
		this.#machine = machine;
		this.#emit = emit;
	}

	/** Where a file is for certain: a link is followed, as a write does, and a file that isn't there is in its folder as it is now. */
	async #resolve(virtual: unknown): Promise<string> {
		const file = await local(this.#machine, virtual);
		try {
			return await fs.realpath(file);
		} catch (error) {
			if ((error as { code?: string }).code !== "ENOENT") throw failure(error, String(virtual));
		}
		try {
			return path.join(await fs.realpath(path.dirname(file)), path.basename(file));
		} catch (error) {
			throw failure(error, String(virtual));
		}
	}

	async watch(virtual: unknown): Promise<{ watching: true; sha256: string | null; size: number | null; exists: boolean }> {
		const file = await this.#resolve(virtual);
		const known = this.#watched.get(file);
		if (known) {
			known.refs++;
			await known.chain;
			return this.#answer(known.last);
		}
		if ((await fs.stat(file).catch(() => null))?.isDirectory()) throw new CallError(`${String(virtual)} is a directory: only files can be watched`, "EISDIR");
		// Another watch for the file may have got here while it was looked at.
		if (this.#watched.has(file)) return this.watch(virtual);
		if (this.#watched.size >= MAX_WATCHES) throw new CallError(`At most ${MAX_WATCHES} files can be watched at once`, "EWATCHLIMIT");
		const made: Watched = { refs: 1, virtual: String(virtual), file, folder: undefined as never, timer: undefined, last: { exists: false, ino: null, sha256: null, size: null, mtime: null }, chain: Promise.resolve(), closed: false };
		try {
			made.folder = this.#folder(path.dirname(file));
		} catch (error) {
			throw failure(error, String(virtual));
		}
		made.folder.entries.add(made);
		this.#watched.set(file, made);
		// The file is read after the watcher starts, so a change in between is not missed; checks wait for it.
		made.chain = fileState(file).then((state) => void (made.last = state));
		await made.chain;
		return this.#answer(made.last);
	}

	/** The shared watch on a folder, made when its first file is watched. */
	#folder(dir: string): Folder {
		const known = this.#folders.get(dir);
		if (known) return known;
		const folder: Folder = { dir, watcher: undefined as never, ino: 0, timer: undefined, named: false, entries: new Set() };
		this.#arm(folder);
		this.#folders.set(dir, folder);
		return folder;
	}

	#arm(folder: Folder): void {
		const watcher = watch(folder.dir, { persistent: false }, (_event, name) => {
			for (const entry of folder.entries) if (name === null || name === undefined || String(name) === path.basename(entry.file)) this.#touched(entry);
			// An event that may be the folder itself going away or being replaced is looked at once things are quiet.
			if (name !== null && name !== undefined && String(name) === path.basename(folder.dir)) folder.named = true;
			clearTimeout(folder.timer);
			folder.timer = setTimeout(() => void this.#revalidate(folder), WATCH_DEBOUNCE_MS);
		});
		// The error listener comes first, and a watcher that can't be set up completely is closed, so none is left running unowned.
		watcher.on("error", (error) => this.#fail(folder, (error as { code?: string }).code ?? null));
		try {
			folder.ino = statSync(folder.dir).ino;
		} catch (error) {
			watcher.close();
			throw error;
		}
		folder.watcher = watcher;
	}

	#fail(folder: Folder, code: string | null): void {
		for (const entry of [...folder.entries]) {
			this.#emit({ type: "event", event: "watch_error", path: entry.virtual, code });
			this.#release(entry);
		}
	}

	async #revalidate(folder: Folder): Promise<void> {
		if (this.#folders.get(folder.dir) !== folder) return;
		const now = await fs.stat(folder.dir).catch(() => null);
		if (this.#folders.get(folder.dir) !== folder || (now && now.ino === folder.ino && !folder.named)) return;
		folder.named = false;
		folder.watcher.close();
		try {
			if (!now) throw Object.assign(new Error("The folder is gone"), { code: "ENOENT" });
			this.#arm(folder);
		} catch (error) {
			this.#fail(folder, (error as { code?: string }).code ?? null);
			return;
		}
		// The files may have changed while nothing was watching.
		for (const entry of folder.entries) this.#touched(entry);
	}

	#answer(state: FileState): { watching: true; sha256: string | null; size: number | null; exists: boolean } {
		return { watching: true, sha256: state.sha256, size: state.size, exists: state.exists };
	}

	async unwatch(virtual: unknown): Promise<{ watching: boolean }> {
		let file: string;
		try {
			file = await this.#resolve(virtual);
		} catch {
			return { watching: false };
		}
		const entry = this.#watched.get(file);
		if (!entry) return { watching: false };
		if (--entry.refs > 0) return { watching: true };
		this.#release(entry);
		return { watching: false };
	}

	/** This computer wrote the file: what it wrote is known, so it isn't a change to report. */
	async noteWrite(virtual: unknown, written: WriteResult): Promise<void> {
		let file: string;
		try {
			file = await this.#resolve(virtual);
		} catch {
			return;
		}
		const entry = this.#watched.get(file);
		if (!entry) return;
		// Its inode is kept, so the next change from outside is told from a rename by comparing with the file we wrote.
		const ino = (await fs.stat(file).catch(() => null))?.ino ?? null;
		entry.last = { exists: true, ino, sha256: written.sha256, size: written.size, mtime: written.mtime };
	}

	/** Lets every watch go: the space asks again for the ones it still has. */
	reset(): { watching: false } {
		this.closeAll();
		return { watching: false };
	}

	closeAll(): void {
		for (const entry of [...this.#watched.values()]) this.#release(entry);
	}

	#release(entry: Watched): void {
		entry.closed = true;
		clearTimeout(entry.timer);
		if (this.#watched.get(entry.file) === entry) this.#watched.delete(entry.file);
		const folder = entry.folder;
		folder.entries.delete(entry);
		if (folder.entries.size === 0) {
			clearTimeout(folder.timer);
			folder.watcher.close();
			if (this.#folders.get(folder.dir) === folder) this.#folders.delete(folder.dir);
		}
	}

	#touched(entry: Watched): void {
		clearTimeout(entry.timer);
		entry.timer = setTimeout(() => {
			entry.chain = entry.chain.then(() => this.#check(entry)).catch(() => undefined);
		}, WATCH_DEBOUNCE_MS);
	}

	async #check(entry: Watched): Promise<void> {
		if (entry.closed) return;
		const now = await fileState(entry.file);
		if (entry.closed) return;
		const before = entry.last;
		if (signature(now) === signature(before)) {
			entry.last = { ...now, ino: now.ino ?? before.ino };
			return;
		}
		entry.last = now;
		const kind = !before.exists ? "created" : !now.exists ? "deleted" : before.ino !== null && before.ino !== now.ino ? "renamed" : "modified";
		this.#emit({ type: "event", event: "file_changed", path: entry.virtual, kind, sha256: now.sha256, size: now.size, mtime: now.exists ? now.mtime : null });
	}
}

/** A glob as the tools read it: `*` within a segment, `**` across them, `?` one character. */
export function globPattern(glob: string): RegExp {
	let source = "";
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
		else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`);
}

function globs(value: unknown): RegExp[] {
	const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
	return list.map((glob) => globPattern(String(glob)));
}

/**
 * Everything under `folder`, depth first in name order, as paths relative to
 * it. Excluded paths are skipped with everything below them; links are listed
 * but not followed.
 */
async function* walk(folder: string, exclude: RegExp[], prefix = ""): AsyncGenerator<{ relative: string; local: string; directory: boolean }> {
	let entries;
	try {
		entries = await fs.readdir(folder, { withFileTypes: true });
	} catch (error) {
		if ((error as { code?: string }).code === "EACCES") return;
		throw error;
	}
	entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const entry of entries) {
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (exclude.some((glob) => glob.test(rel))) continue;
		const full = path.join(folder, entry.name);
		yield { relative: rel, local: full, directory: entry.isDirectory() };
		if (entry.isDirectory()) yield* walk(full, exclude, rel);
	}
}

function page<T>(items: T[], args: { offset?: unknown; limit?: unknown }): T[] {
	const offset = Number(args.offset ?? 0);
	const limit = args.limit === undefined ? items.length : Number(args.limit);
	return items.slice(offset, offset + limit);
}

/** How much of a file decides whether it is text. */
const SNIFF_BYTES = 8192;
/** Files larger than this aren't searched. */
const MAX_GREP_FILE_BYTES = 10_000_000;

async function grepFile(file: string, matcher: RegExp, context: number): Promise<{ line: number; text: string; context?: { line: number; text: string; isMatch: boolean }[] }[]> {
	const stat = await fs.stat(file);
	if (stat.size > MAX_GREP_FILE_BYTES) return [];
	const bytes = await fs.readFile(file);
	if (bytes.subarray(0, SNIFF_BYTES).includes(0)) return [];
	const lines = bytes.toString("utf8").split(/\r?\n/);
	const found = [];
	for (let index = 0; index < lines.length; index++) {
		matcher.lastIndex = 0;
		if (!matcher.test(lines[index]!)) continue;
		const match: { line: number; text: string; context?: { line: number; text: string; isMatch: boolean }[] } = { line: index + 1, text: lines[index]! };
		if (context > 0) {
			match.context = [];
			for (let near = Math.max(0, index - context); near <= Math.min(lines.length - 1, index + context); near++) {
				matcher.lastIndex = 0;
				match.context.push({ line: near + 1, text: lines[near]!, isMatch: matcher.test(lines[near]!) });
			}
		}
		found.push(match);
	}
	return found;
}

/** Keep no-follow directory descriptors alive through the operation. Procfs paths must never be realpathed. */
const scopedHandles = new AsyncLocalStorage<fs.FileHandle[]>();
async function handleMacOSStaticOp(machine: Machine, op: "static_read" | "static_list" | "static_identity" | "static_mkdir" | "static_write", args: Args): Promise<unknown> {
	let macos: typeof import("./macos-outpost.ts");
	try {
		macos = await import("./macos-outpost.ts");
	} catch {
		throw new CallError("Scoped app files on macOS require the native pim-outpost-helper descriptor-relative adapter", "ENOTSUP");
	}
	const scope = args.root;
	const rootRelative = relative(scope);
	const child = typeof args.path === "string" ? args.path : "";
	if (op === "static_write") {
		const expected = args.expectedRevision ?? args.expectedHash;
		if (typeof expected !== "string" || !/^(absent|[a-f0-9]{64})$/.test(expected)) throw new CallError("A conditional revision is required for app writes", "EINVAL");
		if (typeof args.text !== "string" && typeof args.data !== "string") throw new CallError("App write requires text or base64 data", "EINVAL");
		const data = typeof args.text === "string" ? Buffer.from(args.text) : Buffer.from(String(args.data), "base64");
		if (data.length > 524_288) throw new CallError("App file exceeds the 512 KiB transport limit", "EFBIG");
		const runWrite = async () => {
			const reply = await macos.runMacOSFileOp<WriteResult & { revision?: string | null }>({
				op: "static_write",
				baseRoot: machine.root,
				root: String(scope),
				path: child,
				data: data.toString("base64"),
				expectedRevision: expected,
			});
			if (!reply.ok) throw new CallError(reply.error.message, reply.error.code, reply.error.conflict);
			return reply.result!;
		};
		const parts = [...rootRelative.split("/"), ...child.split("/")].filter(Boolean);
		const safeForLock = !child.includes("\0") && !child.includes("\\") && !child.startsWith("/") && !child.split("/").some((part) => part === ".." || part === ".") && parts.length > 0;
		if (safeForLock) {
			const candidate = path.join(machine.root, ...parts);
			const parentStat = await fs.lstat(path.dirname(candidate)).catch(() => null);
			if (parentStat?.isDirectory()) return withWriteLock(candidate, runWrite);
		}
		return runWrite();
	}
	const reply = await macos.runMacOSFileOp({
		op,
		baseRoot: machine.root,
		root: String(scope),
		path: child,
	});
	if (!reply.ok) throw new CallError(reply.error.message, reply.error.code, reply.error.conflict);
	return reply.result ?? null;
}

async function scopedLocal(machine: Machine, scope: unknown, child: unknown, directories = false, create = false): Promise<{ file: string; virtual: string }> {
	if (process.platform !== "linux") throw new CallError("Scoped app files require Linux descriptor-relative procfs access", "ENOTSUP");
	const rootRelative = relative(scope);
	if (typeof child !== "string" || child.includes("\0") || child.includes("\\") || child.startsWith("/") || child.split("/").some((part) => part === ".." || part === ".")) throw new CallError("App paths must be relative to the granted folder without traversal", "EACCES");
	const parts = [...rootRelative.split("/"), ...child.split("/")].filter(Boolean);
	const openDirectory = async (name: string) => {
		try {
			const handle = await fs.open(name, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
			scopedHandles.getStore()!.push(handle);
			return "/proc/self/fd/" + handle.fd;
		} catch (error) {
			if (["ELOOP", "ENOTDIR"].includes(String((error as { code?: string }).code))) throw new CallError("App folders cannot contain symbolic links", "EACCES");
			throw error;
		}
	};
	let file = await openDirectory(machine.root);
	try { await fs.stat(file); } catch { throw new CallError("Scoped app files require accessible /proc/self/fd", "ENOTSUP"); }
	for (const part of parts.slice(0, directories ? parts.length : -1)) {
		const next = file + "/" + part;
		if (create) await fs.mkdir(next).catch((error) => { if (error.code !== "EEXIST") throw error; });
		file = await openDirectory(next);
	}
	if (!directories) file += parts.length ? "/" + parts.at(-1) : "/.";
	return { file, virtual: WORKSPACE + "/" + parts.join("/") };
}

async function staticRead(machine: Machine, root: unknown, child: unknown, limit = 524_288): Promise<{ data: string; size: number; sha256: string; revision: string }> {
	const { file } = await scopedLocal(machine, root, child);
	return staticReadFromPath(file, limit);
}

async function staticReadFromPath(file: string, limit = 524_288) {
	const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => { if (error.code === "ELOOP") throw new CallError("App files cannot be symbolic links", "EACCES"); throw error; });
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new CallError("App assets must be regular files", "EINVAL");
		if (stat.size > limit) throw new CallError("App file exceeds the 512 KiB transport limit", "EFBIG");
		const data = await handle.readFile();
		if (data.length > limit) throw new CallError("App file exceeds the 512 KiB transport limit", "EFBIG");
		return { data: data.toString("base64"), size: data.length, sha256: sha256(data), revision: sha256(data) };
	} finally { await handle.close(); }
}

/** Where the skills are, under `/workspace`, and the file that remembers which built-in version each one was last written from. */
export const SKILLS_DIR = "skills";
export const BUILTINS_FILE = ".pim-builtins.json";
const MAX_SKILLS = 500;
/** What is read of a SKILL.md to find its frontmatter. */
const SKILL_HEAD_BYTES = 65_536;
const SKILL_DESCRIPTION_CHARS = 1024;
const BUILTIN_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** One skill of the index: what an agent sees of it before it reads its SKILL.md. */
export type SkillEntry = { readonly name: string; readonly description: string; /** Where its SKILL.md is, as the space names it. */ readonly path: string };

/** A built-in skill as the Pim ships it: its SKILL.md in full, and the SHA-256 of that text. */
export type ShippedSkill = { readonly name: string; readonly description: string; readonly content: string; readonly sha256: string };

/**
 * How a skill stands against the built-in ones Pim ships: `current` is the shipped file, `outdated` is the shipped file of an earlier release that nobody changed, `modified` is a file
 * someone changed (so it is left alone), `missing` is a built-in that is not on disk, and `custom` is a skill that is not a built-in.
 */
export type BuiltinStatus = "current" | "outdated" | "modified" | "missing" | "custom";

/** The `name` and `description` of a SKILL.md's YAML frontmatter: plain, quoted and block scalars, which is what skills are written with. */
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
		// What follows the key on later lines, as far as they are indented or empty.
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

const skillStatus = (current: string | null, shipped: string | undefined, recorded: string | undefined): BuiltinStatus =>
	shipped === undefined ? "custom" : current === null ? "missing" : current === shipped ? "current" : recorded !== undefined && current === recorded ? "outdated" : "modified";

/**
 * The skills in `/workspace/skills/<name>/SKILL.md`, which is where the Agent Skills standard keeps them: agents and the person read, write and run them there with the file tools and the
 * shell, and this only indexes them for the prompt and keeps Pim's built-in skills in place. The index is kept in memory and goes stale only when `fs.watch` says something changed: on the
 * folder of skills (a skill added or removed), on each skill's own folder (its SKILL.md edited), and on the workspace itself, for a `skills` folder that is made or deleted. It is read
 * again on the next call after any of them, so a watcher that cannot be made, or one that goes quiet, costs only freshness.
 *
 * A built-in skill is written when it is missing, and replaced by a newer release only while the file is still the one this wrote last (`.pim-builtins.json` remembers its SHA-256):
 * whoever edited a built-in skill keeps their version, until `reset`.
 */
export class Skills {
	readonly #root: string;
	readonly #shipped: () => Promise<readonly ShippedSkill[]>;
	readonly #watchers = new Map<string, FSWatcher>();
	#rootWatcher: FSWatcher | undefined;
	#index: SkillEntry[] | undefined;
	#dirty = true;
	#scanning: Promise<void> | undefined;
	#changing: Promise<unknown> = Promise.resolve();
	#closed = false;

	/** `shipped` gives the built-in skills of the Pim this computer belongs to, and fails where it can't be reached. */
	constructor(root: string, shipped: () => Promise<readonly ShippedSkill[]>) {
		this.#root = root;
		this.#shipped = shipped;
	}

	get #dir(): string {
		return path.join(this.#root, SKILLS_DIR);
	}

	/** Starts watching, and reads the index once. */
	async start(): Promise<void> {
		await this.list();
	}

	close(): void {
		this.#closed = true;
		this.#unwatch();
		this.#rootWatcher?.close();
		this.#rootWatcher = undefined;
	}

	/** Something may have changed in the folder of skills, which a file call of the space did. */
	invalidate(): void {
		this.#dirty = true;
	}

	/** The skills there are, by name. */
	async list(): Promise<SkillEntry[]> {
		while (this.#dirty || !this.#index) {
			this.#scanning ??= this.#scan().finally(() => void (this.#scanning = undefined));
			await this.#scanning;
		}
		return this.#index!.map((entry) => ({ ...entry }));
	}

	#watch(target: string): void {
		if (this.#closed || this.#watchers.has(target)) return;
		try {
			const watcher = watch(target, { persistent: false }, () => void (this.#dirty = true));
			// A folder that goes away ends its watcher; the next read of the index makes the ones that are still needed.
			watcher.on("error", () => {
				watcher.close();
				if (this.#watchers.get(target) === watcher) this.#watchers.delete(target);
				this.#dirty = true;
			});
			this.#watchers.set(target, watcher);
		} catch {
			// Not watched: the index is then read again by the file calls and `sync`, which is all the freshness it has.
		}
	}

	#unwatch(): void {
		for (const watcher of this.#watchers.values()) watcher.close();
		this.#watchers.clear();
	}

	async #scan(): Promise<void> {
		this.#dirty = false;
		// The watchers are made before the folders are read, so a change in between marks the index stale again instead of being missed. The old ones watch folders that may be gone.
		this.#unwatch();
		if (!this.#rootWatcher && !this.#closed) {
			try {
				const watcher = watch(this.#root, { persistent: false }, (_event, name) => {
					if (name === null || name === undefined || String(name) === SKILLS_DIR) this.#dirty = true;
				});
				watcher.on("error", () => {
					watcher.close();
					if (this.#rootWatcher === watcher) this.#rootWatcher = undefined;
					this.#dirty = true;
				});
				this.#rootWatcher = watcher;
			} catch {
				// As above.
			}
		}
		this.#watch(this.#dir);
		const names = (await fs.readdir(this.#dir).catch(() => [] as string[])).filter((name) => !name.startsWith(".")).sort().slice(0, MAX_SKILLS);
		const found: SkillEntry[] = [];
		for (const folder of names) {
			const home = path.join(this.#dir, folder);
			if (!(await fs.stat(home).catch(() => null))?.isDirectory()) continue;
			this.#watch(home);
			const head = await readHead(path.join(home, "SKILL.md"));
			if (head === null) continue;
			const { name, description } = skillFrontmatter(head);
			found.push({ name: name ?? folder, description: (description ?? "").slice(0, SKILL_DESCRIPTION_CHARS), path: `${WORKSPACE}/${SKILLS_DIR}/${folder}/SKILL.md` });
		}
		this.#index = found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.path < b.path ? -1 : 1));
	}

	/** The built-in skills of this Pim, or null where it can't be asked. */
	async #shippedOrNull(): Promise<readonly ShippedSkill[] | null> {
		try {
			return await this.#shipped();
		} catch {
			return null;
		}
	}

	async #recorded(): Promise<Record<string, { sha256?: string }>> {
		try {
			const parsed = JSON.parse(await fs.readFile(path.join(this.#dir, BUILTINS_FILE), "utf8")) as unknown;
			return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, { sha256?: string }>) : {};
		} catch {
			return {};
		}
	}

	async #sha(name: string): Promise<string | null> {
		try {
			return sha256(await fs.readFile(path.join(this.#dir, name, "SKILL.md")));
		} catch {
			return null;
		}
	}

	/** Every skill with how it stands against the built-in ones, and the built-in ones that are not on disk. Where Pim can't be asked what it ships, the ones this wrote earlier stand for it. */
	async status(): Promise<(SkillEntry & { builtin: BuiltinStatus })[]> {
		const recorded = await this.#recorded();
		const shipped = await this.#shippedOrNull();
		const known = new Map<string, string>(shipped ? shipped.map((s) => [s.name, s.sha256]) : Object.entries(recorded).flatMap(([name, entry]) => (entry.sha256 ? [[name, entry.sha256] as [string, string]] : [])));
		const index = await this.list();
		const folderOf = (entry: SkillEntry) => entry.path.split("/").at(-2)!;
		const out: (SkillEntry & { builtin: BuiltinStatus })[] = [];
		for (const entry of index) {
			const folder = folderOf(entry);
			out.push({ ...entry, builtin: skillStatus(await this.#sha(folder), known.get(folder), recorded[folder]?.sha256) });
		}
		for (const [name] of known) {
			if (!index.some((entry) => folderOf(entry) === name)) {
				const shipment = shipped?.find((s) => s.name === name);
				out.push({ name, description: shipment?.description ?? "", path: `${WORKSPACE}/${SKILLS_DIR}/${name}/SKILL.md`, builtin: "missing" });
			}
		}
		return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	}

	/** Runs `change` after the changes before it, so two syncs do not read and write the record of what was written at the same time. */
	#serialized<T>(change: () => Promise<T>): Promise<T> {
		const run = this.#changing.then(change, change);
		this.#changing = run.catch(() => undefined);
		return run;
	}

	async #write(skill: ShippedSkill, recorded: Record<string, { sha256?: string }>): Promise<void> {
		if (!BUILTIN_NAME.test(skill.name)) throw new CallError(`${skill.name} is not a name a skill can have`, "EINVAL");
		const home = path.join(this.#dir, skill.name);
		await fs.mkdir(home, { recursive: true });
		const bytes = Buffer.from(skill.content);
		await replaceFile(path.join(home, "SKILL.md"), bytes);
		recorded[skill.name] = { sha256: sha256(bytes) };
	}

	async #remember(recorded: Record<string, { sha256?: string }>): Promise<void> {
		await fs.mkdir(this.#dir, { recursive: true });
		await replaceFile(path.join(this.#dir, BUILTINS_FILE), Buffer.from(`${JSON.stringify(recorded, null, 2)}\n`));
		this.#dirty = true;
	}

	/** Writes the built-in skills that are missing, and the ones whose file is still as it was written when a newer release has another; a skill someone changed is left as it is. */
	sync(): Promise<{ added: string[]; updated: string[]; kept: string[] }> {
		return this.#serialized(async () => {
			const shipped = await this.#shipped();
			const recorded = await this.#recorded();
			const added: string[] = [];
			const updated: string[] = [];
			const kept: string[] = [];
			for (const skill of shipped) {
				if (!BUILTIN_NAME.test(skill.name)) continue;
				const current = await this.#sha(skill.name);
				const state = skillStatus(current, sha256(Buffer.from(skill.content)), recorded[skill.name]?.sha256);
				if (state === "missing") {
					await this.#write(skill, recorded);
					added.push(skill.name);
				} else if (state === "outdated") {
					await this.#write(skill, recorded);
					updated.push(skill.name);
				} else if (state === "current") {
					recorded[skill.name] = { sha256: current! };
				} else kept.push(skill.name);
			}
			await this.#remember(recorded);
			this.#dirty = true;
			return { added, updated, kept };
		});
	}

	/** Writes a built-in skill as Pim ships it, over whatever is there. */
	reset(name: unknown): Promise<SkillEntry & { builtin: "current" }> {
		return this.#serialized(async () => {
			const skill = (await this.#shipped()).find((candidate) => candidate.name === name);
			if (!skill) throw new CallError(`${String(name)} is not a built-in skill`, "EINVAL");
			const recorded = await this.#recorded();
			await this.#write(skill, recorded);
			await this.#remember(recorded);
			const entry = (await this.list()).find((candidate) => candidate.path === `${WORKSPACE}/${SKILLS_DIR}/${skill.name}/SKILL.md`);
			return { ...(entry ?? { name: skill.name, description: skill.description, path: `${WORKSPACE}/${SKILLS_DIR}/${skill.name}/SKILL.md` }), builtin: "current" as const };
		});
	}
}

/** The first bytes of a file as text, or null where it is not a readable file. */
async function readHead(file: string): Promise<string | null> {
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(file, "r");
		if (!(await handle.stat()).isFile()) return null;
		const { bytesRead, buffer } = await handle.read(Buffer.alloc(SKILL_HEAD_BYTES), 0, SKILL_HEAD_BYTES, 0);
		return buffer.subarray(0, bytesRead).toString("utf8");
	} catch {
		return null;
	} finally {
		await handle?.close();
	}
}

/** A file written whole or not at all: its new text is written beside it and renamed over it. */
async function replaceFile(file: string, bytes: Buffer): Promise<void> {
	const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await fs.writeFile(temporary, bytes);
		await fs.rename(temporary, file);
	} catch (error) {
		await fs.rm(temporary, { force: true });
		throw error;
	}
}

/** The built-in skills of the Pim at `url`, which it serves to anyone (they are the same in every space). */
export async function fetchShippedSkills(url: string, fetcher: typeof fetch = fetch): Promise<ShippedSkill[]> {
	const response = await fetcher(`${url.replace(/\/+$/, "")}/api/skills/builtins`, { signal: AbortSignal.timeout(30_000) });
	if (!response.ok) throw new Error(`Pim answered ${response.status} to its built-in skills`);
	const body = (await response.json()) as { skills?: unknown } | unknown[];
	const list = Array.isArray(body) ? body : body.skills;
	if (!Array.isArray(list)) throw new Error("Pim's built-in skills were not a list");
	return list.flatMap((skill: { name?: unknown; description?: unknown; content?: unknown }) =>
		typeof skill?.name === "string" && typeof skill.content === "string" ? [{ name: skill.name, description: typeof skill.description === "string" ? skill.description : "", content: skill.content, sha256: sha256(Buffer.from(skill.content)) }] : []);
}

type Args = Record<string, unknown>;

const skillsOf = (machine: Machine): Skills => {
	if (!machine.skills) throw new CallError("This computer doesn't keep skills. Update pim-computer.", "ENOSYS");
	return machine.skills;
};

/** Answers one of the space's calls. */
export async function handle(machine: Machine, op: string, args: Args, signal?: AbortSignal, taskId?: string): Promise<unknown> {
	if (!op.startsWith("static_")) return handleCall(machine, op, args, signal, taskId);
	const handles: fs.FileHandle[] = [];
	return scopedHandles.run(handles, async () => {
		try { return await handleCall(machine, op, args, signal, taskId); }
		finally { for (const handle of handles.reverse()) await handle.close(); }
	});
}

async function handleCall(machine: Machine, op: string, args: Args, signal?: AbortSignal, taskId?: string): Promise<unknown> {
	const at = String(args.path ?? WORKSPACE);
	try {
		if (process.platform === "darwin" && (op === "static_read" || op === "static_list" || op === "static_identity" || op === "static_mkdir" || op === "static_write")) {
			return await handleMacOSStaticOp(machine, op, args);
		}
		switch (op) {
			case "static_read": return await staticRead(machine, args.root, args.path);
			case "static_list": {
				const { file } = await scopedLocal(machine, args.root, args.path, true);
				const entries = await fs.readdir(file, { withFileTypes: true });
				return { entries: entries.filter((entry) => entry.isFile() || entry.isDirectory()).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : "file", path: [args.path, entry.name].filter(Boolean).join("/") })).sort((a, b) => a.name.localeCompare(b.name)) };
			}
			case "static_identity": {
				const hash = createHash("sha256");
				const files: Record<string, string> = Object.create(null);
				let count = 0, bytes = 0, pathBytes = 0;
				const visit = async (child: string): Promise<void> => {
					const { file } = await scopedLocal(machine, args.root, child);
					const stat = await fs.lstat(file);
					pathBytes += Buffer.byteLength(child);
					if (++count > 4096 || pathBytes > 131_072) throw new CallError("App folder identity exceeds the entry or path limit", "EFBIG");
					if (stat.isDirectory()) {
						hash.update(JSON.stringify([child, "directory"]));
						for (const name of (await fs.readdir((await scopedLocal(machine, args.root, child, true)).file)).sort()) await visit([child, name].filter(Boolean).join("/"));
					} else {
						const data = await staticRead(machine, args.root, child, 4_194_304);
						bytes += data.size;
						if (bytes > 33_554_432) throw new CallError("App folders are limited to 32 MiB", "EFBIG");
						files[child] = data.sha256;
						hash.update(JSON.stringify([child, "file", data.sha256]));
					}
				};
				await visit("");
				return { identity: hash.digest("hex"), files };
			}
			case "static_mkdir": {
				await scopedLocal(machine, args.root, args.path, true, true);
				return null;
			}
			case "static_write": {
				const { file, virtual } = await scopedLocal(machine, args.root, args.path);
				const expected = args.expectedRevision ?? args.expectedHash;
				if (typeof expected !== "string" || !/^(absent|[a-f0-9]{64})$/.test(expected)) throw new CallError("A conditional revision is required for app writes", "EINVAL");
				if (typeof args.text !== "string" && typeof args.data !== "string") throw new CallError("App write requires text or base64 data", "EINVAL");
				const data = typeof args.text === "string" ? Buffer.from(args.text) : Buffer.from(String(args.data), "base64");
				if (data.length > 524_288) throw new CallError("App file exceeds the 512 KiB transport limit", "EFBIG");
				const result = await replace(virtual, file, { data }, expected, undefined, true);
				return { ...result, revision: result.sha256 };
			}
			case "skills_list":
				return { skills: await skillsOf(machine).list() };
			case "skills_status":
				return { skills: await skillsOf(machine).status() };
			case "skills_sync":
				return skillsOf(machine).sync();
			case "skills_reset":
				return skillsOf(machine).reset(args.name);
			case "host_commands_list":
			case "host_commands_add":
			case "host_commands_remove": {
				const commands = machine.backend === "unkernel" ? machine.hostCommands : undefined;
				if (!commands) throw new CallError("Host commands need a managed unkernel computer with a tools directory", "ENOSYS");
				if (op === "host_commands_list") return { commands: await commands.list() };
				if (op === "host_commands_add") return { command: await commands.add(args) };
				if (typeof args.name !== "string") throw new CallError("name must be the host command's name", "EINVAL");
				return { removed: await commands.remove(args.name) };
			}
			case "browser_path": {
				const resolved = await fs.realpath(await local(machine, args.path));
				if (resolved !== machine.root && !resolved.startsWith(`${machine.root}${path.sep}`)) throw new CallError(`${String(args.path)} leads outside ${WORKSPACE}`, "EACCES");
				const stat = await fs.stat(resolved);
				if (args.directory === true ? !stat.isDirectory() : !stat.isFile()) throw new CallError("The browser bridge requires a regular file for uploads or a directory for downloads", "EINVAL");
				return { path: resolved };
			}
			case "stat": {
				const file = await local(machine, args.path);
				const stat = await fs.stat(file);
				const link = await fs.lstat(file);
				return {
					name: path.basename(file),
					inode: stat.ino,
					mode: stat.mode,
					mtime: stat.mtimeMs,
					size: stat.size,
					isFile: stat.isFile(),
					isDirectory: stat.isDirectory(),
					isSymbolicLink: link.isSymbolicLink(),
					sha256: stat.isFile() && stat.size <= HASH_MAX_BYTES ? sha256(await fs.readFile(file)) : null,
				};
			}
			case "read": {
				const file = await local(machine, args.path);
				const offset = Number(args.offset ?? 0);
				const length = Math.min(Number(args.length ?? MAX_READ_BYTES), MAX_READ_BYTES);
				const handle = await fs.open(file, "r");
				try {
					const { size } = await handle.stat();
					const buffer = Buffer.alloc(Math.max(0, Math.min(length, size - offset)));
					const { bytesRead } = buffer.length === 0 ? { bytesRead: 0 } : await handle.read(buffer, 0, buffer.length, offset);
					return { data: buffer.subarray(0, bytesRead).toString("base64"), size };
				} finally {
					await handle.close();
				}
			}
			case "write": {
				const file = await local(machine, args.path);
				const data = Buffer.from(String(args.data ?? ""), "base64");
				const mode = typeof args.mode === "number" ? args.mode & 0o777 : undefined;
				if (args.append === true) {
					const target = await fs.realpath(file).catch((error) => {
						if ((error as { code?: string }).code === "ENOENT") return file;
						throw error;
					});
					await withWriteLock(target, () => fs.appendFile(target, data));
					return null;
				}
				const expected = args.expectedHash === undefined || args.expectedHash === null ? undefined : String(args.expectedHash);
				// `from` is a file beside the target that was written in parts: it takes the target's place, under the same condition.
				const from = typeof args.from === "string" ? await local(machine, args.from) : undefined;
				return await replace(String(args.path), file, from === undefined ? { data } : { temp: from }, expected, mode);
			}
			case "mkdir": {
				await fs.mkdir(await local(machine, args.path), { recursive: args.recursive === true });
				return null;
			}
			case "rm": {
				const file = await local(machine, args.path);
				if (file === machine.root) throw new CallError(`${WORKSPACE} itself can't be deleted`, "EPERM");
				await fs.rm(file, { recursive: args.recursive === true, force: args.force === true });
				return null;
			}
			case "rename": {
				const from = await local(machine, args.from);
				const to = await local(machine, args.to);
				await fs.rename(from, to);
				return null;
			}
			case "readdir": {
				const folder = await local(machine, args.path);
				const names = (await fs.readdir(folder)).sort();
				const entries = [];
				for (const name of page(names, args)) {
					const full = path.join(folder, name);
					const link = await fs.lstat(full);
					// A link's size and type are its target's, when it has one.
					const stat = link.isSymbolicLink() ? await fs.stat(full).catch(() => link) : link;
					entries.push({
						name,
						parentPath: virtualOf(machine, folder),
						size: stat.isDirectory() ? 0 : stat.size,
						mtime: stat.mtimeMs,
						isFile: stat.isFile(),
						isDirectory: stat.isDirectory(),
						isSymbolicLink: link.isSymbolicLink(),
					});
				}
				return entries;
			}
			case "find": {
				const folder = await local(machine, args.path ?? WORKSPACE);
				const pattern = globPattern(String(args.pattern ?? "**"));
				const found = [];
				const end = Number(args.offset ?? 0) + Number(args.limit ?? Number.POSITIVE_INFINITY);
				for await (const entry of walk(folder, globs(args.exclude))) {
					if (!pattern.test(entry.relative)) continue;
					found.push({ path: virtualOf(machine, entry.local), type: entry.directory ? "dir" : "file" });
					if (found.length >= end) break;
				}
				return page(found, args);
			}
			case "grep": {
				const target = await local(machine, args.path ?? WORKSPACE);
				const query = String(args.query ?? "");
				const flags = args.ignoreCase === true ? "i" : "";
				const matcher = args.regex === true ? new RegExp(query, flags) : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
				const context = Math.min(Number(args.context ?? 0), 10);
				const include = args.include === undefined ? null : globs(args.include);
				const end = Number(args.offset ?? 0) + Number(args.limit ?? Number.POSITIVE_INFINITY);
				const files: string[] = [];
				if ((await fs.stat(target)).isDirectory()) {
					for await (const entry of walk(target, globs(args.exclude))) {
						if (entry.directory || (include && !include.some((glob) => glob.test(entry.relative)))) continue;
						files.push(entry.local);
					}
				} else files.push(target);
				const matches = [];
				for (const file of files) {
					for (const match of await grepFile(file, matcher, context).catch(() => [])) {
						matches.push({ path: virtualOf(machine, file), ...match });
					}
					if (matches.length >= end) break;
				}
				return page(matches, args);
			}
			case "exec": {
				if (typeof args.command !== "string" || args.command.trim() === "") throw new CallError("command must be a shell command", "EINVAL");
				const cwd = args.cwd === undefined ? machine.root : await local(machine, args.cwd);
				// A thread that already holds a display runs its commands in it; a plain command never makes one. Without one, the
				// person's own display is taken out of its environment, so a GUI program fails instead of landing on their screen.
				const env = typeof args.thread === "string" && machine.displays ? await machine.displays.envOf(args.thread) : undefined;
				const unset = typeof args.thread === "string" && machine.displays && !env ? DISPLAY_VARIABLES : undefined;
				// The person watches a thread's commands as they run (`terminal_read`).
				const shown = typeof args.thread === "string" ? machine.terminals?.start(args.thread, args.command, cwd, typeof args.callId === "string" ? args.callId : undefined) : undefined;
				try {
					const result = await machine.exec({ ...(args as ExecArgs), command: typeof args.controlPrelude === "string" ? `${args.controlPrelude}\n${args.command}` : args.command, ...(env ? { env } : {}), ...(unset ? { unset } : {}), ...(shown ? { onOutput: shown.write } : {}), ...(signal ? { signal } : {}), ...(taskId ? { taskId } : {}) }, cwd);
					shown?.end(result);
					return { ...result, cwd };
				} catch (error) {
					shown?.end({ exitCode: null, signal: null, timedOut: false });
					throw error;
				}
			}
			case "pty_open":
			case "pty_read":
			case "pty_input":
			case "pty_close":
			case "pty_sessions":
			case "pty_kill": {
				const terminals = machine.backend === "unkernel" || machine.backend === "pimos" || machine.backend === "macos" ? machine.guestTerminals : undefined;
				if (!terminals) throw new CallError("Interactive terminals require a managed unkernel, PimOS, or macOS Outpost computer", "ENOSYS");
				if (op === "pty_sessions") return terminals.sessions();
				if (args.session !== undefined && (typeof args.session !== "string" || !TERMINAL_SESSION.test(args.session))) throw new CallError("session must be 1 to 32 letters, digits, - or _", "EINVAL");
				if (op === "pty_kill") {
					if (args.session === undefined) throw new CallError("session must name the terminal session to end", "EINVAL");
					return terminals.kill(args.session as string);
				}
				if (op !== "pty_open" && (typeof args.id !== "string" || !/^[0-9a-f-]{36}$/.test(args.id))) throw new CallError("Invalid terminal id", "EINVAL");
				if (op === "pty_close") return terminals.close(args.id as string).then(() => ({ closed: true }));
				if (op === "pty_read") return terminals.read(args.id as string, args.offset as number);
				if (![args.cols, args.rows].every((n) => Number.isInteger(n) && (n as number) >= 2 && (n as number) <= 500)) throw new CallError("Invalid terminal size", "EINVAL");
				if (op === "pty_open") return terminals.open(args.cols as number, args.rows as number, args.session as string | undefined);
				if (typeof args.data !== "string" || Buffer.byteLength(args.data) > 16_384 || !Number.isSafeInteger(args.sequence) || (args.sequence as number) < 1) throw new CallError("Invalid terminal input", "EINVAL");
				await terminals.input(args.id as string, args.sequence as number, args.data, args.cols as number, args.rows as number);
				return { sent: true };
			}
			case "terminal_read":
				if (typeof args.thread !== "string" || args.thread === "") throw new CallError("thread must name the thread whose commands to read", "EINVAL");
				return machine.terminals?.read(args.thread, typeof args.version === "number" ? args.version : undefined) ?? { version: 0, commands: [] };
			default:
				throw new CallError(`This computer doesn't know the call ${op}. Update pim-computer.`, "ENOSYS");
		}
	} catch (error) {
		throw failure(error, at);
	} finally {
		if (op === "write" || op === "mkdir" || op === "rm" || op === "rename" || op === "static_write" || op === "static_mkdir") {
			machine.workspaceChanged?.();
			machine.skills?.invalidate();
		}
	}
}

/** Keeps a stream's first and last `max / 2` bytes, and says whether it dropped any in between. */
class Output {
	readonly #half: number;
	#head = Buffer.alloc(0);
	#tail: Buffer[] = [];
	#tailBytes = 0;
	dropped = false;

	constructor(max: number) {
		this.#half = Math.floor(max / 2);
	}

	add(chunk: Buffer): void {
		if (this.#head.length < this.#half) {
			const room = this.#half - this.#head.length;
			this.#head = Buffer.concat([this.#head, chunk.subarray(0, room)]);
			chunk = chunk.subarray(room);
		}
		if (chunk.length === 0) return;
		this.#tail.push(chunk);
		this.#tailBytes += chunk.length;
		while (this.#tailBytes - (this.#tail[0]?.length ?? 0) >= this.#half) {
			this.#tailBytes -= this.#tail.shift()!.length;
			this.dropped = true;
		}
	}

	text(): string {
		let tail = Buffer.concat(this.#tail);
		if (tail.length > this.#half) {
			tail = tail.subarray(tail.length - this.#half);
			this.dropped = true;
		}
		const head = this.#head.toString("utf8");
		return this.dropped ? `${head}\n[… output cut …]\n${tail.toString("utf8")}` : head + tail.toString("utf8");
	}
}

/** What a terminal session of a PimOS computer is called (tmux reads `.` and `:` in a name as separators). */
const TERMINAL_SESSION = /^[A-Za-z0-9_-]{1,32}$/;

/** One command a thread ran, as its terminal shows it. */
export type TerminalCommand = { id: number; callId?: string; command: string; cwd: string; startedAt: number; endedAt: number | null; exitCode: number | null; signal: string | null; timedOut: boolean; output: string; truncated?: boolean };

/** How many of a thread's commands its terminal keeps, how much of each one's output (its end), and how many threads' terminals are kept. */
const TERMINAL_COMMANDS = 20;
const TERMINAL_OUTPUT_CHARS = 32_000;
const TERMINAL_THREADS = 100;

/**
 * What each thread's commands printed, as they run: the last twenty commands of each of the last hundred
 * threads to run one, with the end of their output, kept in memory for the person to watch. `version`
 * counts every change to a thread's terminal, so a reader that has seen it gets no copy again.
 */
export class Terminals {
	readonly #threads = new Map<string, { version: number; next: number; commands: TerminalCommand[] }>();
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	/** A command the thread starts: `write` adds to what it printed, `end` says how it ended. */
	start(thread: string, command: string, cwd: string, callId?: string): { write(text: string): void; end(result: Pick<ExecResult, "exitCode" | "signal" | "timedOut">): void } {
		let terminal = this.#threads.get(thread);
		this.#threads.delete(thread);
		terminal ??= { version: 0, next: 1, commands: [] };
		this.#threads.set(thread, terminal);
		while (this.#threads.size > TERMINAL_THREADS) this.#threads.delete(this.#threads.keys().next().value!);
		const entry: TerminalCommand = { id: terminal.next++, ...(callId ? { callId } : {}), command, cwd, startedAt: this.#now(), endedAt: null, exitCode: null, signal: null, timedOut: false, output: "" };
		terminal.commands.push(entry);
		if (terminal.commands.length > TERMINAL_COMMANDS) terminal.commands.shift();
		terminal.version++;
		const live = terminal;
		return {
			write: (text) => {
				if (!text) return;
				entry.output += text;
				if (entry.output.length > TERMINAL_OUTPUT_CHARS) {
					entry.output = entry.output.slice(-TERMINAL_OUTPUT_CHARS);
					entry.truncated = true;
				}
				live.version++;
			},
			end: (result) => {
				entry.endedAt = this.#now();
				entry.exitCode = result.exitCode;
				entry.signal = result.signal;
				entry.timedOut = result.timedOut;
				live.version++;
			},
		};
	}

	/** The thread's commands, oldest first, or only its version when that is `seen`. */
	read(thread: string, seen?: number): { version: number; commands?: TerminalCommand[] } {
		const terminal = this.#threads.get(thread);
		if (!terminal) return { version: 0, commands: [] };
		return seen === terminal.version ? { version: terminal.version } : { version: terminal.version, commands: terminal.commands };
	}
}

/** What points a program at the primary display. */
const DISPLAY_VARIABLES = ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS"] as const;

/** Safe user-session environment variables allowed into agent-spawned children on macOS (`darwin`). */
const DARWIN_SPAWN_ENV_ALLOWLIST = [
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"PATH",
	"TMPDIR",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"LC_MESSAGES",
	"TERM",
	"COLORTERM",
	"NO_COLOR",
	"TZ",
	"SSH_AUTH_SOCK",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"EDITOR",
	"VISUAL",
	"PAGER",
	"__CF_USER_TEXT_ENCODING",
] as const;

/** Outpost-internal and credential-adjacent variables never exposed to agent-spawned children on macOS. */
const DARWIN_BLOCKED_ENV_KEYS = new Set<string>([
	"PIM_COMPUTER_TOKEN",
	"PIM_COMPUTER_TOKEN_FILE",
	"PIM_MACOS_HELPER_BIN",
	"PIM_OUTPOST_IPC_SOCKET",
	"PIM_KEYCHAIN_ACCOUNT",
	"PIM_OUTPOST_HEADLESS",
	"PIM_URL",
	"PIM_COMPUTER_ROOT",
	"PIM_BROWSER_DATA_DIR",
	"PIM_CHROME",
	"PIM_SPACESD_URL",
	"PIM_SPACESD_TOKEN_FILE",
	"DISPLAYD_URL",
	"DISPLAYD_TOKEN",
	"DISPLAYD_TOKEN_FILE",
]);

/**
 * Resolves an explicit POSIX shell (`/bin/bash` when present, otherwise `/bin/sh`) for executing
 * agent commands and background app scripts. Never reads `$SHELL`, because non-POSIX login shells
 * such as `fish` reject the POSIX control prelude (`PIM_CLI_SHELL`) and standard shell syntax.
 */
export function resolvePosixShell(): string {
	return existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
}

/**
 * Builds the environment for an agent-spawned shell, background app process, or browser.
 * On macOS (`darwin`), starts from an explicit allowlist and strips every outpost-internal or
 * credential-adjacent variable (`PIM_MACOS_HELPER_BIN`, `PIM_OUTPOST_IPC_SOCKET`, `PIM_COMPUTER_TOKEN`, etc.).
 * On PimOS, strips `PIM_COMPUTER_TOKEN` and `PIM_COMPUTER_TOKEN_FILE`.
 * On Linux host computers, preserves existing inheritance (including `PIM_COMPUTER_TOKEN` for `pim-deploy`).
 */
export function buildSpawnEnv(
	sourceEnv: NodeJS.ProcessEnv = process.env,
	options: {
		readonly platform?: NodeJS.Platform;
		readonly extra?: Record<string, string | undefined>;
		readonly unset?: readonly string[];
	} = {},
): NodeJS.ProcessEnv {
	const platform = options.platform ?? process.platform;
	if (platform === "darwin") {
		const out: NodeJS.ProcessEnv = {};
		for (const key of DARWIN_SPAWN_ENV_ALLOWLIST) {
			const value = sourceEnv[key];
			if (typeof value === "string") out[key] = value;
		}
		out.PATH ??= "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
		for (const name of options.unset ?? []) delete out[name];
		if (options.extra) {
			for (const [key, value] of Object.entries(options.extra)) {
				if (DARWIN_BLOCKED_ENV_KEYS.has(key)) continue;
				if (typeof value === "string") out[key] = value;
			}
		}
		return out;
	}
	const base: NodeJS.ProcessEnv = { ...sourceEnv };
	if (sourceEnv.PIM_COMPUTER_BACKEND === "pimos") {
		delete base.PIM_COMPUTER_TOKEN;
		delete base.PIM_COMPUTER_TOKEN_FILE;
	}
	for (const name of options.unset ?? []) delete base[name];
	if (options.extra) {
		for (const [key, value] of Object.entries(options.extra)) {
			if (typeof value === "string") base[key] = value;
		}
	}
	return base;
}

/** Process group IDs of currently running `runCommand` shell executions so shutdown/exit never orphans children. */
const activeExecPgids = new Set<number>();

/** Kills an entire POSIX process group: SIGTERM immediately, escalating to SIGKILL after `graceMs` if any member survives. */
export function killProcessGroup(
	pgid: number,
	graceMs = 300,
	fallbackKill?: (signal: NodeJS.Signals) => void,
): void {
	if (!Number.isInteger(pgid) || pgid <= 0) return;
	try {
		process.kill(-pgid, "SIGTERM");
	} catch {
		try {
			fallbackKill?.("SIGTERM");
		} catch {}
	}
	if (!groupAlive(pgid)) {
		activeExecPgids.delete(pgid);
		return;
	}
	const timer = setTimeout(() => {
		if (groupAlive(pgid)) {
			try {
				process.kill(-pgid, "SIGKILL");
			} catch {
				try {
					fallbackKill?.("SIGKILL");
				} catch {}
			}
		}
		activeExecPgids.delete(pgid);
	}, graceMs);
	timer.unref();
}

/** Kills all active `runCommand` process groups immediately (SIGTERM then SIGKILL, or SIGKILL synchronously on exit). */
export function killAllActiveExecs(graceMs = 300): void {
	const pgids = [...activeExecPgids];
	if (graceMs <= 0) {
		for (const pgid of pgids) {
			try {
				process.kill(-pgid, "SIGKILL");
			} catch {}
			activeExecPgids.delete(pgid);
		}
		return;
	}
	for (const pgid of pgids) {
		killProcessGroup(pgid, graceMs);
	}
}

/** Runs a command in an explicit POSIX shell, in its own process group/session, killing the whole group on timeout, abort, cancel, or shutdown. `$PIM_WORKSPACE` is the root. */
export async function runCommand(
	{ command, timeoutMs = 120_000, maxBytes = 64_000, env, unset, onOutput, agent, signal, taskId, killGraceMs = 300 }: ExecArgs,
	cwd: string,
	root: string,
	control?: OutpostControl,
	platform: NodeJS.Platform = process.platform,
): Promise<ExecResult> {
	const { spawn } = await import("node:child_process");
	const { StringDecoder } = await import("node:string_decoder");
	const shell = resolvePosixShell();
	const childEnv = buildSpawnEnv(process.env, { platform, extra: { ...env, PIM_WORKSPACE: root }, unset });
	const child = spawn(shell, ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: childEnv });
	const pgid = child.pid;
	if (pgid) activeExecPgids.add(pgid);

	let ownedTaskId: string | undefined;
	const localAbort = new AbortController();
	let alreadyCancelled = signal?.aborted === true;

	if (control && pgid) {
		if (taskId) {
			if (!control.attachTaskPgid(taskId, pgid)) {
				alreadyCancelled = true;
			}
		} else {
			ownedTaskId = `exec-${randomUUID()}`;
			control.registerTask({
				taskId: ownedTaskId,
				capability: "exec",
				description: command.slice(0, 120),
				...(agent ? { agent } : {}),
				pgid,
				abort: localAbort,
				startedAt: Date.now(),
			});
		}
	}

	const stdout = new Output(maxBytes);
	const stderr = new Output(maxBytes);
	// A decoder for each stream, so a character split across chunks is shown whole.
	const decoders = [new StringDecoder("utf8"), new StringDecoder("utf8")];
	child.stdout!.on("data", (chunk: Buffer) => (stdout.add(chunk), onOutput?.(decoders[0]!.write(chunk))));
	child.stderr!.on("data", (chunk: Buffer) => (stderr.add(chunk), onOutput?.(decoders[1]!.write(chunk))));

	let timedOut = false;
	let killingGroup = false;
	const terminateGroup = () => {
		if (killingGroup) return;
		killingGroup = true;
		clearTimeout(timer);
		if (pgid) {
			killProcessGroup(pgid, killGraceMs, (sig) => child.kill(sig));
		} else {
			try {
				child.kill("SIGTERM");
			} catch {}
		}
	};

	const timer = setTimeout(() => {
		timedOut = true;
		killingGroup = true;
		try {
			if (pgid) process.kill(-pgid, "SIGKILL");
			else child.kill("SIGKILL");
		} catch {
			try {
				child.kill("SIGKILL");
			} catch {}
		}
	}, timeoutMs);

	const onAbort = () => terminateGroup();
	signal?.addEventListener("abort", onAbort, { once: true });
	localAbort.signal.addEventListener("abort", onAbort, { once: true });
	if (alreadyCancelled) terminateGroup();

	return new Promise((resolve) => {
		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			localAbort.signal.removeEventListener("abort", onAbort);
			if (ownedTaskId) control?.clearTask(ownedTaskId);
			if (pgid && !killingGroup) activeExecPgids.delete(pgid);
			else if (pgid && !groupAlive(pgid)) activeExecPgids.delete(pgid);
		};
		child.on("error", (error) => {
			cleanup();
			resolve({ exitCode: null, signal: null, stdout: "", stderr: error.message, timedOut: false, truncated: false });
		});
		child.on("close", (exitCode, exitSignal) => {
			cleanup();
			resolve({ exitCode, signal: exitSignal, stdout: stdout.text(), stderr: stderr.text(), timedOut, truncated: stdout.dropped || stderr.dropped });
		});
	});
}

/** What an app's backend is started with. */
export type AppSpec = {
	readonly id: string;
	/** The real path of the release folder, where the backend runs. */
	readonly cwd: string;
	readonly command: string;
	readonly install?: string;
	readonly port: number;
	/** The real path of the folder the app keeps its data in. */
	readonly data: string;
	readonly env: Readonly<Record<string, string>>;
	/** The real path of the root, as `$PIM_WORKSPACE`. */
	readonly root: string;
};

export type AppState = "starting" | "running" | "crashed" | "failed" | "stopped";

/** Timings of the supervisor, in milliseconds; tests shorten them. */
export type AppsOptions = {
	/** The wait before the first restart; each next one doubles it. */
	backoffMs?: number;
	/** The longest wait before a restart. */
	maxBackoffMs?: number;
	/** How long a run must last to count as a good one, which resets the restarts it's owed. */
	stableMs?: number;
	/** How long a backend has to start listening. */
	readyMs?: number;
	/** How often it's tried while it starts. */
	pollMs?: number;
	/** How long a stopped backend has to end before its process group is killed outright. */
	killMs?: number;
};

type AppRun = { readonly pid: number | undefined; readonly child: ChildProcess; exited: boolean };

type App = {
	readonly spec: AppSpec;
	state: AppState;
	since: number;
	restarts: number;
	/** Restarts in a row after runs shorter than `stableMs`. */
	failures: number;
	startedAt: number;
	run: AppRun | undefined;
	timer: ReturnType<typeof setTimeout> | undefined;
	log: Buffer;
};

const APP_LOG_BYTES = 256 * 1024;
const APP_MAX_RESTARTS = 8;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Whether any process is left in a process group. */
function groupAlive(pid: number): boolean {
	try {
		process.kill(-pid, 0);
		return true;
	} catch {
		return false;
	}
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
	if (pid === undefined) return;
	try {
		process.kill(-pid, signal);
	} catch {}
}

/**
 * The backends of apps that run on this computer: started in a login shell
 * of their own process group, restarted with growing waits when they die,
 * and kept running when the space disconnects, since they belong to this
 * process and not to a connection.
 */
export class Apps {
	readonly #apps = new Map<string, App>();
	readonly #options: Required<AppsOptions>;

	constructor(options: AppsOptions = {}) {
		this.#options = { backoffMs: 1_000, maxBackoffMs: 60_000, stableMs: 30_000, readyMs: 30_000, pollMs: 200, killMs: 5_000, ...options };
	}

	/** Installs and starts the app, stopping one of the same id first, and answers once it listens. */
	async start(spec: AppSpec): Promise<{ state: "running"; pid: number | undefined }> {
		await this.stop(spec.id);
		if (spec.install) {
			const result = await runCommand({ command: spec.install, timeoutMs: 300_000 }, spec.cwd, spec.root);
			if (result.exitCode !== 0) {
				const why = result.timedOut ? "took more than 5 minutes" : `failed${result.exitCode === null ? "" : ` with exit code ${result.exitCode}`}`;
				throw new CallError(`The install command ${why}:\n${result.stdout}${result.stderr}`, "EINSTALL");
			}
		}
		const app: App = { spec, state: "starting", since: Date.now(), restarts: 0, failures: 0, startedAt: Date.now(), run: undefined, timer: undefined, log: Buffer.alloc(0) };
		this.#apps.set(spec.id, app);
		try {
			await this.#launch(app);
		} catch (error) {
			await this.#end(app.run);
			if (app.state === "starting") {
				app.run = undefined;
				this.#set(app, "failed");
			}
			throw error;
		}
		return { state: "running", pid: app.run?.pid };
	}

	/** Ends the app's process group, and any restart it was owed. */
	async stop(id: string): Promise<void> {
		const app = this.#apps.get(id);
		if (!app) return;
		clearTimeout(app.timer);
		app.timer = undefined;
		const run = app.run;
		app.run = undefined;
		this.#set(app, "stopped");
		await this.#end(run);
	}

	/** Ends every app, as this process does. */
	async stopAll(): Promise<void> {
		await Promise.all([...this.#apps.keys()].map((id) => this.stop(id)));
	}

	/** Kills every process group at once, for a process that is exiting and can't wait. */
	killAll(): void {
		for (const app of this.#apps.values()) {
			clearTimeout(app.timer);
			app.state = "stopped";
			killGroup(app.run?.pid, "SIGKILL");
		}
	}

	status(id?: string): { id: string; state: AppState; pid: number | null; restarts: number; since: number; port: number }[] {
		const apps = id === undefined ? [...this.#apps.entries()] : this.#apps.has(id) ? [[id, this.#apps.get(id)!] as const] : [];
		return apps.map(([id, app]) => ({ id, state: app.state, pid: app.run?.pid ?? null, restarts: app.restarts, since: app.since, port: app.spec.port }));
	}

	get(id: string): { state: AppState; port: number } | undefined {
		const app = this.#apps.get(id);
		return app && { state: app.state, port: app.spec.port };
	}

	logs(id: string, bytes: number): string | undefined {
		return this.#apps.get(id)?.log.subarray(-bytes).toString("utf8");
	}

	#set(app: App, state: AppState): void {
		app.state = state;
		app.since = Date.now();
	}

	/** Starts the process and waits until it accepts connections; a failure says what it printed. */
	async #launch(app: App): Promise<void> {
		const { spawn } = await import("node:child_process");
		const { spec } = app;
		const shell = resolvePosixShell();
		const env = buildSpawnEnv(process.env, {
			extra: { PIM_WORKSPACE: spec.root, ...spec.env, PORT: String(spec.port), PIM_APP_ID: spec.id, PIM_APP_DATA: spec.data },
		});
		const child = spawn(shell, ["-c", spec.command], { cwd: spec.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env });
		const run: AppRun = { pid: child.pid, child, exited: false };
		app.run = run;
		app.startedAt = Date.now();
		this.#set(app, "starting");
		const add = (chunk: Buffer) => {
			app.log = Buffer.concat([app.log, chunk]).subarray(-APP_LOG_BYTES);
		};
		child.stdout!.on("data", add);
		child.stderr!.on("data", add);
		const ended = () => {
			if (run.exited) return;
			run.exited = true;
			// A backend that dies while it runs is restarted; one that dies as it starts is the start's to report.
			if (app.run === run && app.state === "running") this.#crashed(app);
		};
		child.on("error", (error) => {
			add(Buffer.from(`${error.message}\n`));
			ended();
		});
		child.on("exit", ended);
		const deadline = Date.now() + this.#options.readyMs;
		while (!(await this.#listening(spec.port))) {
			if (app.run !== run || app.state !== "starting") throw new CallError("The app was stopped as it started.", "ECANCELED");
			const tail = () => app.log.subarray(-2_000).toString("utf8");
			if (run.exited) {
				await sleep(50);
				throw new CallError(`The app exited as it started:\n${tail()}`, "ESTART");
			}
			if (Date.now() >= deadline) throw new CallError(`The app didn't listen on port ${spec.port} within ${this.#options.readyMs / 1000} s:\n${tail()}`, "ESTART");
			await sleep(this.#options.pollMs);
		}
		if (app.run !== run || app.state !== "starting") throw new CallError("The app was stopped as it started.", "ECANCELED");
		this.#set(app, "running");
	}

	async #listening(port: number): Promise<boolean> {
		const net = await import("node:net");
		return new Promise((resolve) => {
			const socket = net.connect({ host: "127.0.0.1", port });
			socket.setTimeout(1_000);
			const done = (listening: boolean) => {
				socket.destroy();
				resolve(listening);
			};
			socket.on("connect", () => done(true));
			socket.on("error", () => done(false));
			socket.on("timeout", () => done(false));
		});
	}

	/** Marks a backend that died on its own, and restarts it after a wait that doubles, or gives up. */
	#crashed(app: App): void {
		killGroup(app.run?.pid, "SIGKILL");
		app.run = undefined;
		if (Date.now() - app.startedAt >= this.#options.stableMs) app.failures = 0;
		app.failures++;
		if (app.failures > APP_MAX_RESTARTS) {
			this.#set(app, "failed");
			return;
		}
		this.#set(app, "crashed");
		const wait = Math.min(this.#options.backoffMs * 2 ** (app.failures - 1), this.#options.maxBackoffMs);
		app.timer = setTimeout(() => {
			app.timer = undefined;
			app.restarts++;
			this.#launch(app).catch(async () => {
				// One that stopped meanwhile has no one waiting for it; one that failed to start counts as a short run.
				if (app.state !== "starting") return;
				await this.#end(app.run);
				this.#crashed(app);
			});
		}, wait);
	}

	/** Asks a process group to end, and kills what is left of it after `killMs`. */
	async #end(run: AppRun | undefined): Promise<void> {
		if (!run?.pid) return;
		killGroup(run.pid, "SIGTERM");
		for (const deadline = Date.now() + this.#options.killMs; groupAlive(run.pid) && Date.now() < deadline; ) await sleep(25);
		killGroup(run.pid, "SIGKILL");
	}
}

const APP_ID = /^[0-9a-f-]{8,64}$/i;
const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer", "host"]);
const MAX_APP_REQUEST = 1_048_576;
const MAX_APP_RESPONSE = 4_194_304;

/** The calls about apps: starting and stopping their backends, reading them, and relaying a request to one. */
async function appCall(machine: Machine, op: string, args: Args): Promise<unknown> {
	const apps = machine.apps;
	if (!apps) throw new CallError("This computer doesn't run apps: update pim-computer.", "ENOSYS");
	if (op === "app_status" && args.id === undefined ? false : typeof args.id !== "string" || !APP_ID.test(args.id)) {
		throw new CallError("id must be an app's id", "EINVAL");
	}
	const id = args.id as string;
	switch (op) {
		case "app_start": {
			const { port, command } = args;
			if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) throw new CallError("port must be an integer from 1024 to 65535", "EINVAL");
			if (typeof command !== "string" || command.trim() === "") throw new CallError("command must be a shell command", "EINVAL");
			if (args.install !== undefined && (typeof args.install !== "string" || args.install.trim() === "")) throw new CallError("install must be a shell command", "EINVAL");
			if (args.env !== undefined && (typeof args.env !== "object" || args.env === null || Array.isArray(args.env))) throw new CallError("env must be an object of strings", "EINVAL");
			const env: Record<string, string> = {};
			for (const [name, value] of Object.entries(args.env ?? {})) {
				if (typeof value !== "string") throw new CallError(`env.${name} must be a string`, "EINVAL");
				env[name] = value;
			}
			const cwd = await local(machine, args.dir);
			if (!(await fs.stat(cwd).catch(() => null))?.isDirectory()) throw new CallError(`${String(args.dir)} is not a folder`, "ENOENT");
			const data = await local(machine, args.data ?? `${WORKSPACE}/.pim/apps/${id}/data`);
			await fs.mkdir(data, { recursive: true });
			return await apps.start({ id, cwd, command, ...(args.install ? { install: args.install as string } : {}), port, data, env, root: machine.root });
		}
		case "app_stop":
			await apps.stop(id);
			return { state: "stopped" };
		case "app_status":
			return { apps: apps.status(args.id as string | undefined) };
		case "app_logs": {
			const bytes = args.bytes === undefined ? 16_000 : Math.min(Number(args.bytes), 64_000);
			if (!(bytes >= 1)) throw new CallError("bytes must be a positive number", "EINVAL");
			const text = apps.logs(id, Math.floor(bytes));
			if (text === undefined) throw new CallError(`No app ${id} is known here.`, "ENOENT");
			return { text };
		}
		case "app_http":
			return relay(apps, id, args);
		default:
			throw new CallError(`This computer doesn't know the call ${op}. Update pim-computer.`, "ENOSYS");
	}
}

/** Sends one request to a running app's backend on this computer's loopback, and answers with its response as it came. */
async function relay(apps: Apps, id: string, args: Args): Promise<unknown> {
	const app = apps.get(id);
	if (!app) throw new CallError(`No app ${id} is known here.`, "ENOTRUNNING");
	if (app.state !== "running") throw new CallError(`App ${id} is ${app.state}, not running.`, "ENOTRUNNING");
	const { method, path: target, headers, body } = args;
	if (typeof method !== "string" || !/^[A-Z]+$/.test(method)) throw new CallError("method must be an uppercase HTTP method", "EINVAL");
	if (typeof target !== "string" || !target.startsWith("/") || target.length > 8_192 || /[\s\0]/.test(target)) throw new CallError("path must start with / and be at most 8 KB", "EINVAL");
	if (!Array.isArray(headers) || headers.some((pair) => !Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string")) {
		throw new CallError("headers must be an array of [name, value] pairs of strings", "EINVAL");
	}
	if (body !== undefined && typeof body !== "string") throw new CallError("body must be base64", "EINVAL");
	if ((body?.length ?? 0) > Math.ceil(MAX_APP_REQUEST / 3) * 4) throw new CallError("body is more than 1 MiB", "EFBIG");
	const payload = body === undefined ? undefined : Buffer.from(body, "base64");
	if (payload && payload.length > MAX_APP_REQUEST) throw new CallError("body is more than 1 MiB", "EFBIG");
	const sent: [string, string][] = [["host", `127.0.0.1:${app.port}`]];
	for (const [name, value] of headers as [string, string][]) {
		const lower = name.toLowerCase();
		if (!HOP_BY_HOP.has(lower) && !lower.startsWith("proxy-")) sent.push([name, value]);
	}
	if (payload) sent.push(["content-length", String(payload.length)]);
	const http = await import("node:http");
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => request.destroy(new CallError("The app didn't answer within 60 seconds.", "ETIMEDOUT")), 60_000);
		const fail = (error: Error) => {
			clearTimeout(timer);
			const code = (error as { code?: string }).code;
			if (error instanceof CallError) reject(error);
			else if (code === "ECONNREFUSED") reject(new CallError(`App ${id} refused the connection on port ${app.port}: it should listen on 127.0.0.1.`, "ECONNREFUSED"));
			else reject(new CallError(error.message, code === "ERR_INVALID_CHAR" || code === "ERR_INVALID_HTTP_TOKEN" ? "EINVAL" : code));
		};
		let request: import("node:http").ClientRequest;
		try {
			// No agent, so no connection outlives its request; headers go as the list gives them, so duplicates stay.
			request = http.request({ host: "127.0.0.1", port: app.port, method, path: target, agent: false, setHost: false, headers: sent.flat() as unknown as Record<string, string> });
		} catch (error) {
			return fail(error as Error);
		}
		request.on("error", fail);
		request.on("response", (response) => {
			const chunks: Buffer[] = [];
			let size = 0;
			response.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > MAX_APP_RESPONSE) request.destroy(new CallError("The app's response is more than 4 MiB.", "EFBIG"));
				else chunks.push(chunk);
			});
			response.on("error", fail);
			response.on("aborted", () => fail(new CallError("The app closed the connection mid-response.", "ECONNRESET")));
			response.on("end", () => {
				clearTimeout(timer);
				const pairs: [string, string][] = [];
				for (let i = 0; i < response.rawHeaders.length; i += 2) pairs.push([response.rawHeaders[i]!, response.rawHeaders[i + 1]!]);
				resolve({ status: response.statusCode, headers: pairs, body: Buffer.concat(chunks).toString("base64") });
			});
		});
		request.end(payload);
	});
}

/** How long the browser runs with nobody connected to it before it quits; its profile stays. */
const BROWSER_IDLE_MS = 30 * 60_000;

/** Chrome or Chromium on this computer, where it's in the usual places or on the PATH. */
async function findChrome(): Promise<string | undefined> {
	const os = await import("node:os");
	const candidates =
		process.platform === "darwin"
			? [
					"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
					path.join(os.homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
					"/Applications/Chromium.app/Contents/MacOS/Chromium",
					path.join(os.homedir(), "Applications/Chromium.app/Contents/MacOS/Chromium"),
					"/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
				]
			: (process.env.PATH ?? "")
					.split(path.delimiter)
					.filter(Boolean)
					.flatMap((folder) => ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "chrome"].map((name) => path.join(folder, name)));
	for (const candidate of candidates) {
		try {
			await fs.access(candidate, fs.constants.X_OK);
			return candidate;
		} catch {}
	}
	return undefined;
}

/**
 * Chrome keeps the cookies of sign-ins that last only "for the session"
 * when it restores the last session on starting, so it's set to; and a
 * browser that was ended without quitting starts as if it had quit.
 */
async function keepSessions(profile: string): Promise<void> {
	const file = path.join(profile, "Default", "Preferences");
	let preferences: { session?: Record<string, unknown>; profile?: Record<string, unknown> } = {};
	try {
		preferences = JSON.parse(await fs.readFile(file, "utf8"));
	} catch {}
	preferences.session = { ...preferences.session, restore_on_startup: 1 };
	preferences.profile = { ...preferences.profile, exit_type: "Normal", exited_cleanly: true };
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, JSON.stringify(preferences));
}

/** Launch flags shared by the paired TCP browser and the managed pipe browser. */
export function chromiumLaunchOptions(
	profile: string,
	headful: boolean,
	pipe = process.env.PIM_BROWSER_TRANSPORT === "pipe",
	proxy = process.env.PIM_BROWSER_PROXY_SERVER,
	loopback = process.env.PIM_BROWSER_LOOPBACK === "direct",
): string[] {
	return [
		pipe ? "--remote-debugging-pipe" : "--remote-debugging-port=0",
		"--disable-blink-features=AutomationControlled",
		"--user-data-dir=" + profile,
		"--no-first-run",
		"--no-default-browser-check",
		"--password-store=basic",
		"--use-mock-keychain",
		"--disable-dev-shm-usage",
		"--window-size=1280,800",
		...(headful ? [] : ["--headless=new"]),
		...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
		...(proxy ? ["--proxy-server=" + proxy, ...(loopback ? [] : ["--proxy-bypass-list=<-loopback>"]), "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] : []),
	];
}

export async function prepareBrowserProfile(profile: string): Promise<void> {
	await fs.mkdir(profile, { recursive: true, mode: 0o700 });
	await fs.chmod(profile, 0o700);
}

/** Pipe CDP uses null-delimited JSON on Chrome's fd 3 and 4, with ids isolated for each relay connection. */
export function pipeBrowser(executable: string, profile: string, headful: boolean, restore: boolean): BrowserHost {
	let child: import("node:child_process").ChildProcess | undefined;
	let starting: Promise<void> | undefined;
	let next = 0;
	const peers = new Set<{ message(data: string): void; closed(): void }>();
	const pending = new Map<number, { peer: { message(data: string): void }; id: number }>();
	const start = async () => {
		await prepareBrowserProfile(profile);
		if (restore) await keepSessions(profile);
		const { spawn } = await import("node:child_process");
		const browserEnv = process.platform === "darwin" ? buildSpawnEnv(process.env) : process.env;
		const proc = spawn(executable, chromiumLaunchOptions(profile, headful, true), { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], env: browserEnv });
		child = proc;
		let buffer = "";
		const decoder = new StringDecoder("utf8");
		proc.stdio[4]!.on("data", (chunk: Buffer) => {
			buffer += decoder.write(chunk);
			let end: number;
			while ((end = buffer.indexOf("\0")) !== -1) {
				const raw = buffer.slice(0, end);
				buffer = buffer.slice(end + 1);
				if (!raw) continue;
				const message = JSON.parse(raw);
				if (message.id !== undefined) {
					const reply = pending.get(message.id);
					pending.delete(message.id);
					if (reply) reply.peer.message(JSON.stringify({ ...message, id: reply.id }));
				} else for (const peer of peers) peer.message(raw);
			}
		});
		const closed = () => {
			if (child === proc) child = undefined;
			pending.clear();
			for (const peer of peers) peer.closed();
			peers.clear();
		};
		proc.once("exit", closed);
		proc.once("error", closed);
		proc.stdio[3]!.on("error", () => {});
		await new Promise<void>((resolve, reject) => {
			proc.once("spawn", resolve);
			proc.once("error", reject);
		});
	};
	return {
		running: async () => child !== undefined,
		stop: async () => {
			const proc = child;
			if (!proc) return;
			(proc.stdio[3] as import("node:stream").Writable).write(JSON.stringify({ id: ++next, method: "Browser.close" }) + "\0");
			await new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					proc.kill("SIGKILL");
					resolve();
				}, 5_000);
				proc.once("exit", () => {
					clearTimeout(timer);
					resolve();
				});
			});
		},
		async connect(message, closed) {
			if (!child)
				await (starting ??= start().finally(() => {
					starting = undefined;
				}));
			const peer = { message, closed };
			peers.add(peer);
			return {
				send(raw) {
					const message = JSON.parse(raw);
					if (message.id !== undefined) {
						const id = ++next;
						pending.set(id, { peer, id: message.id });
						message.id = id;
					}
					(child?.stdio[3] as import("node:stream").Writable | undefined)?.write(JSON.stringify(message) + "\0");
				},
				close() {
					peers.delete(peer);
					for (const [id, request] of pending) if (request.peer === peer) pending.delete(id);
					closed();
				},
			};
		},
	};
}

/**
 * The computer's own Chrome, with a profile of its own that keeps what's
 * signed in there between runs. It starts when the space first connects to
 * it, headless unless asked otherwise. Headless, it quits after
 * `BROWSER_IDLE_MS` with nobody connected; with its windows on a desktop,
 * where the person may be using it too, it stays open. A Chrome running
 * with the profile, left by an earlier run of this program or opened by
 * the person, is used as it is. Without `restore` it opens none of the
 * pages it had, as the agents' shared Chrome, whose windows are in contexts
 * that end with it.
 */
function localBrowser(executable: string, profile: string, headful: boolean, log: (line: string) => void, restore = true): BrowserHost {
	if (process.env.PIM_BROWSER_TRANSPORT === "pipe") return pipeBrowser(executable, profile, headful, restore);
	let child: import("node:child_process").ChildProcess | undefined;
	let starting: Promise<string> | undefined;
	let connections = 0;
	let idle: ReturnType<typeof setTimeout> | undefined;
	const portFile = path.join(profile, "DevToolsActivePort");

	/** The DevTools address of the browser running with the profile, or undefined when none is. */
	const running = async (): Promise<string | undefined> => {
		let lines: string[];
		try {
			lines = (await fs.readFile(portFile, "utf8")).split("\n");
		} catch {
			return undefined;
		}
		try {
			const response = await fetch(`http://127.0.0.1:${lines[0]}/json/version`, { signal: AbortSignal.timeout(2_000) });
			const { webSocketDebuggerUrl } = (await response.json()) as { webSocketDebuggerUrl: string };
			return webSocketDebuggerUrl;
		} catch {
			return undefined;
		}
	};

	const start = async (): Promise<string> => {
		const { spawn } = await import("node:child_process");
		await prepareBrowserProfile(profile);
		await fs.rm(portFile, { force: true });
		if (restore) await keepSessions(profile);
		const args = chromiumLaunchOptions(profile, headful);
		log(`Starting the browser: ${executable}`);
		const browserEnv = process.platform === "darwin" ? buildSpawnEnv(process.env) : process.env;
		const started = spawn(executable, args, { stdio: ["ignore", "ignore", "pipe"], env: browserEnv });
		child = started;
		let errors = "";
		started.stderr!.on("data", (chunk: Buffer) => {
			errors = (errors + chunk.toString("utf8")).slice(-2_000);
		});
		let exited = false;
		started.on("exit", () => {
			exited = true;
			if (child === started) child = undefined;
		});
		for (let waited = 0; waited < 30_000; waited += 100) {
			if (exited) throw new CallError(`The browser quit as it started: ${errors.trim() || "it said nothing"}`, "EBROWSER");
			const address = await running();
			if (address) return address;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		started.kill("SIGKILL");
		throw new CallError("The browser didn't start within 30 seconds.", "EBROWSER");
	};

	const stop = async () => {
		clearTimeout(idle);
		const address = await running();
		if (address) {
			// Asked to quit, it saves the profile, cookies and all, and goes; it's ended if it hasn't after a while.
			const socket = new WebSocket(address);
			socket.addEventListener("open", () => socket.send(JSON.stringify({ id: 1, method: "Browser.close" })));
			socket.addEventListener("error", () => {});
			for (let waited = 0; waited < 15_000 && (child ? child.exitCode === null && child.signalCode === null : (await running()) !== undefined); waited += 200) {
				await new Promise((resolve) => setTimeout(resolve, 200));
			}
		}
		child?.kill("SIGKILL");
		child = undefined;
		await fs.rm(portFile, { force: true });
	};

	return {
		running: async () => (await running()) !== undefined,
		stop,
		async connect(onMessage, onClose) {
			await prepareBrowserProfile(profile);
			clearTimeout(idle);
			const address = (await running()) ?? (await (starting ??= start().finally(() => (starting = undefined))));
			const socket = new WebSocket(address);
			await new Promise<void>((resolve, reject) => {
				socket.addEventListener("open", () => resolve(), { once: true });
				socket.addEventListener("error", () => reject(new CallError("Couldn't connect to the browser.", "EBROWSER")), { once: true });
			});
			connections++;
			let open = true;
			const closed = () => {
				if (!open) return;
				open = false;
				if (--connections === 0 && !headful) {
					clearTimeout(idle);
					idle = setTimeout(() => {
						log("Nobody has used the browser for a while, so it quits.");
						void stop();
					}, BROWSER_IDLE_MS);
				}
				onClose();
			};
			socket.addEventListener("message", (event) => onMessage(String(event.data)));
			socket.addEventListener("close", closed);
			return {
				send: (data) => {
					if (socket.readyState === WebSocket.OPEN) socket.send(data);
				},
				close: () => {
					socket.close();
					closed();
				},
			};
		},
	};
}

/** A protobuf field's key: its number and wire type. */
function protoKey(field: number, wire: number): number[] {
	return protoVarint(field * 8 + wire);
}

function protoVarint(value: number): number[] {
	const bytes = [];
	while (value > 127) {
		bytes.push((value % 128) | 128);
		value = Math.floor(value / 128);
	}
	bytes.push(value);
	return bytes;
}

/** A length-delimited field: a string or a message. */
function protoBytes(field: number, bytes: number[] | Uint8Array): number[] {
	return [...protoKey(field, 2), ...protoVarint(bytes.length), ...bytes];
}

/** The fields of a protobuf message that are strings or messages, by number; the last of each. */
function protoFields(message: Uint8Array): Map<number, Uint8Array> {
	const fields = new Map<number, Uint8Array>();
	let at = 0;
	const varint = () => {
		let value = 0;
		for (let scale = 1; ; scale *= 128) {
			const byte = message[at++];
			if (byte === undefined) throw new Error("A cut-off protobuf message");
			value += (byte & 127) * scale;
			if (byte < 128) return value;
		}
	};
	while (at < message.length) {
		const key = varint();
		const wire = key % 8;
		if (wire === 0) varint();
		else if (wire === 1) at += 8;
		else if (wire === 5) at += 4;
		else if (wire === 2) {
			const length = varint();
			fields.set(Math.floor(key / 8), message.subarray(at, at + length));
			at += length;
		} else throw new Error(`A protobuf wire type this doesn't read: ${wire}`);
	}
	return fields;
}

/** Calls a method of cua-spacesd over gRPC-Web, with a message already encoded; its answer, encoded. */
async function grpcWeb(base: string, token: string, method: string, message: number[]): Promise<Uint8Array> {
	const body = new Uint8Array(5 + message.length);
	new DataView(body.buffer).setUint32(1, message.length);
	body.set(message, 5);
	const response = await fetch(new URL(`/${method}`, base), {
		method: "POST",
		headers: { "content-type": "application/grpc-web+proto", "x-grpc-web": "1", authorization: `Bearer ${token}` },
		body,
		signal: AbortSignal.timeout(15_000),
	});
	const bytes = new Uint8Array(await response.arrayBuffer());
	let answer: Uint8Array | undefined;
	let trailers = response.headers.get("grpc-status") === null ? "" : `grpc-status:${response.headers.get("grpc-status")}\r\ngrpc-message:${response.headers.get("grpc-message") ?? ""}`;
	for (let at = 0; at + 5 <= bytes.length; ) {
		const length = new DataView(bytes.buffer, bytes.byteOffset + at + 1, 4).getUint32(0);
		const part = bytes.subarray(at + 5, at + 5 + length);
		if ((bytes[at]! & 0x80) !== 0) trailers = new TextDecoder().decode(part);
		else answer = part;
		at += 5 + length;
	}
	const status = /grpc-status:\s*(\d+)/.exec(trailers)?.[1];
	if (!response.ok || status !== "0" || !answer) {
		const why = decodeURIComponent(/grpc-message:\s*([^\r\n]*)/.exec(trailers)?.[1] ?? "") || `HTTP ${response.status}`;
		throw new CallError(`cua-spacesd refused ${method}: ${why}`, "ESPACESD");
	}
	return answer;
}

/** How many agents at a time may be signed in to a site, and the domains (with their subdomains) whose cookies are its sign-in. */
export type SiteLimit = { max: number; domains: string[] };

/** A computer's per-thread displays: calls a thread's driver tool on its own display, and finds the environment of the one it holds. */
export type DisplayHost = Pick<DisplayClient, "call" | "envOf"> & Partial<Pick<DisplayClient, "list" | "control" | "touchViewer" | "screenOf">>;

/** How often a stream of a thread's display tells displayd its person is watching. */
const VIEWER_TOUCH_MS = 30_000;

/** What the app lists of a display: who holds it, how it is, and for a queued thread, where it stands. */
export type DisplaySummary = {
	threadId: string;
	state: string;
	control: "agent" | "user";
	idleSec: number;
	position?: number;
	estimatedWaitSec?: number;
};

/** The space id displayd records its leases under: one computer serves one person. */
const SPACE = "pim-computer";
const NO_DISPLAY = "no display allocated: displayd is not reachable on this computer";

/** The tools that act with the keyboard or pointer, which a display's driver only delivers in the foreground. */
const INPUT_TOOLS = new Set(["click", "double_click", "right_click", "type_text", "press_key", "hotkey", "set_value", "scroll", "drag"]);

/** The text of a retryable error for a thread still waiting in displayd's queue for a display. */
function queuedMessage(lease: Lease): string {
	const holders = Array.isArray(lease.holders) ? (lease.holders as { threadId: string; idleSec: number; state: string }[]) : [];
	const place = typeof lease.position === "number" ? `position ${lease.position} in the queue` : "in the queue";
	const wait = typeof lease.estimatedWaitSec === "number" ? `, estimated wait ${lease.estimatedWaitSec} s` : "";
	const held = holders.length ? ` Displays are held by: ${holders.map((h) => `${h.threadId} (${h.state}, idle ${h.idleSec} s)`).join(", ")}.` : "";
	return `display_queued No display is free yet: ${place}${wait}.${held} Try again shortly.`;
}

type Lease = { state: string; id?: string; control?: string; env?: Record<string, string>; cdpPort?: number; driver?: { base: string; tokenFile: string }; [key: string]: unknown };

/** What a thread's lease gives, or the retryable text for why it isn't a display to use yet. */
export type Acquired = { lease: Lease & { driver: { base: string; tokenFile: string } } } | { error: string };

/**
 * displayd's per-thread displays (see ../displayd/README.md): a thread's
 * desktop calls go to the Cua Driver of the display it holds, which is
 * leased on first use and kept alive by each call. Never the primary
 * desktop's driver: a display that isn't active yet, or no displayd, is an
 * error the agent can retry.
 */
export class DisplayClient {
	readonly #url: string;
	readonly #token: () => Promise<string>;
	readonly #drivers = new Map<string, DriverHost>();
	readonly #makeDriver: (base: string, tokenFile: string) => DriverHost;
	readonly #screens = new Map<string, ScreenHost>();
	readonly #makeScreen: (base: string, tokenFile: string) => ScreenHost;
	/** Whether a display with a Wayland environment is streamed by wayland-media.ts (not where a test gives its own screens). */
	readonly #streamsWayland: boolean;

	constructor(options: { url?: string; token?: string; tokenFile?: string; driver?: (base: string, tokenFile: string) => DriverHost; screen?: (base: string, tokenFile: string) => ScreenHost } = {}) {
		this.#makeScreen = options.screen ?? spacesdScreen;
		this.#streamsWayland = options.screen === undefined;
		this.#url = options.url ?? "http://127.0.0.1:9900";
		// The token is made by the displayd installer, which may still be running when pim-computer starts: look for it on each request, in the system place and then the user's own.
		this.#token = async () => {
			if (options.token) return options.token;
			const files = options.tokenFile ? [options.tokenFile] : ["/etc/displayd/token", path.join((process.env.HOME ?? ""), ".displayd", "token")];
			let failure: unknown;
			for (const file of files) {
				try {
					return (await fs.readFile(file, "utf8")).trim();
				} catch (error) {
					failure = error;
				}
			}
			throw failure;
		};
		this.#makeDriver = options.driver ?? spacesdDriver;
	}

	async #request(method: string, path: string, body?: unknown, timeoutMs = 10_000): Promise<{ status: number; body: any }> {
		let response: Response;
		try {
			response = await fetch(new URL(path, this.#url), {
				method,
				headers: { authorization: `Bearer ${await this.#token()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch {
			throw new CallError(NO_DISPLAY, "ENODISPLAY");
		}
		return { status: response.status, body: await response.json().catch(() => ({})) };
	}

	/** Every lease displayd has, or none when it can't be asked. */
	async leases(): Promise<Lease[] | undefined> {
		try {
			const { status, body } = await this.#request("GET", "/displays");
			if (status !== 200) return undefined;
			return Array.isArray(body) ? body : Array.isArray(body?.displays) ? body.displays : [];
		} catch {
			return undefined;
		}
	}

	/** The displays in use and the threads queued for one, in queue order after the displays; gone and timed-out leases are left out, and so is the primary desktop, which the dialog shows on its own. */
	async list(): Promise<{ displays: DisplaySummary[]; queue: DisplaySummary[] }> {
		const leases = await this.leases();
		if (!leases) throw new CallError(NO_DISPLAY, "ENODISPLAY");
		const now = Date.now();
		const shown = leases
			.filter((lease) => lease.threadId !== PRIMARY_DISPLAY && ["queued", "starting", "active", "idle"].includes(lease.state))
			.map((lease): DisplaySummary => ({
				threadId: String(lease.threadId),
				state: lease.state,
				control: lease.control === "user" ? "user" : "agent",
				idleSec: lease.control === "user" ? 0 : Math.max(0, Math.floor((now - Number(lease.lastTouch ?? now)) / 1000)),
				...(typeof lease.position === "number" ? { position: lease.position } : {}),
				...(typeof lease.estimatedWaitSec === "number" ? { estimatedWaitSec: lease.estimatedWaitSec } : {}),
			}));
		return {
			displays: shown.filter((one) => one.state !== "queued"),
			queue: shown.filter((one) => one.state === "queued").sort((a, b) => (a.position ?? 0) - (b.position ?? 0)),
		};
	}

	/** The stream source of the display a thread holds now (active or idle); an unknown or queued one is an error, and none is leased. */
	async screenOf(thread: string): Promise<ScreenHost> {
		const leases = await this.leases();
		if (!leases) throw new CallError(NO_DISPLAY, "ENODISPLAY");
		const lease = leases.find((one) => one.threadId === thread && one.state !== "gone" && one.state !== "timeout" && one.state !== "reaping");
		if (!lease) throw new CallError(`No display is held by thread ${thread}.`, "ENODISPLAY");
		if (lease.state === "queued") throw new CallError(`The display of thread ${thread} is still queued.`, "ENODISPLAY");
		if ((lease.state !== "active" && lease.state !== "idle") || !lease.driver) throw new CallError(`The display of thread ${thread} is ${lease.state}, not ready to show yet.`, "ENODISPLAY");
		const key = `${lease.driver.base} ${lease.driver.tokenFile}`;
		// A Wayland display (displayd's DISPLAYD_BACKEND=wayland) has no cua-spacesd: it is streamed here, by a module that ships beside this program in the computer image.
		const wayland = this.#streamsWayland && lease.env?.WAYLAND_DISPLAY ? (await import("./wayland-media.ts")).waylandScreen : undefined;
		let screen = this.#screens.get(key);
		if (!screen) this.#screens.set(key, (screen = wayland ? wayland(lease.env!) : this.#makeScreen(lease.driver.base, lease.driver.tokenFile)));
		return screen;
	}

	/** Tells displayd the person is watching the thread's display, so it doesn't idle out. */
	async touchViewer(thread: string): Promise<void> {
		await this.#request("POST", "/touch", { threadId: thread, viewer: true });
	}

	/** Takes the thread's display over for the person (`user`, which pauses the agent's driver calls) or hands it back (`agent`). */
	async control(thread: string, mode: "user" | "agent"): Promise<{ control: "agent" | "user" }> {
		const { status, body } = await this.#request("POST", "/control", { threadId: thread, mode });
		if (status === 404) throw new CallError(`No display is held by thread ${thread}.`, "ENODISPLAY");
		if (status !== 200) throw new CallError(`displayd refused: HTTP ${status} ${JSON.stringify(body)}`, "ENODISPLAY");
		return { control: body?.lease?.control === "user" ? "user" : "agent" };
	}

	/** The sites whose sign-ins are limited to a number of agents at a time, with their domains, as displayd's sites.json sets them; undefined when displayd can't say. */
	async sites(): Promise<Record<string, SiteLimit> | undefined> {
		try {
			const { status, body } = await this.#request("GET", "/sites");
			return status === 200 && body?.sites && typeof body.sites === "object" ? body.sites : undefined;
		} catch {
			return undefined;
		}
	}

	/** The environment of the display the thread holds, if it does: it never leases one. */
	async envOf(thread: string): Promise<Record<string, string> | undefined> {
		const lease = (await this.leases())?.find((one) => one.threadId === thread && (one.state === "active" || one.state === "idle"));
		return lease?.env;
	}

	/** Keeps the thread's display alive; `browser` marks it as one with a browser, which displayd keeps longer. */
	async touch(thread: string, options: { browser?: boolean } = {}): Promise<void> {
		await this.#request("POST", "/touch", { threadId: thread, ...(options.browser ? { browser: true } : {}) }).catch(() => undefined);
	}

	/** Leases the thread a display, or the retryable reason it has none yet: queued, starting, or taken over by the person. */
	async acquire(thread: string): Promise<Acquired> {
		const acquired = await this.#request("POST", "/acquire", { threadId: thread, spaceId: SPACE, waitMs: 60_000 }, 70_000);
		const lease = (acquired.body?.lease ?? undefined) as Lease | undefined;
		if (!lease || (lease.state !== "active" && lease.state !== "idle") || !lease.driver) {
			const state = lease?.state ?? "unknown";
			if (lease && state === "queued") return { error: queuedMessage(lease) };
			const why = acquired.status >= 400 ? `HTTP ${acquired.status} ${JSON.stringify(acquired.body)}` : JSON.stringify({ state, ...(lease ? { lease: { ...lease, env: undefined } } : {}) });
			const label = state === "starting" ? "display_starting" : state === "timeout" ? "display_timeout" : state === "gone" ? "display_gone" : "display_unavailable";
			const hint = state === "timeout" ? "It waited too long in the queue; try again to queue afresh." : state === "gone" ? "Its display was taken for another thread; try again to queue for a new one." : "The display isn't ready yet; try again shortly.";
			return { error: `${label} ${why}. ${hint}` };
		}
		// A person has taken the display over: the agent's calls would fight them for it, so wait.
		if (lease.control === "user") {
			return { error: "display_user_controlled The person is using this display themselves right now. Wait and try again in a minute, or tell them you need the display." };
		}
		return { lease: lease as Lease & { driver: { base: string; tokenFile: string } } };
	}

	/** Calls one of Cua Driver's tools on the thread's display. */
	async call(thread: string, tool: string, args: Args): Promise<Awaited<ReturnType<DriverHost["call"]>>> {
		const acquired = await this.acquire(thread);
		if ("error" in acquired) return { content: [{ type: "text", text: acquired.error }], isError: true };
		const { lease } = acquired;
		await this.touch(thread);
		const key = `${lease.driver.base} ${lease.driver.tokenFile}`;
		let driver = this.#drivers.get(key);
		if (!driver) this.#drivers.set(key, (driver = this.#makeDriver(lease.driver.base, lease.driver.tokenFile)));
		// Focus is private to a display, and its driver refuses background delivery.
		const sent = INPUT_TOOLS.has(tool) && args.delivery_mode === undefined ? { ...args, delivery_mode: "foreground" } : args;
		return driver.call(tool, sent);
	}
}

/** The thread displayd holds the primary desktop of a PimOS computer under: the one the Computer dialog opens without choosing a display. */
export const PRIMARY_DISPLAY = "primary";

/**
 * The desktop of a computer with no cua-spacesd, as the person's primary desktop and the agents' own desktop tools: a display of displayd's under the thread `primary`, leased when it is
 * first opened or driven and kept alive while it is streamed. A person taking it over does not stop them watching it.
 */
export function primaryDesktop(displays: DisplayClient, thread = PRIMARY_DISPLAY): { screen: ScreenHost; driver: DriverHost } {
	const lease = async () => {
		const acquired = await displays.acquire(thread);
		if ("error" in acquired && !acquired.error.startsWith("display_user_controlled")) throw new CallError(acquired.error, "ENODISPLAY");
		return displays.screenOf(thread);
	};
	return {
		screen: {
			async open(onMessage, onClose) {
				const source = await lease();
				let keep: ReturnType<typeof setInterval> | undefined;
				const channel = await source.open(onMessage, () => {
					clearInterval(keep);
					onClose();
				});
				keep = setInterval(() => void displays.touchViewer(thread).catch(() => undefined), VIEWER_TOUCH_MS);
				return { send: (data) => channel.send(data), close: () => (clearInterval(keep), channel.close()) };
			},
			clipboard: async () => (await lease()).clipboard(),
		},
		driver: { call: (tool, args) => displays.call(thread, tool, args) },
	};
}

/** A DevTools connection as `AgentBrowsers` uses it: text in and out, as over a WebSocket. */
export type DevToolsSocket = {
	send(data: string): void;
	onMessage(listener: (data: string) => void): void;
	onClose(listener: () => void): void;
	close(): void;
};

/** A DevTools connection to one of this computer's browsers, opened through its `BrowserHost` (which starts it first when it isn't running). */
async function hostSocket(host: BrowserHost): Promise<DevToolsSocket> {
	const messages: ((data: string) => void)[] = [];
	const closes: (() => void)[] = [];
	const channel = await host.connect(
		(data) => messages.forEach((listener) => listener(data)),
		() => closes.forEach((listener) => listener()),
	);
	return { send: (data) => channel.send(data), onMessage: (listener) => void messages.push(listener), onClose: (listener) => void closes.push(listener), close: () => channel.close() };
}

type Cookie = Record<string, unknown>;

/** What the signed-in primary browser had at some moment. */
type Snapshot = { cookies: Cookie[]; takenAt: number };

/** The sentence an agent reads when its browser has no sign-ins to start with. */
export const SIGNED_OUT = "The primary browser has no saved sign-ins; ask the person to sign in on the Primary desktop in Computer; never ask for credentials in chat.";

/** The sites whose sign-ins only so many agents may use at a time, where displayd can't say (as where it doesn't run): the same as displayd's own default. */
export const DEFAULT_SITES: Record<string, SiteLimit> = { "linkedin.com": { max: 1, domains: ["linkedin.com", "licdn.com"] } };

/** How old a snapshot of the primary browser's sign-ins may be before a new browser takes a fresh one. */
const SNAPSHOT_MAX_AGE_MS = 5 * 60_000;
/** How often an agent's sign-ins are saved while it's connected; they're saved too when its last connection closes. */
const SAVE_EVERY_MS = 5 * 60_000;
/** How long an agent's browser stays open with nobody connected to it, before its context (and its windows) close; its sign-ins are saved. */
const AGENT_BROWSER_IDLE_MS = 20 * 60_000;

/** The folder name for an agent or thread: its id where that is a plain name, else a hash of it. */
export function threadFolder(thread: string): string {
	if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(thread)) return thread;
	return `${thread.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[._-]+/, "").slice(0, 40)}-${createHash("sha256").update(thread).digest("hex").slice(0, 12)}`;
}

/** A call on a browser's DevTools, with its answer. */
class Rpc {
	readonly #socket: DevToolsSocket;
	readonly #pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
	#next = 1;

	constructor(socket: DevToolsSocket) {
		this.#socket = socket;
		socket.onMessage((data) => {
			const message = JSON.parse(data) as { id?: number; sessionId?: string; result?: unknown; error?: { message?: string } };
			const pending = message.id === undefined ? undefined : this.#pending.get(message.id);
			if (!pending) return;
			this.#pending.delete(message.id!);
			if (message.error) pending.reject(new Error(message.error.message ?? "DevTools refused"));
			else pending.resolve(message.result ?? {});
		});
		socket.onClose(() => {
			for (const pending of this.#pending.values()) pending.reject(new Error("DevTools closed"));
			this.#pending.clear();
		});
	}

	call<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
		const id = this.#next++;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 15_000);
			this.#pending.set(id, {
				resolve: (value) => (clearTimeout(timer), resolve(value)),
				reject: (error) => (clearTimeout(timer), reject(error)),
			});
			this.#socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
		});
	}

	close(): void {
		this.#socket.close();
	}
}

/** What an agent's browser is: its context in the shared Chrome, and the connections to it. */
type AgentBrowser = {
	context: string;
	connections: number;
	syncedAt: number;
	/** The limited sites whose slot this agent holds, and those it was refused: their cookies were not copied. */
	claimed: Set<string>;
	withheld: Set<string>;
	saver?: ReturnType<typeof setInterval>;
	idle?: ReturnType<typeof setTimeout>;
};

export type AgentBrowsersOptions = {
	/** The one headless Chrome the agents share, each in a browser context of its own. */
	shared: BrowserHost;
	/** Where each agent's sign-ins are kept between runs: `~/.pim-computer/agents`. */
	root: string;
	/** The primary browser's profile, whose sign-ins are copied in, and the browser itself (started when it isn't running, to read them). */
	primaryProfile: string;
	primary: BrowserHost;
	/** The file listing the origins whose localStorage is copied too: `~/.displayd/storage-origins.json`. */
	storageOrigins: string;
	/** The limited sites, as displayd's sites.json sets them; undefined where displayd can't say, and the default applies. */
	sites: () => Promise<Record<string, SiteLimit> | undefined>;
	log: (line: string) => void;
	now?: () => number;
};

/**
 * Each agent's browser: a browser context of its own in one headless
 * Chrome that the agents share, so no agent needs a display to browse and
 * the computer runs one Chrome however many agents browse. A context is a
 * separate cookie jar and storage, so what one agent is signed in to is not
 * signed in for another; every chat of the agent shares it, each in a
 * window of its own. The agent's cookies are saved to
 * `<root>/<agent>/cookies.json` (only the person can read it) and restored
 * when its context is made again, after the Chrome quit or this program
 * restarted; the person's sign-ins in the primary browser are copied on
 * top, so theirs win. Sites limited to a number of agents at a time
 * (displayd's sites.json, or `DEFAULT_SITES`) are counted here: an agent
 * over the limit gets none of that site's cookies until another lets go.
 *
 * The connections pass through unread, but for three messages: a window or
 * a download setting the space asks for goes in the agent's context, and the
 * list of targets shows only that context's (a viewer, which names no agent,
 * sees only the windows its chat opened). Closing a chat's browser closes its
 * windows; an agent's context closes once it has no window left and nobody
 * connected, or after twenty minutes with nobody connected.
 */
export class AgentBrowsers {
	readonly #o: AgentBrowsersOptions;
	readonly #agents = new Map<string, AgentBrowser>();
	readonly #starting = new Map<string, Promise<{ browser: AgentBrowser; note?: string }>>();
	/** The agent each thread browses as, as the space last said. */
	readonly #threads = new Map<string, string>();
	/** The windows each thread opened. */
	readonly #windows = new Map<string, Set<string>>();
	/** The agents that hold a slot of each limited site. */
	readonly #holders = new Map<string, Set<string>>();
	#snapshot: Snapshot | undefined;

	constructor(options: AgentBrowsersOptions) {
		this.#o = options;
	}

	#now(): number {
		return (this.#o.now ?? Date.now)();
	}

	/** The agent a call is for: the one it names, else (for a viewer) the one its thread last browsed as. */
	#ownerOf(thread: string, agent?: string): string | undefined {
		return agent ?? this.#threads.get(thread);
	}

	/** Whether the agent's browser is running, without starting it. */
	async running(thread: string, agent?: string): Promise<boolean> {
		const owner = this.#ownerOf(thread, agent);
		if (owner === undefined || !this.#agents.has(owner)) return false;
		if (await this.#o.shared.running()) return true;
		this.#forgetAll();
		return false;
	}

	/**
	 * Opens a DevTools connection to the agent's browser for one of its threads, starting the shared Chrome and
	 * making the agent's context first when they aren't there. `agent` is undefined for a viewer of the thread's window.
	 */
	async connect(thread: string, agent: string | undefined, onMessage: (data: string) => void, onClose: () => void): Promise<BrowserChannel & { context: string; note?: string }> {
		const owner = this.#ownerOf(thread, agent);
		if (owner === undefined) throw new CallError("This chat has no browser open.", "EBROWSER");
		this.#threads.set(thread, owner);
		const { browser, note } = await this.#ensure(owner);
		const socket = await hostSocket(this.#o.shared).catch(() => {
			throw new CallError("Couldn't connect to the browser.", "EBROWSER");
		});
		browser.connections++;
		clearTimeout(browser.idle);
		browser.saver ??= setInterval(() => void this.#save(owner).catch(() => {}), SAVE_EVERY_MS);
		browser.saver.unref?.();
		let open = true;
		const closed = () => {
			if (!open) return;
			open = false;
			if (--browser.connections === 0 && this.#agents.get(owner) === browser) {
				clearInterval(browser.saver);
				browser.saver = undefined;
				void this.#save(owner).catch((error) => this.#o.log(`Couldn't save the sign-ins of agent ${owner}: ${(error as Error).message}`));
				browser.idle = setTimeout(() => {
					this.#o.log(`Nobody has used the browser of agent ${owner} for a while, so it closes.`);
					void this.#close(owner);
				}, AGENT_BROWSER_IDLE_MS);
				browser.idle.unref?.();
			}
			onClose();
		};
		// What the space asks for, kept to the agent's context; the list of targets it asks for, and the windows it opens, answered from it.
		// Keyed by session and id: the space may send these on a session it attached to the browser.
		const pending = new Map<string, "create" | "list">();
		const windows = this.#windows.get(thread) ?? this.#windows.set(thread, new Set()).get(thread)!;
		socket.onMessage((data) => {
			if (pending.size > 0) {
				const message = JSON.parse(data) as { id?: number; sessionId?: string; result?: { targetId?: string; targetInfos?: { targetId: string; browserContextId?: string }[] } };
				const key = `${message.sessionId ?? ""} ${message.id}`;
				const kind = message.id === undefined ? undefined : pending.get(key);
				if (kind) {
					pending.delete(key);
					if (kind === "create" && message.result?.targetId) windows.add(message.result.targetId);
					if (kind === "list" && message.result?.targetInfos) {
						const own = message.result.targetInfos.filter((target) => target.browserContextId === browser.context);
						for (const id of windows) if (!own.some((target) => target.targetId === id)) windows.delete(id);
						// A viewer sees the windows its chat opened, where it opened any.
						const shown = agent === undefined && windows.size > 0 ? own.filter((target) => windows.has(target.targetId)) : own;
						return onMessage(JSON.stringify({ ...message, result: { ...message.result, targetInfos: shown } }));
					}
				}
			}
			onMessage(data);
		});
		socket.onClose(closed);
		return {
			context: browser.context,
			...(note ? { note } : {}),
			send: (data) => {
				const message = JSON.parse(data) as { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string };
				if (message.id !== undefined) {
					const key = `${message.sessionId ?? ""} ${message.id}`;
					if (message.method === "Target.createTarget" || message.method === "Browser.setDownloadBehavior") {
						if (message.method === "Target.createTarget") pending.set(key, "create");
						return socket.send(JSON.stringify({ ...message, params: { ...message.params, browserContextId: browser.context } }));
					}
					if (message.method === "Target.getTargets") pending.set(key, "list");
				}
				socket.send(data);
			},
			close: () => {
				socket.close();
				closed();
			},
		};
	}

	/** The agent's context, made (with its sign-ins) when it has none, or its sign-ins brought up to date. */
	async #ensure(owner: string): Promise<{ browser: AgentBrowser; note?: string }> {
		const starting = this.#starting.get(owner);
		if (starting) return starting;
		const ensuring = (async () => {
			const rpc = new Rpc(await hostSocket(this.#o.shared));
			try {
				let browser = this.#agents.get(owner);
				// The shared Chrome quit (after a while unused) since: its contexts went with it.
				if (browser && !(await rpc.call<{ browserContextIds: string[] }>("Target.getBrowserContexts")).browserContextIds.includes(browser.context)) {
					this.#forgetAll();
					browser = undefined;
				}
				if (!browser) {
					const { browserContextId } = await rpc.call<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: false });
					browser = { context: browserContextId, connections: 0, syncedAt: this.#now(), claimed: new Set(), withheld: new Set() };
					// The agent's own sign-ins, and then the person's, go in before anyone drives the browser.
					const note = await this.#copySignIns(owner, browser, rpc, true, await this.#saved(owner));
					this.#agents.set(owner, browser);
					return { browser, ...(note ? { note } : {}) };
				}
				let note: string | undefined;
				if (await this.#primaryIsNewer(browser.syncedAt)) {
					note = await this.#copySignIns(owner, browser, rpc, true, []);
					browser.syncedAt = this.#now();
				} else if (browser.withheld.size > 0) {
					// A site refused before may be free now: only its cookies are copied, so the others keep what the pages have made of them.
					note = await this.#copySignIns(owner, browser, rpc, false, await this.#saved(owner), new Set(browser.withheld));
				}
				return { browser, ...(note ? { note } : {}) };
			} finally {
				rpc.close();
			}
		})().finally(() => this.#starting.delete(owner));
		this.#starting.set(owner, ensuring);
		return ensuring;
	}

	/**
	 * Closes the thread's windows. When that leaves its agent with no window and nobody connected, the agent's
	 * context closes too, and lets go of its limited sites.
	 */
	async stop(thread: string, agent?: string): Promise<void> {
		const owner = this.#ownerOf(thread, agent);
		const browser = owner === undefined ? undefined : this.#agents.get(owner);
		if (!owner || !browser || !(await this.#o.shared.running())) return;
		const rpc = new Rpc(await hostSocket(this.#o.shared));
		try {
			for (const id of this.#windows.get(thread) ?? []) await rpc.call("Target.closeTarget", { targetId: id }).catch(() => {});
			this.#windows.delete(thread);
			const { targetInfos } = await rpc.call<{ targetInfos: { type: string; browserContextId?: string }[] }>("Target.getTargets");
			const left = targetInfos.some((target) => target.type === "page" && target.browserContextId === browser.context);
			if (!left && browser.connections === 0) await this.#close(owner);
		} finally {
			rpc.close();
		}
	}

	/** Closes the agent's context, with its windows in every chat; its sign-ins are saved first, and stay. */
	async #close(owner: string): Promise<void> {
		const browser = this.#agents.get(owner);
		if (!browser) return;
		await this.#save(owner).catch(() => {});
		this.#forget(owner);
		if (!(await this.#o.shared.running())) return;
		const rpc = new Rpc(await hostSocket(this.#o.shared));
		try {
			await rpc.call("Target.disposeBrowserContext", { browserContextId: browser.context });
		} catch {
		} finally {
			rpc.close();
		}
	}

	/** Saves every agent's sign-ins and quits the shared Chrome, as this program ends. */
	async endAll(): Promise<void> {
		await Promise.allSettled([...this.#agents.keys()].map((owner) => this.#save(owner)));
		this.#forgetAll();
		await this.#o.shared.stop();
	}

	#forget(owner: string): void {
		const browser = this.#agents.get(owner);
		if (browser) clearInterval(browser.saver), clearTimeout(browser.idle);
		this.#agents.delete(owner);
		for (const held of this.#holders.values()) held.delete(owner);
		for (const [thread, of] of this.#threads) if (of === owner) this.#windows.delete(thread);
	}

	#forgetAll(): void {
		for (const owner of [...this.#agents.keys()]) this.#forget(owner);
	}

	#jar(owner: string): string {
		return path.join(this.#o.root, threadFolder(owner), "cookies.json");
	}

	/** The cookies the agent's browser had when they were last saved, without those that have expired since. */
	async #saved(owner: string): Promise<Cookie[]> {
		try {
			const cookies = JSON.parse(await fs.readFile(this.#jar(owner), "utf8")) as Cookie[];
			const now = this.#now() / 1000;
			return Array.isArray(cookies) ? cookies.filter((cookie) => !(typeof cookie.expires === "number" && cookie.expires > 0 && cookie.expires < now)) : [];
		} catch {
			return [];
		}
	}

	/** Saves the cookies of the agent's browser, readable by the person only. */
	async #save(owner: string): Promise<void> {
		const browser = this.#agents.get(owner);
		if (!browser || !(await this.#o.shared.running())) return;
		const rpc = new Rpc(await hostSocket(this.#o.shared));
		let cookies: Cookie[];
		try {
			({ cookies } = await rpc.call<{ cookies: Cookie[] }>("Storage.getCookies", { browserContextId: browser.context }));
		} finally {
			rpc.close();
		}
		const file = this.#jar(owner);
		await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
		await fs.writeFile(`${file}.tmp`, JSON.stringify(cookies), { mode: 0o600 });
		await fs.rename(`${file}.tmp`, file);
	}

	async #primaryIsNewer(since: number): Promise<boolean> {
		const stamps = await Promise.all(["Default/Cookies", "Default/Network/Cookies"].map((file) => fs.stat(path.join(this.#o.primaryProfile, file)).then((stat) => stat.mtimeMs, () => 0)));
		return Math.max(...stamps) > since;
	}

	/** What the primary browser has now: its cookies, taken afresh when `fresh` or when the last were old or the browser has changed since. */
	async #cookies(fresh: boolean): Promise<Snapshot | undefined> {
		const known = this.#snapshot;
		if (known && !fresh && this.#now() - known.takenAt < SNAPSHOT_MAX_AGE_MS && !(await this.#primaryIsNewer(known.takenAt))) return known;
		const rpc = new Rpc(await hostSocket(this.#o.primary));
		try {
			const { cookies } = await rpc.call<{ cookies: Cookie[] }>("Storage.getCookies");
			return (this.#snapshot = { cookies, takenAt: this.#now() });
		} finally {
			rpc.close();
		}
	}

	/** Takes the agent a slot of a limited site, where fewer agents than its limit hold one. */
	#claim(owner: string, site: string, max: number): boolean {
		const held = this.#holders.get(site) ?? this.#holders.set(site, new Set()).get(site)!;
		if (!held.has(owner) && held.size >= max) return false;
		held.add(owner);
		return true;
	}

	/**
	 * Copies `own` (the agent's saved cookies) and then the person's sign-ins from the primary browser into the
	 * agent's context; the note for the agent when the person has none, or when a limited site is held by as many
	 * other agents as it allows: that site's cookies stay out, so one account isn't used from several browsers at
	 * once. `only` names the sites to retry, whose cookies are the only ones copied.
	 */
	async #copySignIns(owner: string, browser: AgentBrowser, rpc: Rpc, fresh: boolean, own: Cookie[], only?: Set<string>): Promise<string | undefined> {
		let snapshot: Snapshot | undefined;
		try {
			snapshot = await this.#cookies(fresh);
		} catch (error) {
			this.#o.log(`Couldn't read the primary browser's sign-ins: ${(error as Error).message}`);
		}
		const limits = (await this.#o.sites().catch(() => undefined)) ?? DEFAULT_SITES;
		const bySite = new Map<string, Cookie[]>();
		const free: Cookie[] = [];
		for (const cookie of [...own, ...(snapshot?.cookies ?? [])]) {
			const host = String(cookie.domain ?? "").toLowerCase().replace(/^\./, "");
			const site = Object.keys(limits).find((name) => limits[name]!.domains.some((domain) => host === domain || host.endsWith(`.${domain}`)));
			if (site === undefined) free.push(cookie);
			else bySite.set(site, [...(bySite.get(site) ?? []), cookie]);
		}
		const copy = only ? [] : free;
		const notes: string[] = [];
		for (const [site, cookies] of bySite) {
			if (only && !only.has(site)) continue;
			if (this.#claim(owner, site, limits[site]!.max)) {
				browser.claimed.add(site);
				browser.withheld.delete(site);
				copy.push(...cookies);
			} else {
				browser.withheld.add(site);
				notes.push(`Signed-in access to ${site} is limited to ${limits[site]!.max} agent(s) at a time to avoid account flags, and another agent holds it. Use the Primary desktop for ${site} (ask the person to do the task there or wait), or retry later; never ask for credentials in chat.`);
			}
		}
		try {
			if (copy.length > 0) await rpc.call("Storage.setCookies", { cookies: copy.map(cookieParam), browserContextId: browser.context });
			if (!only && snapshot && snapshot.cookies.length > 0) await this.#copyStorage(rpc, browser.context).catch((error) => this.#o.log(`Couldn't copy localStorage: ${(error as Error).message}`));
		} catch (error) {
			this.#o.log(`Couldn't copy the sign-ins into the browser of agent ${owner}: ${(error as Error).message}`);
		}
		if (!snapshot) notes.unshift(`The primary browser couldn't be read, so its sign-ins weren't copied. ${SIGNED_OUT.replace(/^The primary browser has no saved sign-ins; /, "")}`);
		else if (!only && snapshot.cookies.length === 0 && own.length === 0) return SIGNED_OUT;
		return notes.length > 0 ? notes.join("\n") : undefined;
	}

	/** Copies the localStorage of the origins in `storage-origins.json` (none by default), from the primary browser into the agent's context. */
	async #copyStorage(to: Rpc, context: string): Promise<void> {
		let origins: string[] = [];
		try {
			const listed = JSON.parse(await fs.readFile(this.#o.storageOrigins, "utf8"));
			if (Array.isArray(listed)) origins = listed.filter((origin): origin is string => typeof origin === "string" && /^https?:\/\/[^/]+$/.test(origin));
		} catch {}
		if (origins.length === 0) return;
		const from = new Rpc(await hostSocket(this.#o.primary));
		try {
			for (const origin of origins) {
				const items = await onOrigin(from, origin, `JSON.stringify(Object.entries(localStorage))`);
				const entries = JSON.parse(String(items)) as [string, string][];
				if (entries.length === 0) continue;
				await onOrigin(to, origin, `(${JSON.stringify(entries)}).forEach(([key, value]) => localStorage.setItem(key, value))`, context);
			}
		} finally {
			from.close();
		}
	}
}

/** A cookie as Chrome reports it, in the form `Storage.setCookies` takes. */
function cookieParam(cookie: Cookie): Cookie {
	const { name, value, domain, path: cookiePath, secure, httpOnly, sameSite, priority, sourceScheme, sourcePort, partitionKey, session, expires } = cookie;
	return {
		name,
		value,
		domain,
		path: cookiePath,
		secure,
		httpOnly,
		...(sameSite === undefined ? {} : { sameSite }),
		...(priority === undefined ? {} : { priority }),
		...(sourceScheme === undefined ? {} : { sourceScheme }),
		...(sourcePort === undefined ? {} : { sourcePort }),
		...(partitionKey === undefined ? {} : { partitionKey }),
		...(session === true || typeof expires !== "number" || expires <= 0 ? {} : { expires }),
	};
}

/** Evaluates `expression` in a page of `origin`, opened for it in a tab of its own and closed after: the page is what has the origin's storage. */
async function onOrigin(rpc: Rpc, origin: string, expression: string, browserContextId?: string): Promise<unknown> {
	const { targetId } = await rpc.call<{ targetId: string }>("Target.createTarget", { url: `${origin}/`, background: true, ...(browserContextId ? { browserContextId } : {}) });
	try {
		const { sessionId } = await rpc.call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
		for (let waited = 0; waited < 10_000; waited += 250) {
			const { result } = await rpc.call("Runtime.evaluate", { expression: `document.readyState !== "loading" && location.origin === ${JSON.stringify(origin)}`, returnByValue: true }, sessionId);
			if (result?.value === true) break;
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
		const { result, exceptionDetails } = await rpc.call("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
		if (exceptionDetails) throw new Error(`${origin}: ${exceptionDetails.text ?? "its storage couldn't be used"}`);
		return result?.value;
	} finally {
		await rpc.call("Target.closeTarget", { targetId }).catch(() => {});
	}
}

/**
 * Cua Driver as Cua's cua-spacesd on this computer serves it, at `base`
 * with the token in `tokenFile`: its MCP server, over streamable HTTP at
 * `/mcp`, in one session, which opens again if cua-spacesd forgets it (as
 * after it restarted). Only the result goes back to the space, which gets
 * the structured part only when there's no other.
 */
export function spacesdDriver(base: string, tokenFile: string): DriverHost {
	let session: Promise<string> | null = null;
	let next = 1;
	const post = async (body: unknown, sessionId?: string): Promise<Response> => {
		let token: string;
		try {
			token = (await fs.readFile(tokenFile, "utf8")).trim();
		} catch {
			throw new CallError(`This computer has no desktop tools: there's no cua-spacesd token at ${tokenFile}.`, "ENOSYS");
		}
		return fetch(new URL("/mcp", base), {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				...(sessionId ? { "mcp-session-id": sessionId } : {}),
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(120_000),
		}).catch((error: Error) => {
			const cause = error.cause instanceof Error && error.cause.message ? ` (${error.cause.message})` : "";
			throw new CallError(`cua-spacesd isn't answering at ${base}: ${error.message}${cause}`, "ESPACESD");
		});
	};
	// The answer to a request, sent as JSON or as an event stream whose last message with an id is it.
	const answer = async (response: Response): Promise<{ result?: Record<string, unknown>; error?: { message?: string } }> => {
		const body = await response.text();
		if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) return JSON.parse(body);
		const messages = body
			.split(/\r?\n/)
			.filter((line) => line.startsWith("data:"))
			.map((line) => JSON.parse(line.slice(5)) as Record<string, unknown>);
		const reply = messages.reverse().find((message) => "id" in message);
		if (!reply) throw new CallError("cua-spacesd's desktop tools sent no answer.", "ESPACESD");
		return reply;
	};
	const open = async (): Promise<string> => {
		const response = await post({
			jsonrpc: "2.0",
			id: next++,
			method: "initialize",
			params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "pim-computer", version: VERSION } },
		});
		await response.text();
		if (!response.ok) throw new CallError(`cua-spacesd refused its desktop tools: HTTP ${response.status}`, "ESPACESD");
		const id = response.headers.get("mcp-session-id") ?? "";
		await (await post({ jsonrpc: "2.0", method: "notifications/initialized" }, id)).text();
		return id;
	};
	return {
		async call(tool, args) {
			for (let attempt = 1; ; attempt++) {
				const opening = (session ??= open().catch((error: unknown) => {
					session = null;
					throw error;
				}));
				const id = await opening;
				// Cua Driver keeps a session for the MCP session that began it, and refuses it to another until it ends
				// (idle, minutes on), so one this program began before it restarted, or before its MCP session, is out
				// of reach: each MCP session's are its own.
				const sent = typeof args.session === "string" ? { ...args, session: `${args.session}-${id.slice(0, 8)}` } : args;
				const response = await post({ jsonrpc: "2.0", id: next++, method: "tools/call", params: { name: tool, arguments: sent } }, id);
				// A session it no longer knows: open another, once.
				if (response.status >= 400 && response.status < 500 && response.status !== 401 && attempt === 1) {
					await response.text();
					if (session === opening) session = null;
					continue;
				}
				if (!response.ok) throw new CallError(`cua-spacesd refused ${tool}: HTTP ${response.status}`, "ESPACESD");
				const reply = await answer(response);
				if (reply.error) throw new CallError(`${tool}: ${reply.error.message ?? "failed"}`, "EINVAL");
				const result = reply.result ?? {};
				const content = Array.isArray(result.content) ? result.content : [];
				return {
					content,
					...(content.length === 0 && result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
					...(result.isError === true ? { isError: true } : {}),
				};
			}
		},
	};
}

/**
 * The desktop as Cua's cua-spacesd on this computer streams it, at `base`
 * with the token in `tokenFile` (Cua's images keep one readable by the
 * desktop's user: see `main`). Each stream is a media session of its
 * own: H.264 of the whole display, with the person's input allowed to
 * activate windows, as at the computer itself.
 */
export function spacesdScreen(base: string, tokenFile: string): ScreenHost {
	return {
		async clipboard() {
			const token = (await fs.readFile(tokenFile, "utf8").catch(() => "")).trim();
			if (!token) throw new CallError(`This computer doesn't stream its desktop: there's no cua-spacesd token at ${tokenFile}.`, "ENOSYS");
			// GetClipboardResponse: its content (1), whose text is its first field.
			let failure: unknown;
			try {
				const content = protoFields(await grpcWeb(base, token, "cua.env.v1.ComputerService/GetClipboard", [])).get(1);
				const text = new TextDecoder().decode(content ? protoFields(content).get(1) : undefined);
				if (text) return text;
			} catch (error) {
				failure = error;
			}
			// cua-spacesd reads the clipboard on Wayland only; an X11 desktop, such as Xfce, is read with the tools there.
			for (const args of [["xclip", "-o", "-selection", "clipboard"], ["xsel", "-b", "-o"], ["wl-paste", "-n"]]) {
				const read = await quietly(args[0]!, args.slice(1));
				if (read.code === 0 && read.output) return read.output;
			}
			if (failure) throw failure;
			return "";
		},
		async open(onMessage, onClose) {
			let token: string;
			try {
				token = (await fs.readFile(tokenFile, "utf8")).trim();
			} catch {
				throw new CallError(`This computer doesn't stream its desktop: there's no cua-spacesd token at ${tokenFile}.`, "ENOSYS");
			}
			// OpenMediaRequest: the primary display, H.264, at most 30 frames a second and 3 Mbit/s,
			// input that may activate windows, and a minute to attach.
			const request = [
				...protoBytes(1, protoBytes(1, new TextEncoder().encode("primary"))),
				...protoKey(2, 0),
				1,
				...protoKey(3, 0),
				30,
				...protoKey(5, 0),
				...protoVarint(3000),
				...protoKey(6, 0),
				3,
				...protoBytes(8, [...protoKey(1, 0), 60]),
			];
			const opened = protoFields(await grpcWeb(base, token, "cua.env.v1.StreamService/OpenMedia", request));
			const session = new TextDecoder().decode(opened.get(1));
			const path = new TextDecoder().decode(opened.get(4));
			const closeSession = () => {
				const message = protoBytes(1, new TextEncoder().encode(session));
				void grpcWeb(base, token, "cua.env.v1.StreamService/CloseMedia", message).catch(() => undefined);
			};
			const socket = new WebSocket(new URL(path, base.replace(/^http/, "ws")).href, ["rcdp.v2"]);
			socket.binaryType = "arraybuffer";
			// The stream speaks first, as soon as it's open, so it's listened to from the start.
			socket.addEventListener("message", (event) => onMessage(typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer)));
			socket.addEventListener("error", () => {});
			await new Promise<void>((resolve, reject) => {
				socket.addEventListener("open", () => resolve(), { once: true });
				socket.addEventListener("close", () => {
					closeSession();
					reject(new CallError("cua-spacesd closed the desktop's stream as it opened.", "ESPACESD"));
					onClose();
				});
			});
			return {
				send: (data) => {
					if (socket.readyState === WebSocket.OPEN) socket.send(data);
				},
				close: () => socket.close(1000),
			};
		},
	};
}

/**
 * A program of Pim's kept running as the user's own service, which starts it
 * at login (or boot, where systemd lets the user linger) and again whenever
 * it stops: a systemd user service, a launchd agent on macOS, or else a loop
 * in the background, which nothing starts again after the machine restarts.
 * The service runs `run`, a script in the program's folder that gets the
 * Pim's newest copy of the program and starts it. pim-host.ts, which the
 * Pim serves beside this, keeps itself running with these too.
 */
export type Service = {
	readonly name: string;
	readonly description: string;
	/** Its folder, where `run`, `log` (where systemd doesn't keep it) and `loop.pid` are. */
	readonly dir: string;
	/** Started with the desktop's session, as on the computers a Pim's host keeps, rather than at login or boot. */
	readonly desktop?: boolean;
};

type ServiceKind = "systemd" | "launchd" | "loop";

/** Runs a command, quietly; how it exited, and what it said. */
export async function quietly(command: string, args: string[]): Promise<{ code: number; output: string }> {
	const { spawn } = await import("node:child_process");
	return new Promise((resolve) => {
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		let output = "";
		child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
		child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
		child.on("error", (error) => resolve({ code: -1, output: error.message }));
		child.on("close", (code) => resolve({ code: code ?? -1, output }));
	});
}

/** Writes `content` to `file` unless it's there already; whether it changed. */
export async function writeChanged(file: string, content: string, mode = 0o644): Promise<boolean> {
	const before = await fs.readFile(file, "utf8").catch(() => null);
	if (before === content) return false;
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, content, { mode });
	await fs.chmod(file, mode);
	return true;
}

export const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

async function serviceKind(): Promise<ServiceKind> {
	if (process.platform === "darwin") return "launchd";
	if (process.platform === "linux" && (await quietly("systemctl", ["--user", "show-environment"])).code === 0) return "systemd";
	return "loop";
}

const unitFile = (service: Service, home: string) => path.join(home, ".config", "systemd", "user", `${service.name}.service`);
const plistFile = (service: Service, home: string) => path.join(home, "Library", "LaunchAgents", `dev.pim.${service.name}.plist`);
const launchdTarget = (service: Service) => `gui/${process.getuid?.()}/dev.pim.${service.name}`;

/** Whether the background loop runs, by its process group. */
async function loopRunning(service: Service): Promise<number | null> {
	const pid = Number(await fs.readFile(path.join(service.dir, "loop.pid"), "utf8").catch(() => ""));
	if (!pid) return null;
	try {
		process.kill(pid, 0);
		return pid;
	} catch {
		return null;
	}
}

/**
 * Sets the service up to run `service.dir/run`, and starts it: again, when
 * `restart` (what it runs changed), or else only if it isn't running. Which
 * kind it is, and whether it starts again after the machine restarts.
 */
export async function startService(service: Service, restart: boolean): Promise<{ kind: ServiceKind; atBoot: boolean }> {
	const os = await import("node:os");
	const home = os.homedir();
	const run = path.join(service.dir, "run");
	const kind = await serviceKind();
	if (kind === "systemd") {
		const changed = await writeChanged(
			unitFile(service, home),
			`[Unit]
Description=${service.description}
${service.desktop ? "After=graphical-session.target\nPartOf=graphical-session.target\n" : ""}
[Service]
ExecStart=${run}
Restart=always
RestartSec=5
# A browser it starts goes on running across its restarts, and the new one uses it.
KillMode=process

[Install]
WantedBy=${service.desktop ? "graphical-session.target" : "default.target"}
`,
		);
		if (changed) await quietly("systemctl", ["--user", "daemon-reload"]);
		await quietly("systemctl", ["--user", "enable", `${service.name}.service`]);
		const started = await quietly("systemctl", ["--user", restart || changed ? "restart" : "start", `${service.name}.service`]);
		if (started.code !== 0) throw new Error(`systemd didn't start ${service.name}: ${started.output.trim()}`);
		// Lingering runs the user's services from boot, without signing in; the desktop's session starts its own.
		const user = os.userInfo().username;
		const lingers = async () => (await quietly("loginctl", ["show-user", user, "--property=Linger"])).output.includes("Linger=yes");
		if (!service.desktop && !(await lingers())) await quietly("loginctl", ["enable-linger", user]);
		return { kind, atBoot: service.desktop === true || (await lingers()) };
	}
	if (kind === "launchd") {
		const changed = await writeChanged(
			plistFile(service, home),
			`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>dev.pim.${service.name}</string>
	<key>ProgramArguments</key><array><string>${run}</string></array>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>StandardOutPath</key><string>${path.join(service.dir, "log")}</string>
	<key>StandardErrorPath</key><string>${path.join(service.dir, "log")}</string>
</dict>
</plist>
`,
		);
		const loaded = (await quietly("launchctl", ["print", launchdTarget(service)])).code === 0;
		if (loaded && (restart || changed)) await quietly("launchctl", ["bootout", launchdTarget(service)]);
		if (!loaded || restart || changed) {
			const started = await quietly("launchctl", ["bootstrap", `gui/${process.getuid?.()}`, plistFile(service, home)]);
			// The agent belongs to the desktop's login session, which an SSH session alone doesn't have.
			if (started.code !== 0) throw new Error(`launchd didn't start ${service.name}: sign in to this Mac's desktop, then run this again. (${started.output.trim()})`);
		}
		return { kind, atBoot: false };
	}
	await startLoop(service, restart);
	return { kind, atBoot: false };
}

/** Starts the background loop, in a process group of its own, unless it runs and needn't restart. */
async function startLoop(service: Service, restart: boolean): Promise<void> {
	const running = await loopRunning(service);
	if (running && !restart) return;
	if (running) process.kill(-running, "SIGTERM");
	const { spawn } = await import("node:child_process");
	const log = await fs.open(path.join(service.dir, "log"), "a");
	const loop = `echo $$ >${shellQuote(path.join(service.dir, "loop.pid"))}; while :; do ${shellQuote(path.join(service.dir, "run"))}; sleep 5; done`;
	// What it runs with is `run`'s to say, not what this was started with.
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PIM_")));
	spawn("/bin/sh", ["-c", loop], { detached: true, env, stdio: ["ignore", log.fd, log.fd] }).unref();
	await log.close();
}

/** Restarts the service as it's set up, which gets the Pim's newest copy of the program. */
export async function restartService(service: Service): Promise<boolean> {
	const state = await serviceState(service);
	if (!state) return false;
	if (state.kind === "systemd") await quietly("systemctl", ["--user", "restart", `${service.name}.service`]);
	else if (state.kind === "launchd") await quietly("launchctl", ["kickstart", "-k", launchdTarget(service)]);
	else await startLoop(service, true);
	return true;
}

/** Whether the service is set up, which kind it is, and whether it runs. */
export async function serviceState(service: Service): Promise<{ kind: ServiceKind; running: boolean } | null> {
	const os = await import("node:os");
	const kind = await serviceKind();
	if (kind === "systemd") {
		if (!(await fs.stat(unitFile(service, os.homedir())).catch(() => null))) return (await loopRunning(service)) ? { kind: "loop", running: true } : null;
		return { kind, running: (await quietly("systemctl", ["--user", "is-active", `${service.name}.service`])).output.trim() === "active" };
	}
	if (kind === "launchd") {
		if (!(await fs.stat(plistFile(service, os.homedir())).catch(() => null))) return null;
		return { kind, running: /state = running/.test((await quietly("launchctl", ["print", launchdTarget(service)])).output) };
	}
	const running = await loopRunning(service);
	return running ? { kind, running: true } : null;
}

/** Stops the service and removes it. */
export async function removeService(service: Service): Promise<void> {
	const os = await import("node:os");
	const home = os.homedir();
	const kind = await serviceKind();
	if (kind === "systemd" && (await fs.stat(unitFile(service, home)).catch(() => null))) {
		await quietly("systemctl", ["--user", "disable", "--now", `${service.name}.service`]);
		await fs.rm(unitFile(service, home));
		await quietly("systemctl", ["--user", "daemon-reload"]);
	}
	if (kind === "launchd") {
		await quietly("launchctl", ["bootout", launchdTarget(service)]);
		await fs.rm(plistFile(service, home), { force: true });
	}
	const loop = await loopRunning(service);
	if (loop) process.kill(-loop, "SIGTERM");
}

/** Shows the service's log: the last lines, and what comes next too when someone's watching. */
export async function showLog(service: Service): Promise<void> {
	const { spawn } = await import("node:child_process");
	const follow = process.stdout.isTTY ? ["-f"] : [];
	const state = await serviceState(service);
	const [command, args] =
		state?.kind === "systemd"
			? ["journalctl", ["--user", "--unit", `${service.name}.service`, "--lines", "100", "--no-pager", ...follow]]
			: ["tail", ["-n", "100", ...follow, path.join(service.dir, "log")]];
	await new Promise((resolve) => spawn(command, args as string[], { stdio: "inherit" }).on("close", resolve));
}

/** A command named `name` on the PATH, in ~/.local/bin, that runs this program with this Node.js. */
export async function installCommand(name: string, program: string): Promise<string | null> {
	const os = await import("node:os");
	const bin = path.join(os.homedir(), ".local", "bin");
	await writeChanged(path.join(bin, name), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(program)} "$@"\n`, 0o755);
	return (process.env.PATH ?? "").split(":").includes(bin) ? null : bin;
}

const computerService = async (desktop = false): Promise<Service> => {
	const os = await import("node:os");
	return { name: "pim-computer", description: "pim-computer: this computer's connection to its Pim", dir: path.join(os.homedir(), ".pim-computer"), desktop };
};

/**
 * `pim-computer install`: pim-computer as the user's service (see
 * `Service`), connecting with `token` (or the one it has), and a
 * `pim-computer` command to manage it. Running it again sets it up again,
 * and restarts it if what it runs with changed.
 */
async function install(values: Record<string, string | boolean | undefined>): Promise<void> {
	const os = await import("node:os");
	const env = process.env;
	const service = await computerService(values.desktop === true);
	const dir = service.dir;
	const url = (values.url as string | undefined) ?? env.PIM_URL;
	if (!url) throw new Error("Give your Pim's address with --url.");
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	const tokenFile = path.join(dir, "token");
	const token = (values.token as string | undefined) || env.PIM_COMPUTER_TOKEN || (await fs.readFile(tokenFile, "utf8").catch(() => "")).trim();
	if (!token) throw new Error("Give the token from Settings → Computer with --token.");
	// The program lives in its folder, where `run` updates it; one run from elsewhere is copied there.
	const program = path.join(dir, "pim-computer.ts");
	const self = realpathSync(process.argv[1]!);
	if (self !== program) await fs.copyFile(self, program);
	const codingRoot = values["coding-root"]
		? await validateCodingProjectsRoot(String(values["coding-root"]), { homeDir: os.homedir(), stateDir: env.PIM_CODING_STATE_DIR ?? env.PIM_CODING_WORKSPACE_DIR ?? defaultCodingStateDir(os.homedir()) })
		: undefined;
	const settings: [string, string | undefined][] = [
		["PIM_URL", url],
		["PIM_COMPUTER_TOKEN_FILE", tokenFile],
		// Commands run with the PATH of whoever installed it, as in their terminal, not the service manager's short one.
		["PATH", env.PATH],
		["PIM_COMPUTER_ROOT", values.root ? path.resolve(values.root as string) : undefined],
		["PIM_CODING_PROJECTS_DIR", codingRoot],
		["PIM_CHROME", values.chrome as string | undefined],
		["PIM_BROWSER_HEADFUL", values.headful ? "1" : undefined],
		["PIM_SPACESD_URL", values.spacesd as string | undefined],
	];
	const changed = [
		await writeChanged(tokenFile, `${token}\n`, 0o600),
		await writeChanged(
			path.join(dir, "env"),
			settings
				.filter(([, value]) => value)
				.map(([name, value]) => `${name}=${shellQuote(value!)}\n`)
				.join(""),
			0o600,
		),
		await writeChanged(
			path.join(dir, "run"),
			`#!/bin/sh
# Starts pim-computer with the Pim's newest copy, when it can be had, in the desktop's session where there is one.
DIR=${shellQuote(dir)}
[ -r /run/cua-desktop/desktop.env ] && { set -a; . /run/cua-desktop/desktop.env; set +a; }
set -a; . "$DIR/env"; set +a
curl -fsSL --max-time 30 "$PIM_URL/pim-computer.ts" -o "$DIR/next.ts" && mv "$DIR/next.ts" "$DIR/pim-computer.ts"
exec ${shellQuote(process.execPath)} "$DIR/pim-computer.ts"
`,
			0o755,
		),
	].some(Boolean);
	const { kind, atBoot } = await startService(service, changed);
	const bin = await installCommand("pim-computer", program);
	// Displays for the threads' desktops, which never stops the install.
	await ensureDisplayd(url, (line) => console.log(line));
	const root = values.root ? path.resolve(values.root as string) : path.join(os.homedir(), "pim");
	console.log(`pim-computer ${VERSION} is installed and running, connecting to ${url}, with your files in ${root}.`);
	if (kind === "systemd" && !atBoot && !service.desktop) {
		console.log(`It runs while you're signed in. To run it from boot, without signing in: sudo loginctl enable-linger ${os.userInfo().username}`);
	}
	if (kind === "loop") console.log("This machine has no systemd for you, so it runs in the background until the machine restarts: run `pim-computer install` again then.");
	console.log(`Manage it with: pim-computer status | logs | update | uninstall${bin ? ` (add ${bin} to your PATH)` : ""}`);
}

/** Where displayd listens on a computer, and where its token is kept when the user may write /etc. */
const DISPLAYD_TOKEN_FILE = "/etc/displayd/token";

/** What `displaydUnit` and `displaydSetupScript` need to know about the computer. */
export type DisplaydSetup = {
	/** The Pim's address, which serves displayd's bundle at /displayd.tar.gz. */
	url: string;
	/** The computer's user, whose displays these are. */
	user: string;
	home: string;
	/** The Node.js that runs it. */
	node: string;
};

/**
 * displayd's systemd unit, for computers with systemd as root. It runs as the computer's user, so the
 * displays' cookies and sockets are readable by the programs pim-computer starts in them. KillMode=process
 * and a preserved runtime directory mean restarting it leaves the running displays alone: the next start
 * re-adopts them.
 */
export function displaydUnit({ user, home, node }: DisplaydSetup): string {
	return `[Unit]
Description=Pim display daemon
After=network.target

[Service]
Type=simple
User=${user}
Environment="HOME=${home}"
Environment="PATH=/usr/local/bin:/usr/bin:/bin"
Environment="DISPLAYD_TOKEN_FILE=${DISPLAYD_TOKEN_FILE}"
Environment="DISPLAYD_STATE_DIR=${home}/.displayd/state"
Environment="DISPLAYD_CONTEXT_DIR=/run/pim/displays"
ExecStart=${node} ${home}/.displayd/app/src/main.js
SyslogIdentifier=displayd
Restart=always
RestartSec=5
RuntimeDirectory=pim
RuntimeDirectoryMode=0755
RuntimeDirectoryPreserve=yes
# A restart of displayd must not end the displays: they run in their own process groups, and the next start re-adopts them.
KillMode=process

[Install]
WantedBy=multi-user.target
`;
}

/** The POSIX sh that ensures displayd, with @NAME@ where `displaydSetupScript` puts a value. It has no `${`, so it needs no escaping here. */
const DISPLAYD_SETUP = String.raw`# Ensures displayd on this computer: its packages, its files from the Pim, a token, and a service.
# It can be run again at any time, and never fails: what it can't do it says, and goes on.
URL=@URL@
ME=@USER@
HOME_DIR=@HOME@
NODE=@NODE@
D="$HOME_DIR/.displayd"
warn() { echo "displayd: $*" >&2; }
[ "$(uname -s)" = Linux ] || exit 0
# Only Cua's computers (or where PIM_DISPLAYD=1 says so) get displays: PIM_DISPLAYD=0 turns it off.
if [ "$PIM_DISPLAYD" = 0 ]; then exit 0; fi
if [ "$PIM_DISPLAYD" != 1 ] && [ ! -r /usr/local/bin/cua-spacesd ]; then exit 0; fi
mkdir -p "$D" && chmod 700 "$D" || { warn "can't make $D"; exit 0; }
if command -v flock >/dev/null 2>&1; then
	exec 9>"$D/setup.lock"
	flock -n 9 || { echo "displayd is being set up by another run."; exit 0; }
fi
if [ "$(id -u)" = 0 ]; then SUDO=""; CAN=1
elif sudo -n true 2>/dev/null; then SUDO="sudo -n"; CAN=1
else SUDO=""; CAN=0; fi
as_root() { if [ "$CAN" = 1 ]; then $SUDO "$@"; else return 1; fi; }
GROUP="$(id -gn)"

# 1. Its packages.
PACKAGES="tigervnc-standalone-server openbox dbus-x11 at-spi2-core xdotool xclip"
missing=0
for pkg in $PACKAGES; do
	dpkg -s "$pkg" 2>/dev/null | grep -q '^Status: install ok installed' || missing=1
done
if [ "$missing" = 1 ]; then
	if [ "$CAN" != 1 ]; then warn "some of $PACKAGES are missing, and there's no sudo to install them."
	elif ! command -v apt-get >/dev/null 2>&1; then warn "some of $PACKAGES are missing, and there's no apt-get to install them."
	else
		as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y $PACKAGES >"$D/apt.log" 2>&1 ||
			{ as_root env DEBIAN_FRONTEND=noninteractive apt-get update >>"$D/apt.log" 2>&1 && as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y $PACKAGES >>"$D/apt.log" 2>&1; } ||
			warn "couldn't install $PACKAGES; see $D/apt.log"
	fi
fi
command -v Xvnc >/dev/null 2>&1 && command -v openbox >/dev/null 2>&1 || { warn "Xvnc or openbox is missing, so displayd isn't set up."; exit 0; }

# 2. Its files, from the Pim's own copy.
changed=0
if curl -fsSL --retry 3 --max-time 60 "$URL/displayd.tar.gz" -o "$D/bundle.new" 2>/dev/null && tar -tzf "$D/bundle.new" 2>/dev/null | grep -qx src/main.js; then
	sum="$(sha256sum "$D/bundle.new" | cut -d' ' -f1)"
	if [ ! -f "$D/app/src/main.js" ] || [ "$sum" != "$(cat "$D/bundle.sha256" 2>/dev/null)" ]; then
		rm -rf "$D/app.new" "$D/app.old"
		mkdir "$D/app.new" && tar -xzf "$D/bundle.new" -C "$D/app.new" || { warn "couldn't unpack displayd's files"; rm -rf "$D/app.new"; exit 0; }
		if [ -d "$D/app" ]; then mv "$D/app" "$D/app.old"; fi
		mv "$D/app.new" "$D/app"
		rm -rf "$D/app.old"
		echo "$sum" >"$D/bundle.sha256"
		changed=1
	fi
else
	warn "couldn't get displayd's files from $URL"
fi
rm -f "$D/bundle.new"
[ -f "$D/app/src/main.js" ] || { warn "displayd's files aren't here, so it isn't set up."; exit 0; }

# 3. Its token, made once, which the computer's user can read; and its folders.
if [ "$CAN" = 1 ]; then
	TOKEN=@TOKEN_FILE@
	CONTEXT=/run/pim/displays
	as_root install -d -m 1777 /tmp/.X11-unix
	as_root install -d -o "$ME" -g "$GROUP" -m 0755 /run/pim
	as_root install -d -o "$ME" -g "$GROUP" -m 0700 /run/pim/displays
	if [ ! -s "$TOKEN" ] || [ ! -r "$TOKEN" ]; then
		head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' | as_root sh -c 'umask 077 && install -d -m 0755 "$(dirname "$1")" && cat >"$1" && chown "$2" "$1" && chmod 0640 "$1"' sh "$TOKEN" "$ME:$GROUP" ||
			warn "couldn't make $TOKEN"
	fi
else
	TOKEN="$D/token"
	CONTEXT="$D/displays"
	warn "no sudo, so its token and displays are kept in $D."
	if [ ! -s "$TOKEN" ]; then (umask 077 && head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$TOKEN"); fi
fi
[ -s "$TOKEN" ] && [ -r "$TOKEN" ] || { warn "it has no token, so isn't started."; exit 0; }

# 4. A service: systemd's, where there is systemd and root, or else a loop of the user's.
if [ "$CAN" = 1 ] && [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
	cat >"$D/unit.new" <<'UNIT'
@UNIT@
UNIT
	if ! cmp -s "$D/unit.new" /etc/systemd/system/displayd.service; then
		as_root install -m 0644 "$D/unit.new" /etc/systemd/system/displayd.service && as_root systemctl daemon-reload && changed=1
	fi
	rm -f "$D/unit.new"
	as_root systemctl enable displayd.service >/dev/null 2>&1
	# A restart leaves the displays running (KillMode=process), and the new one re-adopts them.
	if [ "$changed" = 1 ]; then as_root systemctl restart displayd.service; else as_root systemctl start displayd.service; fi || warn "systemd didn't start displayd."
else
	cat >"$D/start" <<RUN
#!/bin/sh
export HOME='$HOME_DIR' DISPLAYD_TOKEN_FILE='$TOKEN' DISPLAYD_STATE_DIR='$D/state' DISPLAYD_CONTEXT_DIR='$CONTEXT'
if [ '$CAN' = 1 ] && [ ! -d /run/pim/displays ]; then
	$SUDO install -d -m 1777 /tmp/.X11-unix
	$SUDO install -d -o '$ME' -g '$GROUP' -m 0755 /run/pim
	$SUDO install -d -o '$ME' -g '$GROUP' -m 0700 /run/pim/displays
fi
echo \$\$ >'$D/displayd.pid'
exec '$NODE' '$D/app/src/main.js'
RUN
	chmod 755 "$D/start"
	printf '#!/bin/sh\necho $$ >"%s/loop.pid"\nwhile :; do "%s/start"; sleep 5; done\n' "$D" "$D" >"$D/loop"
	chmod 755 "$D/loop"
	loop="$(cat "$D/loop.pid" 2>/dev/null)"
	if [ -n "$loop" ] && kill -0 "$loop" 2>/dev/null && tr '\0' ' ' <"/proc/$loop/cmdline" 2>/dev/null | grep -q "$D/loop"; then
		# Only displayd itself ends: the loop starts it again, and the displays are in groups of their own.
		if [ "$changed" = 1 ]; then kill "$(cat "$D/displayd.pid" 2>/dev/null)" 2>/dev/null; fi
	elif command -v setsid >/dev/null 2>&1; then setsid sh "$D/loop" >>"$D/log" 2>&1 </dev/null 9>&- &
	else nohup sh "$D/loop" >>"$D/log" 2>&1 </dev/null 9>&- &
	fi
fi

# 5. Whether it answers.
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
	if curl -fsS -m 3 -H "authorization: Bearer $(cat "$TOKEN")" http://127.0.0.1:9900/health >/dev/null 2>&1; then echo "displayd is healthy on 127.0.0.1:9900."; exit 0; fi
	sleep 1
done
warn "it did not answer /health with its token; see journalctl -u displayd, or $D/log."
exit 0
`;

/** The sh that ensures displayd on this computer (see `DISPLAYD_SETUP`), for `setup`. */
export function displaydSetupScript(setup: DisplaydSetup): string {
	const values: Record<string, string> = {
		URL: shellQuote(setup.url.replace(/\/+$/, "")),
		USER: shellQuote(setup.user),
		HOME: shellQuote(setup.home),
		NODE: shellQuote(setup.node),
		TOKEN_FILE: shellQuote(DISPLAYD_TOKEN_FILE),
		UNIT: displaydUnit(setup).trimEnd(),
	};
	return DISPLAYD_SETUP.replace(/@([A-Z_]+)@/g, (_, name: string) => values[name] ?? "");
}

/**
 * Ensures displayd (../displayd) runs on this computer, so each thread can have a display of its own:
 * `displaydSetupScript`, run with sh. It never throws, so it can't stop pim-computer or its install;
 * what it says is passed to `say`.
 */
export async function ensureDisplayd(url: string, say: (line: string) => void): Promise<void> {
	try {
		const os = await import("node:os");
		const script = displaydSetupScript({ url, user: os.userInfo().username, home: os.homedir(), node: process.execPath });
		const { spawn } = await import("node:child_process");
		await new Promise<void>((resolve) => {
			const child = spawn("/bin/sh", ["-c", script], { stdio: ["ignore", "pipe", "pipe"], timeout: 600_000 });
			const lines = (chunk: Buffer) => chunk.toString("utf8").split("\n").filter(Boolean).forEach(say);
			child.stdout.on("data", lines);
			child.stderr.on("data", lines);
			child.on("error", (error) => {
				say(`displayd: couldn't be set up: ${error.message}`);
				resolve();
			});
			child.on("close", () => resolve());
		});
	} catch (error) {
		say(`displayd: couldn't be set up: ${(error as Error).message}`);
	}
}

/**
 * displayd inside the container image (deploy/Dockerfile.computer), which sets `PIM_DISPLAYD_EMBEDDED=1`: there is no systemd and no root there, so pim-computer starts displayd itself as a
 * child, with its state and token in the computer's home (the token file where `DisplayClient` looks for it) and its displays' contexts in /tmp, and starts it again if it exits. The
 * displays are processes of their own, which the next displayd re-adopts. Returns null where this isn't asked for or the display's programs (Xvnc, openbox, dbus-daemon, xauth) are
 * not installed, saying why; it never throws.
 */
export async function startEmbeddedDisplayd(options: { env?: NodeJS.ProcessEnv; home?: string; node?: string; say: (line: string) => void; spawnProcess?: (command: string, args: string[], options: { env: NodeJS.ProcessEnv; stdio: ["ignore", "pipe", "pipe"] }) => ChildProcess; restartMs?: number }): Promise<{ stop(): void } | null> {
	const env = options.env ?? process.env;
	if (env.PIM_DISPLAYD_EMBEDDED !== "1") return null;
	const { say } = options;
	try {
		const main = env.PIM_DISPLAYD_MAIN ?? "/app/displayd/src/main.js";
		await fs.access(main);
		for (const program of env.DISPLAYD_BACKEND === "wayland" ? ["labwc", "wlr-randr", "dbus-daemon", "python3"] : ["Xvnc", "openbox", "dbus-daemon", "xauth"]) {
			const found = await Promise.all((env.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(":").map((dir) => fs.access(path.join(dir, program)).then(() => true, () => false)));
			if (!found.some(Boolean)) {
				say(`displayd: ${program} is missing in this image, so there are no displays of their own.`);
				return null;
			}
		}
		const home = options.home ?? env.HOME ?? "/home/node";
		const dir = path.join(home, ".displayd");
		await fs.mkdir(path.join(dir, "state"), { recursive: true, mode: 0o700 });
		const tokenFile = path.join(dir, "token");
		if (!(await fs.readFile(tokenFile, "utf8").catch(() => "")).trim()) await fs.writeFile(tokenFile, `${randomBytes(24).toString("hex")}\n`, { mode: 0o600 });
		// Xvnc's sockets: the directory X expects, which a read-only root has only in /tmp.
		await fs.mkdir("/tmp/.X11-unix", { recursive: true, mode: 0o1777 }).catch(() => {});
		const childEnv = { ...env, DISPLAYD_TOKEN_FILE: tokenFile, DISPLAYD_STATE_DIR: path.join(dir, "state"), DISPLAYD_CONTEXT_DIR: env.DISPLAYD_CONTEXT_DIR ?? "/tmp/pim-displays", DISPLAYD_HOST: "127.0.0.1" };
		const start = options.spawnProcess ?? (await import("node:child_process")).spawn;
		let stopped = false;
		let child: ChildProcess | undefined;
		const run = () => {
			child = start(options.node ?? process.execPath, [main], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
			const lines = (chunk: Buffer) => chunk.toString("utf8").split("\n").filter(Boolean).forEach((line) => say(`displayd: ${line}`));
			child.stdout?.on("data", lines);
			child.stderr?.on("data", lines);
			child.on("error", (error) => say(`displayd: couldn't start: ${error.message}`));
			child.on("exit", (code) => {
				if (stopped) return;
				say(`displayd: exited (${code}); starting it again.`);
				setTimeout(() => !stopped && run(), options.restartMs ?? 2_000).unref();
			});
		};
		run();
		return { stop: () => ((stopped = true), void child?.kill("SIGTERM")) };
	} catch (error) {
		say(`displayd: couldn't be started: ${error instanceof Error ? error.message : String(error)}`);
		return null;
	}
}

/** `pim-computer status`: whether it's installed and runs, where it connects, and its last words. */
async function status(): Promise<void> {
	const service = await computerService();
	const state = await serviceState(service);
	if (!state) {
		console.log("pim-computer isn't installed here: run the command Settings → Computer gives.");
		process.exitCode = 1;
		return;
	}
	const env = await fs.readFile(path.join(service.dir, "env"), "utf8").catch(() => "");
	const url = /^PIM_URL='(.*)'$/m.exec(env)?.[1];
	const how = { systemd: "a systemd user service", launchd: "a launchd agent", loop: "a loop in the background" }[state.kind];
	console.log(`pim-computer ${VERSION}, for ${url ?? "no Pim"}: ${state.running ? "running" : "not running"}, as ${how}.`);
	if (!state.running) process.exitCode = 1;
}

/** `pim-computer uninstall`: stops it, and removes it and its token, browser profile and command; the files stay. */
async function uninstall(): Promise<void> {
	const os = await import("node:os");
	const service = await computerService();
	await removeService(service);
	await fs.rm(service.dir, { recursive: true, force: true });
	await fs.rm(path.join(os.homedir(), ".local", "bin", "pim-computer"), { force: true });
	console.log("pim-computer is uninstalled: this computer no longer connects to your Pim. Your files are still where they were; remove the computer in Settings → Computer too.");
}

const USAGE = `pim-computer ${VERSION}: connects this machine to your Pim, for your agents to use.

  curl -fsSL https://pim.example.com/install.sh | sh -s -- computer pimc_…

installs it as your service, which keeps it running, and a pim-computer command:

  pim-computer status               Whether it's running, and for which Pim
  pim-computer logs                 What it did lately
  pim-computer coding-root [folder] Show or set the coding projects folder (default ~/Developer/Pim)
  pim-computer update               Restart it with your Pim's newest pim-computer
  pim-computer uninstall            Stop it and remove it (your files stay)

Or run it yourself:

  PIM_URL=https://pim.example.com PIM_COMPUTER_TOKEN=pimc_… node pim-computer.ts

Options (or the environment variables in brackets):
  --url <address>        Your Pim's address (PIM_URL)
  --token <token>        The token from Settings → Computer (PIM_COMPUTER_TOKEN, or a file named by PIM_COMPUTER_TOKEN_FILE)
  --root <folder>        The folder your files are kept in (PIM_COMPUTER_ROOT; ~/pim unless set)
  --coding-root <folder> The visible folder for coding thread worktrees (PIM_CODING_PROJECTS_DIR; ~/Developer/Pim unless set)
  --chrome <path>        The Chrome or Chromium your agents browse with (PIM_CHROME; found where it usually is unless set)
  --headful         Show the browser's windows rather than running it headless (PIM_BROWSER_HEADFUL=1)
  --spacesd <url>   Where Cua's cua-spacesd streams this computer's desktop (PIM_SPACESD_URL; http://127.0.0.1:3211),
                    with its token in the file PIM_SPACESD_TOKEN_FILE names (/run/cua-env/env-token or /run/cua/env-token)

install takes the same options, which the service then runs with, and --desktop, to start with the desktop's
session rather than at login or boot. The browser keeps its profile, with what you sign in to there, in
~/.pim-computer/browser.`;

/**
 * The triggers runtime's modules (./triggers-host.ts and what it imports),
 * which the Pim serves beside this file (web/vite.config.ts). The Pim's
 * install and update download this file alone, so an installed computer
 * gets these from the Pim as it starts (`loadTriggers`).
 */
export const TRIGGERS_MODULES = [
	"triggers-host.ts",
	"triggers-runtime.ts",
	"triggers-adapters/index.ts",
	"triggers-adapters/managed.ts",
	"triggers-adapters/poll.ts",
	"triggers-adapters/process.ts",
	"triggers-adapters/stream.ts",
] as const;

/**
 * Where the triggers runtime's modules are: beside this file, as in Pim's
 * own source; or else the Pim's newest copy, which this gets into
 * `stateDir/triggers-runtime` each time it starts, all of them or none, and
 * the copy from before when it can't. Null with neither.
 */
async function triggersModules(url: string | undefined, stateDir: string, log: (line: string) => void): Promise<string | null> {
	const { fileURLToPath } = await import("node:url");
	const exists = (folder: string) => fs.access(path.join(folder, "triggers-host.ts")).then(() => true, () => false);
	const here = path.dirname(fileURLToPath(import.meta.url));
	if (await exists(here)) return here;
	const folder = path.join(stateDir, "triggers-runtime");
	if (url) {
		const next = `${folder}.next`;
		try {
			await fs.rm(next, { recursive: true, force: true });
			for (const file of TRIGGERS_MODULES) {
				const response = await fetch(`${url.replace(/\/+$/, "")}/${file}`, { signal: AbortSignal.timeout(30_000) });
				// A Pim without the file answers with its app's page.
				if (!response.ok || response.headers.get("content-type")?.startsWith("text/html")) throw new Error(`${file}: ${response.status}`);
				await fs.mkdir(path.dirname(path.join(next, file)), { recursive: true, mode: 0o700 });
				await fs.writeFile(path.join(next, file), Buffer.from(await response.arrayBuffer()), { mode: 0o600 });
			}
			await fs.rm(folder, { recursive: true, force: true });
			await fs.rename(next, folder);
		} catch (error) {
			await fs.rm(next, { recursive: true, force: true }).catch(() => {});
			log(`Couldn't get the triggers runtime from your Pim (${(error as Error).message}), so this uses the copy from before, if there is one.`);
		}
	}
	return (await exists(folder)) ? folder : null;
}

/**
 * The triggers host (./triggers-host.ts), from the runtime's modules
 * (`triggersModules`); null, with nothing of triggers made or listened
 * for, when they can't be had or the host can't start here.
 */
export async function loadTriggers(options: TriggersHostOptions & { readonly url?: string }): Promise<TriggersHost | null> {
	try {
		const folder = await triggersModules(options.url, options.stateDir, options.log);
		if (!folder) throw new Error("no runtime");
		const { startTriggers } = (await import(pathToFileURL(path.join(folder, "triggers-host.ts")).href)) as typeof import("./triggers-host.ts");
		return await startTriggers(options);
	} catch {
		options.log("The triggers runtime couldn't start here, so this computer runs no triggers.");
		return null;
	}
}

/**
 * PimOS hooks (docs/pimos-hooks.md): where a terminal on this computer reaches the person's chats, over this connection. It starts when `PIM_OS_SOCK` names the socket
 * and `pimos-hooks.ts` is beside this file (as in the computer's image and in Pim's own source); otherwise nothing of it runs.
 */
async function startPimOs(env: Record<string, string | undefined>, root: string, log: (line: string) => void) {
	if (!env.PIM_OS_SOCK) return null;
	try {
		const { createPimOsRelay, startPimOsHooks } = await import("./pimos-hooks.ts");
		const relay = createPimOsRelay();
		return { relay, hooks: await startPimOsHooks({ socketPath: env.PIM_OS_SOCK, workspace: root, relay, log }) };
	} catch (error) {
		log(`PimOS hooks couldn't start here (${(error as Error).message}).`);
		return null;
	}
}

async function main(): Promise<void> {
	const { parseArgs } = await import("node:util");
	const os = await import("node:os");
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			url: { type: "string" },
			token: { type: "string" },
			root: { type: "string" },
			"coding-root": { type: "string" },
			chrome: { type: "string" },
			headful: { type: "boolean" },
			spacesd: { type: "string" },
			desktop: { type: "boolean" },
			"ipc-socket": { type: "string" },
			"credential-stdin": { type: "boolean" },
			headless: { type: "boolean" },
			help: { type: "boolean" },
		},
	});
	const command = positionals[0];
	if (command && !values.help) {
		const commands: Record<string, () => Promise<void>> = {
			install: () => install(values),
			status,
			logs: async () => showLog(await computerService()),
			"coding-root": async () => {
				const home = os.homedir();
				const stateDir = process.env.PIM_CODING_STATE_DIR ?? process.env.PIM_CODING_WORKSPACE_DIR ?? defaultCodingStateDir(home);
				const configFile = defaultCodingConfigFile(home);
				const target = positionals[1] ?? (typeof values["coding-root"] === "string" ? values["coding-root"] : undefined);
				if (!target) {
					const saved = await readCodingConfigFile(configFile);
					console.log(saved?.projectsRoot ?? process.env.PIM_CODING_PROJECTS_DIR ?? defaultCodingProjectsDir(home));
					return;
				}
				const validated = await validateCodingProjectsRoot(target, { homeDir: home, stateDir });
				await writeCodingConfigFile(validated, configFile);
				console.log(`Coding projects folder set to ${validated} for new sessions (existing sessions are not moved or deleted).`);
			},
			update: async () => {
				if (!(await restartService(await computerService()))) throw new Error("pim-computer isn't installed here.");
				console.log("pim-computer restarted with your Pim's newest copy.");
			},
			uninstall,
		};
		if (!commands[command]) {
			console.log(USAGE);
			process.exit(1);
		}
		try {
			await commands[command]();
		} catch (error) {
			console.error((error as Error).message);
			process.exit(1);
		}
		return;
	}
	const env = process.env;
	const isDarwin = process.platform === "darwin";
	// Prevent SIGPIPE from killing the process when writing to a closed local socket (e.g. IPC to PimOutpostApp).
	if (isDarwin) {
		try { process.on("SIGPIPE", () => {}); } catch {}
	}
	const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
	const ipcSocket = values["ipc-socket"] ?? env.PIM_OUTPOST_IPC_SOCKET;
	let url = values.url ?? env.PIM_URL;
	const tokenFile = env.PIM_COMPUTER_TOKEN_FILE;
	let token = values.token ?? env.PIM_COMPUTER_TOKEN ?? (tokenFile ? (await fs.readFile(tokenFile, "utf8")).trim() : undefined);
	let ipcOutpostId: string | undefined;
	let ipcGrantedRoots: string[] = [];
	let ipcCodingProjectsDir: string | undefined;
	const macosModule = isDarwin ? await import("./macos-outpost.ts").catch(() => null) : null;
	if (values["credential-stdin"] === true && macosModule) {
		try {
			const bootstrap = await macosModule.readOneShotCredentialFromStream(process.stdin);
			if (bootstrap) {
				url ??= bootstrap.origin;
				token ??= bootstrap.token;
				ipcOutpostId = bootstrap.outpostId;
				ipcGrantedRoots = bootstrap.grantedRoots ?? [];
				ipcCodingProjectsDir = bootstrap.codingProjectsDir;
				if (bootstrap.helperBin) macosModule.setMacOSHelperBin(bootstrap.helperBin);
			}
		} catch (error) {
			log(`Couldn't load one-shot Outpost credential from stdin pipe (${(error as Error).message}).`);
		}
	}
	if (isDarwin && macosModule && env.PIM_MACOS_HELPER_BIN) {
		macosModule.setMacOSHelperBin(env.PIM_MACOS_HELPER_BIN);
	}
	if (values.help || !url || !token) {
		console.log(USAGE);
		process.exit(values.help ? 0 : 1);
	}
	// Keep the raw device credential and Outpost-internal paths out of child shells, terminals,
	// apps, and browsers on PimOS and macOS Outposts (Linux host computers still allow `pim-deploy`
	// to inherit PIM_COMPUTER_TOKEN for broker deploys).
	const hadTokenFile = Boolean(tokenFile);
	if (env.PIM_COMPUTER_BACKEND === "pimos" || isDarwin) {
		delete process.env.PIM_COMPUTER_TOKEN;
		delete process.env.PIM_COMPUTER_TOKEN_FILE;
	}
	if (isDarwin) {
		delete process.env.PIM_MACOS_HELPER_BIN;
		delete process.env.PIM_OUTPOST_IPC_SOCKET;
		delete process.env.PIM_KEYCHAIN_ACCOUNT;
	}
	if (env.PIM_COMPUTER_BACKEND && !["host", "unkernel", "pimos"].includes(env.PIM_COMPUTER_BACKEND)) throw new Error("PIM_COMPUTER_BACKEND must be host, unkernel or pimos");
	const backend = env.PIM_COMPUTER_BACKEND === "unkernel" || env.PIM_COMPUTER_BACKEND === "pimos" ? env.PIM_COMPUTER_BACKEND : undefined;
	const controlModule = await import("./outpost-control.ts").catch(() => null);
	const explicitRoot = values.root ?? ipcGrantedRoots[0] ?? (backend ? env.PIM_WORKSPACE : undefined) ?? env.PIM_COMPUTER_ROOT;
	const grantedRoots: string[] = [];
	if (isDarwin) {
		for (const candidate of values.root ? [values.root, ...ipcGrantedRoots] : ipcGrantedRoots.length > 0 ? ipcGrantedRoots : explicitRoot ? [explicitRoot] : []) {
			const resolvedCandidate = path.resolve(candidate);
			if (controlModule?.isDisallowedAutoRoot(resolvedCandidate)) {
				log(`Refused to export ${resolvedCandidate} automatically; select a specific subfolder in Outpost settings.`);
				continue;
			}
			if (!grantedRoots.includes(resolvedCandidate)) grantedRoots.push(resolvedCandidate);
		}
	} else {
		grantedRoots.push(path.resolve(explicitRoot ?? path.join(os.homedir(), "pim")));
	}
	const folder = grantedRoots[0] ?? path.join(os.tmpdir(), `pim-outpost-empty-${process.pid}`);
	await fs.mkdir(folder, { recursive: true, ...(grantedRoots.length === 0 ? { mode: 0o700 } : {}) });
	const root = await fs.realpath(folder);
	const managedModule = backend ? await import("./managed-computer.ts") : undefined;
	const managed = backend === "unkernel" ? await managedModule!.managedComputer(root, env, log) : undefined;
	const pimos = backend === "pimos" ? await managedModule!.pimosComputer(root, env, log) : undefined;
	// Either kind of managed computer owns its browser storage and runs no desktop, triggers or computer-wide displays.
	const owned = managed ?? pimos;
	const headless = values.headless === true || env.PIM_OUTPOST_HEADLESS === "1";
	const browserRoot = env.PIM_BROWSER_DATA_DIR ?? path.join(os.homedir(), ".pim-computer");
	const chrome = values.chrome ?? env.PIM_CHROME ?? (await findChrome());
	const headful = !owned && !isDarwin && (values.headful === true || env.PIM_BROWSER_HEADFUL === "1");
	// On macOS, always use an explicitly agent-owned Chrome profile over pipe CDP (never personal cookies/profiles or an exposed debugging port; Safari is desktop-control only).
	const browser = chrome
		? isDarwin
			? pipeBrowser(chrome, path.join(browserRoot, "agent-browser"), false, true)
			: localBrowser(chrome, path.join(browserRoot, "browser"), headful, log)
		: undefined;
	if (!chrome) log("No Chrome or Chromium found, so your agents have no browser here. Install one, or name it with --chrome.");
	// Linux desktop via cua-spacesd and displayd: NEVER probed or started on macOS (darwin uses native ScreenCaptureKit/AX/CGEvent).
	let spacesdTokenFile: string | undefined;
	if (!isDarwin) {
		const readable = (file: string) => fs.access(file, fs.constants.R_OK).then(() => true, () => false);
		const tokenFiles = env.PIM_SPACESD_TOKEN_FILE ? [env.PIM_SPACESD_TOKEN_FILE] : ["/run/cua-env/env-token", "/run/cua/env-token"];
		const cuaImage = !owned && await readable("/usr/local/bin/cua-spacesd");
		for (let waited = 0; ; waited += 1_000) {
			for (const file of tokenFiles) if (!spacesdTokenFile && (await readable(file))) spacesdTokenFile = file;
			if (spacesdTokenFile || !cuaImage || waited >= 60_000) break;
			await new Promise((resolve) => setTimeout(resolve, 1_000));
		}
		if (cuaImage && !spacesdTokenFile) log(`cua-spacesd is here, but none of ${tokenFiles.join(", ")} is readable: the desktop won't stream, and the agents can't use its apps.`);
	}
	const spacesd = values.spacesd ?? env.PIM_SPACESD_URL ?? "http://127.0.0.1:3211";
	const linuxScreen = !isDarwin && !owned && spacesdTokenFile ? spacesdScreen(spacesd, spacesdTokenFile) : undefined;
	const linuxDriver = !isDarwin && !owned && spacesdTokenFile ? spacesdDriver(spacesd, spacesdTokenFile) : undefined;
	// Triggers' observers, like apps, outlast a dropped connection until the space's lease ends, and end with this process.
	const triggers = owned ? null : await loadTriggers({ url, token: token!, stateDir: path.join(os.homedir(), ".pim-computer"), root, log });
	const pimosHooks = await startPimOs(env, root, log);
	// Apps keep running when the connection to the space drops; they end with this process.
	const apps = new Apps();
	process.on("exit", () => {
		killAllActiveExecs(0);
		apps.killAll();
	});
	if (triggers) process.on("exit", () => triggers.killOwned());
	const macosTerminals = isDarwin && !owned && macosModule ? macosModule.createMacOSTerminals(root, env) : undefined;
	// Set once the agents' browser exists: saves their sign-ins and quits it before the program exits.
	let endBrowsers: () => Promise<unknown> = async () => {};
	let activeLink: Link | undefined;
	let macosBridge: InstanceType<typeof import("./macos-outpost.ts").MacOSOutpostBridgeClient> | undefined;
	let stopTasksOnExit: () => void = () => {
		activeLink?.cancelActiveCalls("Engine shutting down");
		killAllActiveExecs(300);
	};
	const stop = () => {
		macosBridge?.close();
		stopTasksOnExit();
		return Promise.allSettled([
			apps.stopAll(),
			endBrowsers(),
			...(macosTerminals ? [macosTerminals.closeAll()] : []),
			...(triggers ? [triggers.close()] : []),
			...(pimosHooks ? [pimosHooks.hooks.close()] : []),
			new Promise((r) => setTimeout(r, activeExecPgids.size > 0 ? 350 : 0)),
		])
			.then(() => owned?.close())
			.finally(() => {
				killAllActiveExecs(0);
				process.exit(0);
			});
	};
	for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void stop());
	const displays = !isDarwin
		? new DisplayClient({
				url: env.DISPLAYD_URL ?? "http://127.0.0.1:9900",
				...(env.DISPLAYD_TOKEN
					? { token: env.DISPLAYD_TOKEN }
					: env.DISPLAYD_TOKEN_FILE
						? { tokenFile: env.DISPLAYD_TOKEN_FILE }
						: {}),
			})
		: undefined;
	// Linux multi-agent browsers with displayd storage origins; on macOS agents use the single explicitly agent-owned Chrome profile directly without copying personal profiles.
	const agentBrowsers =
		!isDarwin && chrome && browser && displays
			? new AgentBrowsers({
					shared: localBrowser(chrome, path.join(browserRoot, "agents-browser"), false, log, false),
					root: path.join(browserRoot, "agents"),
					primaryProfile: path.join(browserRoot, "browser"),
					primary: browser,
					storageOrigins: path.join(os.homedir(), ".displayd", "storage-origins.json"),
					sites: () => displays.sites(),
					log,
				})
			: undefined;
	if (agentBrowsers) endBrowsers = async () => { await agentBrowsers.endAll(); if (owned) await browser?.stop(); };
	else if (isDarwin && browser) endBrowsers = async () => { await browser.stop(); };
	// Linux displayd supervision is skipped entirely on macOS.
	const embedded = isDarwin || managed ? null : await startEmbeddedDisplayd({ say: log });
	if (embedded) process.on("exit", () => embedded.stop());
	else if (!isDarwin && !owned) void ensureDisplayd(url, log);
	const desktop = pimos && embedded && displays ? primaryDesktop(displays) : undefined;
	const macPermissions = isDarwin && macosModule ? await macosModule.inspectMacOSPermissions() : { screenRecording: true, accessibility: true, appManagement: true, chromePath: chrome ?? null };
	const control = controlModule
		? new controlModule.OutpostControl({
				...(ipcOutpostId ? { outpostId: ipcOutpostId } : {}),
				platform: process.platform,
				headless,
				grantedRoots,
				permissions: { ...macPermissions, chromePath: chrome ?? macPermissions.chromePath },
				desktopSupported: !headless && (isDarwin ? Boolean(ipcSocket) : Boolean(linuxScreen || linuxDriver || desktop || displays)),
				terminalSupported: Boolean(managed?.terminals || pimos?.terminals || macosTerminals),
				appsSupported: !managed,
				triggersSupported: triggers !== null,
			})
		: undefined;
	stopTasksOnExit = () => {
		activeLink?.cancelActiveCalls("Engine shutting down");
		control?.stopCurrentTasks(300);
		killAllActiveExecs(300);
		// The coding engine is made with the machine below; closing it here needs the variable it later fills, declared by then.
		codingWorkspacesOnExit?.close();
	};
	const codingWorkspacesOnExitHolder: { current?: CodingWorkspaceEngine } = {};
	const codingWorkspacesOnExit = { close: () => codingWorkspacesOnExitHolder.current?.close() };
	if (isDarwin && ipcSocket && macosModule) {
		macosBridge = new macosModule.MacOSOutpostBridgeClient({
			ipcSocketPath: ipcSocket,
			control,
			log,
			onStopRequested: () => {
				activeLink?.cancelActiveCalls("Stopped by user from Pim Outpost menu bar");
			},
		});
		macosBridge.start();

		// Fail-closed watchdog: when the native app (parent) dies or the IPC socket is gone,
		// the engine must exit and stop serving tools. This handles SIGPIPE crash of the app
		// leaving an orphan (ppid 1) still connected to the Pim, as well as sleep/wake orphaning.
		const initialPpid = process.ppid;
		let ipcFailCount = 0;
		const watchdog = setInterval(async () => {
			// Parent died and we were reparented to launchd (ppid 1), or original parent vanished.
			const currentPpid = process.ppid;
			let parentGone = currentPpid === 1 && initialPpid !== 1;
			if (!parentGone && initialPpid !== 1 && currentPpid !== initialPpid) {
				try {
					// Check if original parent still exists; ESRCH means gone.
					process.kill(initialPpid, 0);
				} catch (e) {
					const code = (e as NodeJS.ErrnoException)?.code;
					if (code === "ESRCH") parentGone = true;
				}
			}
			// Also check IPC health: socket directory must remain 0700 and socket must be connectable via a cheap status call.
			let ipcHealthy = true;
			try {
				await macosModule.callMacOSIPC(ipcSocket, "status", {}, 2_000);
				ipcFailCount = 0;
			} catch {
				ipcFailCount += 1;
				// Require several consecutive failures to avoid flapping during brief app restart.
				ipcHealthy = ipcFailCount < 3;
			}
			if (parentGone || !ipcHealthy) {
				log(parentGone ? "PimOutpost app (parent) is gone (ppid 1); failing closed: stopping all tools and exiting." : `IPC to PimOutpost.app is gone after ${ipcFailCount} failures; failing closed: stopping all tools and exiting.`);
				clearInterval(watchdog);
				macosBridge?.close();
				// Stop serving all tools immediately: cancel in-flight calls and kill their process groups.
				activeLink?.cancelActiveCalls("Outpost parent or IPC gone; failing closed");
				control?.stopCurrentTasks(300);
				killAllActiveExecs(300);
				// Refuse further tool calls by marking control as paused and closing bridge, then exit.
				// Give a brief grace for cleanup, then terminate.
				setTimeout(() => {
					try { process.exit(1); } catch {}
					// Fallback if exit is blocked: force kill
					setTimeout(() => { try { process.kill(process.pid, "SIGKILL"); } catch {} }, 500).unref();
				}, 400).unref();
			}
		}, 5_000);
		watchdog.unref();
		// Also exit if we receive parent death signal via disconnect of stdio (if parent was pipe owner)
		process.on("disconnect", () => {
			log("Parent IPC channel disconnected; failing closed.");
			try { process.exit(1); } catch {}
		});
	}
	const screen = isDarwin && !owned && !headless && ipcSocket && macosModule
		? macosModule.createMacOSScreenHost(ipcSocket, control)
		: linuxScreen;
	const driver = isDarwin && !owned && !headless && ipcSocket && macosModule
		? macosModule.createMacOSDesktopDriver(ipcSocket, control, { trackedByTask: Boolean(macosBridge) })
		: linuxDriver;
	// The built-in skills are fetched from the Pim and written into /workspace/skills whenever this connects, and the folder is watched for the index agents read.
	const skills = new Skills(root, () => fetchShippedSkills(url!));
	if (grantedRoots.length > 0) void skills.start();
	// Personal Outpost coding workspaces keep visible per-thread worktrees in a configurable projects folder (default ~/Developer/Pim)
	// and Pim app state / harness auth separately in ~/.pim/coding-workspaces. Managed guests delegate exec elsewhere.
	const codingStateDir = env.PIM_CODING_STATE_DIR ?? env.PIM_CODING_WORKSPACE_DIR ?? defaultCodingStateDir(os.homedir());
	const codingConfigFile = defaultCodingConfigFile(os.homedir());
	const persistedCodingConfig = await readCodingConfigFile(codingConfigFile);
	const rawCodingProjectsDir =
		(typeof values["coding-root"] === "string" && values["coding-root"].trim() ? values["coding-root"].trim() : undefined) ??
		ipcCodingProjectsDir ??
		(env.PIM_CODING_PROJECTS_DIR?.trim() || undefined) ??
		persistedCodingConfig?.projectsRoot ??
		defaultCodingProjectsDir(os.homedir());
	let resolvedCodingProjectsDir = defaultCodingProjectsDir(os.homedir());
	if (!managed) {
		try {
			resolvedCodingProjectsDir = await validateCodingProjectsRoot(rawCodingProjectsDir, { homeDir: os.homedir(), stateDir: codingStateDir });
		} catch (error) {
			log(`Refused invalid coding projects folder ${rawCodingProjectsDir} (${error instanceof Error ? error.message : String(error)}); falling back to ${resolvedCodingProjectsDir}.`);
		}
	}
	let sendCapabilitiesUpdate: (() => void) | undefined;
	const codingWorkspaces = managed
		? undefined
		: new CodingWorkspaceEngine({
				stateDir: codingStateDir,
				projectsRoot: resolvedCodingProjectsDir,
				configFile: codingConfigFile,
				homeDir: os.homedir(),
				...(controlModule ? { darwinChildEnv: (source: Record<string, string | undefined>) => controlModule.buildDarwinChildEnv(source) } : {}),
				onConfigChange: () => sendCapabilitiesUpdate?.(),
			});
	codingWorkspacesOnExitHolder.current = codingWorkspaces;
	const machine: Machine = {
		root,
		skills,
		...(control ? { control } : {}),
		...(codingWorkspaces ? { codingWorkspaces } : {}),
		...(macosBridge
			? {
					cancelOnDisconnect: true,
					taskObserver: {
						begin: (task) => macosBridge!.reportTaskBegin(task),
						end: (task) => macosBridge!.reportTaskEnd(task),
					},
				}
			: {}),
		exec: owned ? (args, cwd) => owned.runtime.exec(args, cwd) : (args, cwd) => runCommand(args, cwd, root, control),
		...(managed ? {
			backend: "unkernel" as const,
			guestTerminals: managed.terminals,
			workspaceChanged: () => managed.runtime.markWorkspaceDirty(),
			hostCommands: { list: () => managed.runtime.listHostCommands(), add: (request: Record<string, unknown>) => managed.runtime.addHostCommand(request as never), remove: (name: string) => managed.runtime.removeHostCommand(name) },
		} : {}),
		...(pimos ? { backend: "pimos" as const, guestTerminals: pimos.terminals } : {}),
		...(isDarwin && !owned ? { backend: "macos" as const, ...(macosTerminals ? { guestTerminals: macosTerminals } : {}) } : {}),
		...(browser ? { browser } : {}),
		...(agentBrowsers ? { agentBrowsers } : {}),
		...(screen ? { screen } : {}),
		...(driver ? { driver } : {}),
		...(!managed ? { apps } : {}),
		...((!owned || desktop) && displays ? { displays } : {}),
		...(desktop ?? {}),
		terminals: new Terminals(),
	};
	const buildHello = () => ({
		type: "hello",
		version: PROTOCOL_VERSION,
		agent: `pim-computer/${VERSION}`,
		hostname: os.hostname(),
		platform: os.platform(),
		arch: os.arch(),
		release: os.release(),
		user: os.userInfo().username,
		root: grantedRoots.length > 0 ? machine.root : "",
		shell: managed ? "/bin/sh (unkernel)" : resolvePosixShell(),
		browser: chrome ?? null,
		screen: machine.screen !== undefined,
		desktop: machine.driver !== undefined,
		...(control
			? {
					headless: control.headless,
					availability: control.availability(),
					epoch: control.epoch,
				}
			: {}),
		...(codingWorkspaces ? { codingProjectsDir: codingWorkspaces.projectsRoot } : {}),
		capabilities: {
			...(control ? control.capabilities() : {}),
			coding_ws: codingWorkspaces ? { status: "enabled" } : { status: "unsupported", reason: "Coding workspaces run in the host pim-computer, not in a managed guest" },
		},
	});
	const logRun = (message: string) => {
		if (message.startsWith('{"type":"call"') && message.includes('"op":"exec"')) {
			const call = JSON.parse(message) as { args?: { command?: unknown } };
			log(`Running: ${formatSummaryLine(String(call.args?.command ?? ""), 88)}`);
		}
	};
	const address = new URL("/api/computer/connect", url!.replace(/^http/, "ws"));
	let wait = 1_000;
	let connectionSeq = 0;
	const connect = () => {
		void macosBridge?.setState({ connected: false, connecting: true });
		// Node's WebSocket (undici) takes headers, so the token stays out of the address.
		const socket = new (WebSocket as unknown as new (url: URL, init: unknown) => WebSocket)(address, { headers: { Authorization: `Bearer ${token}` } });
		let ping: ReturnType<typeof setInterval> | undefined;
		const link = new Link(machine, (message) => {
			if (socket.readyState === WebSocket.OPEN) socket.send(message);
		});
		sendCapabilitiesUpdate = () => {
			if (socket.readyState !== WebSocket.OPEN) return;
			socket.send(
				JSON.stringify({
					type: "capabilities_update",
					...(control ? { availability: control.availability() } : {}),
					...(codingWorkspaces ? { codingProjectsDir: codingWorkspaces.projectsRoot } : {}),
					capabilities: {
						...(control ? control.capabilities() : {}),
						coding_ws: codingWorkspaces ? { status: "enabled" } : { status: "unsupported", reason: "Coding workspaces run in the host pim-computer, not in a managed guest" },
					},
				}),
			);
		};
		activeLink = link;
		socket.addEventListener("open", () => {
			wait = 1_000;
			connectionSeq += 1;
			const connectionId = `ws-${connectionSeq}`;
			log(`Connected to ${url}, with ${machine.root} as ${WORKSPACE}.`);
			void (async () => {
				if (macosBridge) {
					await macosBridge.setState({ connected: true, connecting: false, connectionId });
				}
				if (socket.readyState !== WebSocket.OPEN) return;
				socket.send(JSON.stringify(buildHello()));
				// The space answers "ping" without waking; it keeps the connection through proxies and NATs.
				ping = setInterval(() => {
					socket.send("ping");
					void macosBridge?.resyncNow();
				}, 30_000);
				if (grantedRoots.length > 0) {
					void skills.sync().then(
						({ added, updated }) => added.length + updated.length > 0 && log(`Built-in skills: ${[...added.map((name) => `added ${name}`), ...updated.map((name) => `updated ${name}`)].join(", ")}.`),
						(error) => log(`Couldn't install the built-in skills (${(error as Error).message}); run 'pim skills sync' in a shell later.`),
					);
				}
				triggers?.attach(socket);
				pimosHooks?.relay.attach((message) => socket.readyState === WebSocket.OPEN && socket.send(message));
			})();
		});
		socket.addEventListener("message", (event) => {
			if (typeof event.data !== "string" || event.data === "pong") return;
			if (triggers?.receive(socket, event.data)) return;
			if (pimosHooks?.relay.receive(event.data)) return;
			logRun(event.data);
			link.receive(event.data);
		});
		socket.addEventListener("close", (event) => {
			clearInterval(ping);
			link.close();
			if (activeLink === link) activeLink = undefined;
			triggers?.detach(socket);
			pimosHooks?.relay.detach();
			if (macosBridge) {
				void macosBridge.setState({ connected: false, connecting: event.code !== REPLACED });
			}
			if (event.code === REPLACED) {
				log("Another computer connected with this token, so this one stops.");
				macosBridge?.close();
				killAllActiveExecs(0);
				if (!triggers) process.exit(1);
				void triggers.close().finally(() => process.exit(1));
				return;
			}
			const retry = () => {
				log(`${ping ? "Disconnected" : "Couldn't connect"}${event.reason ? ` (${event.reason})` : ""}; trying again in ${wait / 1000} s.`);
				setTimeout(connect, wait);
				wait = Math.min(wait * 2, 60_000);
			};
			if (event.code === OUTDATED) {
				// Where something restarts this process (the installed service, whose `run` fetches the newest program at each start, or a container), exiting is the update, when there is a newer one; in a terminal it isn't. The space asks once in a while: a computer that can't update goes on, and works as an older one does.
				void (async () => {
					const running = realpathSync(process.argv[1]!);
					const how = supervision(hadTokenFile ? { ...env, PIM_COMPUTER_TOKEN_FILE: tokenFile } : env, process.pid, await fs.access("/.dockerenv").then(() => true, () => false));
					const next = how ? await newerProgram(url, running) : null;
					if (next === null) {
						log("Your Pim has a newer pim-computer; run 'pim-computer update' to update.");
						return retry();
					}
					// A container's restart policy starts it again, usually by fetching the program, and the copy written here covers one that doesn't.
					if (how === "container") {
						await fs.writeFile(`${running}.next`, next).then(() => fs.rename(`${running}.next`, running)).catch(() => undefined);
					}
					log("Your Pim has a newer pim-computer; restarting to update.");
					await stop();
				})();
				return;
			}
			// A token Pim doesn't know is refused before the connection opens, which looks the same as being offline.
			retry();
		});
		socket.addEventListener("error", () => {
			// "close" follows, and tries again.
		});
	};
	connect();
}

/**
 * What restarts this process when it exits: the installed service, a container
 * (its restart policy), or nothing, as in a terminal, where exiting would end it.
 */
export function supervision(env: Record<string, string | undefined>, pid: number, container: boolean): "service" | "container" | null {
	if (env.PIM_COMPUTER_TOKEN_FILE) return "service";
	return container || pid === 1 ? "container" : null;
}

/**
 * What your Pim serves as pim-computer, when it isn't the program in `running`
 * (a file): the program text. Null when it is the same, or what the Pim
 * answered isn't a program, so a computer asked to update restarts only when
 * restarting would run something new.
 */
export async function newerProgram(url: string, running: string, fetcher: typeof fetch = fetch): Promise<string | null> {
	try {
		const response = await fetcher(`${url.replace(/\/+$/, "")}/pim-computer.ts`, { signal: AbortSignal.timeout(30_000) });
		if (!response.ok) return null;
		const text = await response.text();
		if (text.trim() === "" || text.trimStart().startsWith("<")) return null;
		const current = await fs.readFile(running);
		return sha256(Buffer.from(text)) === sha256(current) ? null : text;
	} catch {
		return null;
	}
}

// Run as a program, not when tests import `handle`.
if (typeof process !== "undefined" && process.argv?.[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) void main();
