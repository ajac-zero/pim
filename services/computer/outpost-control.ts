/**
 * Platform-neutral Outpost control plane for the TypeScript engine (`pim-computer.ts`).
 *
 * Tracks truthful per-capability availability (`supported`, `enabled`, `permission_blocked`,
 * `temporarily_unavailable`, `disabled`, `unsupported`), enforces local pause and local
 * permission revocation (always overriding cached server approvals), fences stale session epochs,
 * tracks active task process groups so Stop kills ONLY the task's own process group (never
 * unrelated user apps), and maintains a durable local receipt journal (`0700` dir, `0600` file)
 * to prevent duplicate side effects while leaving interrupted outcomes truthfully `unknown`.
 */
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export type OutpostCapabilityName =
	| "files"
	| "exec"
	| "terminal"
	| "browser"
	| "desktop_read"
	| "desktop_control"
	| "desktop_stream"
	| "apps"
	| "triggers";

export type CapabilityStatus =
	| "supported"
	| "enabled"
	| "permission_blocked"
	| "temporarily_unavailable"
	| "disabled"
	| "unsupported";

export type CapabilityAdvertisementEntry = {
	readonly status: CapabilityStatus;
	readonly reason?: string;
};

export type CapabilityAdvertisement = Record<OutpostCapabilityName, CapabilityAdvertisementEntry>;

export type OutpostAvailability =
	| "online"
	| "paused"
	| "permission_blocked"
	| "locked"
	| "sleeping"
	| "offline";

export type OutpostPermissions = {
	screenRecording: boolean;
	accessibility: boolean;
	appManagement: boolean;
	chromePath: string | null;
};

export type ActiveTask = {
	readonly taskId: string;
	readonly capability?: OutpostCapabilityName;
	readonly description: string;
	readonly agent?: string;
	pgid?: number;
	readonly abort: AbortController;
	readonly startedAt: number;
};

export type ReceiptState = "started" | "completed" | "failed" | "unknown";

export type ReceiptRecord = {
	readonly operationId: string;
	readonly outpostId: string;
	readonly capability: string;
	readonly summary: string;
	readonly state: ReceiptState;
	readonly timestampMs: number;
	readonly outcome?: string;
};

const ALL_CAPABILITIES: readonly OutpostCapabilityName[] = [
	"files",
	"exec",
	"terminal",
	"browser",
	"desktop_read",
	"desktop_control",
	"desktop_stream",
	"apps",
	"triggers",
];

/** Masks Pim computer tokens and common inline credentials before writing to receipts or logs. */
export function redactSecrets(input: string): string {
	let out = input.replace(/pimc_[A-Za-z0-9_.-]+/g, "pimc_[REDACTED]");
	// URLs with embedded user:pass@ credentials (e.g. https://user:pass@host, postgres://u:p@host).
	out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/@'"]+:[^\s/@'"]+)@/gi, "$1[REDACTED]@");
	// Sensitive HTTP headers passed via -H / --header (single-quoted, double-quoted, or unquoted).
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
	// Standalone Authorization header values (Basic, Bearer, Token, Digest, etc.).
	out = out.replace(
		/\b(Authorization\s*:\s*(?:(?:Bearer|Basic|Token|Digest|ApiKey|OAuth)\s+)?)(?!pimc_\[REDACTED\])(?!\[REDACTED\])[^\s'"]+/gi,
		"$1[REDACTED]",
	);
	// Basic auth flags: -u user:pass and --user user:pass / --user=user:pass.
	out = out.replace(
		/((?:^|\s)-u\s+)(?:'[^'\s]*:[^']*'|"[^"\s]*:[^"]*"|[^\s'"]+:[^\s'"]+)/g,
		"$1[REDACTED]",
	);
	out = out.replace(
		/((?:^|\s)--user(?:=|\s+))(?:'[^']*'|"[^"]*"|\S+)/gi,
		"$1[REDACTED]",
	);
	// Secret CLI flags (--password, --token, --api-key, --secret, etc.) including long hex/base64 values.
	out = out.replace(
		/((?:^|\s)--(?:(?:access|auth|bearer|refresh|client|api|private|master|session|user|app|bot|device|personal)[-_])?(?:password|passwd|pass|token|api[-_]?key|apikey|secret)(?:=|\s+))(?!pimc_\[REDACTED\])(?!\[REDACTED\])(?:'[^']*'|"[^"]*"|\S+)/gi,
		"$1[REDACTED]",
	);
	// Standalone Bearer tokens.
	out = out.replace(/\b(Bearer\s+)(?!pimc_\[REDACTED\])(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]");
	// Inline KEY=value credential assignments.
	out = out.replace(
		/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|AUTH_KEY|PRIVATE_KEY)[A-Za-z0-9_]*)=(?!pimc_\[REDACTED\])(?!\[REDACTED\])("[^"]*"|'[^']*'|\S+)/gi,
		"$1=[REDACTED]",
	);
	return out;
}

/** Produces a short, single-line, redacted summary suitable for menu-bar status and receipt journals. */
export function sanitizeTaskSummary(input: string, maxLength = 100): string {
	const firstLine = input
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0) ?? "";
	const collapsed = redactSecrets(firstLine).replace(/\s+/g, " ").trim();
	if (collapsed.length <= maxLength) return collapsed;
	return `${collapsed.slice(0, Math.max(1, maxLength - 1))}…`;
}

/**
 * Explicit allowlist of safe user-session variables inherited by agent-spawned shells,
 * background app processes, PTY terminals, and browsers on macOS (`darwin`).
 * Nothing outside this list (including `PIM_MACOS_HELPER_BIN`, `PIM_OUTPOST_IPC_SOCKET`,
 * `PIM_COMPUTER_TOKEN`, `PIM_COMPUTER_TOKEN_FILE`, `PIM_KEYCHAIN_ACCOUNT`, or any other
 * outpost-internal or credential-adjacent variable) is ever inherited by default.
 */
export const DARWIN_CHILD_ENV_ALLOWLIST = [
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

/** Outpost-internal and credential-adjacent variables scrubbed as defense in depth on darwin. */
export const OUTPOST_INTERNAL_ENV_KEYS = new Set<string>([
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
 * agent commands, app scripts, and interactive PTY terminals. Never reads the user's login `$SHELL`,
 * because non-POSIX shells such as `fish` reject POSIX shell syntax and the `pim()` control prelude.
 */
export function resolvePosixShell(): string {
	return fsSync.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
}

/**
 * Appends the standard per-user and Homebrew locations to a PATH that lacks them.
 * Explicit entries keep their order and come first; nothing is duplicated, so
 * augmenting an already-augmented PATH changes nothing. A GUI-launched Outpost
 * inherits LaunchServices' short system PATH (no shell startup files run), which
 * lacks `~/.local/bin` — where per-user tools such as `muse` live — so children
 * spawned through the darwin builders augment deterministically instead of
 * relying on whoever launched the engine. (Mirrors `augmentDarwinPath` in
 * pim-computer.ts and `OutpostChildEnvironment` in the Swift app.)
 */
export function augmentDarwinPath(pathValue: string | undefined, home: string | undefined): string {
	const additions = [
		...(home ? [`${home.replace(/\/+$/, "")}/.local/bin`] : []),
		"/opt/homebrew/bin",
		"/opt/homebrew/sbin",
		"/usr/local/bin",
		"/usr/bin",
		"/bin",
		"/usr/sbin",
		"/sbin",
	];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of [...(pathValue ?? "").split(":"), ...additions]) {
		const entry = raw; // preserved verbatim (no trim): only the dup key drops trailing slashes
		if (!entry) continue;
		const key = entry.length > 1 ? entry.replace(/\/+$/, "") : entry;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(entry);
	}
	return out.join(":");
}

/**
 * Builds an allowlist-based environment for every agent-spawned shell, background process,
 * interactive PTY terminal, and browser on macOS (`darwin`).
 */
export function buildDarwinChildEnv(
	sourceEnv: NodeJS.ProcessEnv = process.env,
	extra?: Record<string, string | undefined>,
	unset?: readonly string[],
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of DARWIN_CHILD_ENV_ALLOWLIST) {
		const value = sourceEnv[key];
		if (typeof value === "string") out[key] = value;
	}
	out.PATH = augmentDarwinPath(sourceEnv.PATH, sourceEnv.HOME ?? os.homedir());
	if (unset) {
		for (const key of unset) delete out[key];
	}
	if (extra) {
		for (const [key, value] of Object.entries(extra)) {
			if (OUTPOST_INTERNAL_ENV_KEYS.has(key)) continue;
			if (typeof value === "string") out[key] = value;
		}
	}
	return out;
}

/** Whether a candidate folder path is the bare home directory or filesystem root, which must never be auto-exported. */
export function isDisallowedAutoRoot(folderPath: string, homeDir: string = os.homedir()): boolean {
	const normalized = path.resolve(folderPath);
	const normalizedHome = path.resolve(homeDir);
	return normalized === path.sep || normalized === normalizedHome;
}

/** Maps a `pim-computer` RPC op name to the Outpost capability that governs it. */
export function capabilityForOp(op: string, args: Record<string, unknown> = {}): OutpostCapabilityName | null {
	if (op === "ping") return null;
	if (op === "exec" || op === "terminal_read") return "exec";
	// Coding workspaces on this machine run commands as the machine's user, so the exec capability (and a local pause) governs them all.
	if (op.startsWith("coding_ws_")) return "exec";
	if (op.startsWith("pty_")) return "terminal";
	if (op.startsWith("browser_")) return "browser";
	if (op.startsWith("app_")) return "apps";
	if (op === "screen_open" || op === "screen_close" || op === "screen_clipboard") return "desktop_stream";
	if (op === "driver") {
		const tool = typeof args.tool === "string" ? args.tool : "";
		if (tool === "get_desktop_state" || tool === "list_apps" || tool === "get_window_state") return "desktop_read";
		return "desktop_control";
	}
	if (op === "displays_list" || op === "display_control") return "desktop_control";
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
		op === "watch" ||
		op === "unwatch" ||
		op === "unwatch_all" ||
		op.startsWith("static_") ||
		op.startsWith("skills_")
	) {
		return "files";
	}
	return null;
}

export type OutpostControlOptions = {
	readonly outpostId?: string;
	readonly platform?: NodeJS.Platform;
	readonly headless?: boolean;
	readonly grantedRoots?: readonly string[];
	readonly enabledCapabilities?: ReadonlySet<OutpostCapabilityName>;
	readonly permissions?: OutpostPermissions;
	readonly desktopSupported?: boolean;
	readonly terminalSupported?: boolean;
	readonly appsSupported?: boolean;
	readonly triggersSupported?: boolean;
	readonly onStateChange?: () => void;
};

export class OutpostControl {
	readonly #outpostId: string;
	readonly #platform: NodeJS.Platform;
	#headless: boolean;
	#grantedRoots: string[];
	#enabled: Set<OutpostCapabilityName>;
	#localRevocations = new Set<OutpostCapabilityName>();
	#permissions: OutpostPermissions;
	readonly #desktopSupported: boolean;
	readonly #terminalSupported: boolean;
	readonly #appsSupported: boolean;
	readonly #triggersSupported: boolean;
	readonly #onStateChange?: () => void;

	#paused = false;
	#screenLocked = false;
	#sleeping = false;
	#loggedOut = false;
	#epoch = 1;
	readonly #tasks = new Map<string, ActiveTask>();

	constructor(options: OutpostControlOptions = {}) {
		this.#outpostId = options.outpostId ?? "local";
		this.#platform = options.platform ?? process.platform;
		this.#headless = options.headless ?? false;
		this.#grantedRoots = [...(options.grantedRoots ?? [])];
		this.#enabled = new Set(options.enabledCapabilities ?? ALL_CAPABILITIES);
		this.#permissions = {
			screenRecording: options.permissions?.screenRecording ?? (this.#platform !== "darwin"),
			accessibility: options.permissions?.accessibility ?? (this.#platform !== "darwin"),
			appManagement: options.permissions?.appManagement ?? (this.#platform !== "darwin"),
			chromePath: options.permissions?.chromePath ?? null,
		};
		this.#desktopSupported = options.desktopSupported ?? !this.#headless;
		this.#terminalSupported = options.terminalSupported ?? true;
		this.#appsSupported = options.appsSupported ?? true;
		this.#triggersSupported = options.triggersSupported ?? true;
		this.#onStateChange = options.onStateChange;
	}

	get outpostId(): string {
		return this.#outpostId;
	}

	get epoch(): number {
		return this.#epoch;
	}

	get paused(): boolean {
		return this.#paused;
	}

	get headless(): boolean {
		return this.#headless;
	}

	get grantedRoots(): readonly string[] {
		return this.#grantedRoots;
	}

	setPaused(paused: boolean): number {
		if (this.#paused !== paused) {
			this.#paused = paused;
			this.#epoch += 1;
			this.#onStateChange?.();
		}
		return this.#epoch;
	}

	setScreenLocked(locked: boolean): number {
		if (this.#screenLocked !== locked) {
			this.#screenLocked = locked;
			this.#epoch += 1;
			this.#onStateChange?.();
		}
		return this.#epoch;
	}

	setSleeping(sleeping: boolean): number {
		if (this.#sleeping !== sleeping) {
			this.#sleeping = sleeping;
			this.#epoch += 1;
			this.#onStateChange?.();
		}
		return this.#epoch;
	}

	setLoggedOut(loggedOut: boolean): number {
		if (this.#loggedOut !== loggedOut) {
			this.#loggedOut = loggedOut;
			this.#epoch += 1;
			this.#onStateChange?.();
		}
		return this.#epoch;
	}

	setHeadless(headless: boolean): void {
		if (this.#headless !== headless) {
			this.#headless = headless;
			this.#epoch += 1;
			this.#onStateChange?.();
		}
	}

	setGrantedRoots(roots: readonly string[]): void {
		this.#grantedRoots = [...roots];
		this.#epoch += 1;
		this.#onStateChange?.();
	}

	updatePermissions(permissions: Partial<OutpostPermissions>): void {
		const lost =
			(this.#permissions.screenRecording && permissions.screenRecording === false) ||
			(this.#permissions.accessibility && permissions.accessibility === false) ||
			(this.#permissions.appManagement && permissions.appManagement === false);
		this.#permissions = { ...this.#permissions, ...permissions };
		if (lost) this.#epoch += 1;
		this.#onStateChange?.();
	}

	/** Local revocation ALWAYS wins over any cached server approval or grant. */
	revokeLocally(capability: OutpostCapabilityName): number {
		this.#localRevocations.add(capability);
		this.#epoch += 1;
		this.#onStateChange?.();
		return this.#epoch;
	}

	restoreLocalGrant(capability: OutpostCapabilityName): void {
		this.#localRevocations.delete(capability);
		this.#onStateChange?.();
	}

	bumpEpoch(): number {
		this.#epoch += 1;
		this.#onStateChange?.();
		return this.#epoch;
	}

	/** Advances the local session epoch monotonically to match the authoritative native host. */
	syncEpoch(epoch: number): number {
		if (Number.isInteger(epoch) && epoch > this.#epoch) {
			this.#epoch = epoch;
			this.#onStateChange?.();
		}
		return this.#epoch;
	}

	/** Atomically synchronizes `paused` and `epoch` from the authoritative native host without double-bumping. */
	syncHostState(paused: boolean | undefined, epoch: number | null): number {
		let changed = false;
		if (typeof paused === "boolean" && this.#paused !== paused) {
			this.#paused = paused;
			changed = true;
		}
		if (epoch !== null && Number.isInteger(epoch) && epoch !== this.#epoch) {
			this.#epoch = epoch;
			changed = true;
		}
		if (changed) this.#onStateChange?.();
		return this.#epoch;
	}

	/** Directly adopts the host epoch to realign after a stale-epoch mismatch (host is authoritative). */
	adoptEpoch(epoch: number): number {
		if (Number.isInteger(epoch)) {
			if (this.#epoch !== epoch) {
				this.#epoch = epoch;
				this.#onStateChange?.();
			}
		}
		return this.#epoch;
	}

	availability(): OutpostAvailability {
		if (this.#paused) return "paused";
		if (this.#sleeping) return "sleeping";
		if (this.#screenLocked || this.#loggedOut) return "locked";
		if (!this.#headless && this.#desktopSupported && this.#platform === "darwin") {
			const wantsScreen = this.#enabled.has("desktop_read") || this.#enabled.has("desktop_stream");
			const wantsControl = this.#enabled.has("desktop_control");
			const wantsApps = this.#enabled.has("apps");
			if (
				(wantsScreen && !this.#permissions.screenRecording) ||
				(wantsControl && !this.#permissions.accessibility) ||
				(wantsApps && !this.#permissions.appManagement)
			) {
				return "permission_blocked";
			}
		}
		return "online";
	}

	capabilities(): CapabilityAdvertisement {
		const out = {} as CapabilityAdvertisement;
		for (const cap of ALL_CAPABILITIES) out[cap] = this.#evaluate(cap);
		return out;
	}

	#evaluate(cap: OutpostCapabilityName): CapabilityAdvertisementEntry {
		if (this.#localRevocations.has(cap)) {
			return { status: "permission_blocked", reason: `Local permission for ${cap} was revoked` };
		}
		if (!this.#enabled.has(cap)) {
			return { status: "disabled", reason: `Disabled in Outpost settings` };
		}
		if (this.#paused) {
			return { status: "temporarily_unavailable", reason: "Outpost access is paused locally" };
		}
		if (this.#sleeping) {
			return { status: "temporarily_unavailable", reason: "Machine is asleep" };
		}
		if (this.#loggedOut) {
			return { status: "temporarily_unavailable", reason: "User session is logged out" };
		}
		switch (cap) {
			case "files":
				if (this.#grantedRoots.length === 0) {
					return { status: "permission_blocked", reason: "No user-selected folder roots are granted" };
				}
				return { status: "enabled" };
			case "exec":
				return { status: "enabled" };
			case "terminal":
				return this.#terminalSupported
					? { status: "enabled" }
					: { status: "unsupported", reason: "Interactive terminal is not available on this outpost" };
			case "browser":
				return this.#permissions.chromePath
					? { status: "enabled", reason: "Agent-owned Chrome profile (Safari is desktop-control only)" }
					: { status: "unsupported", reason: "Google Chrome or Chromium not found (Safari is desktop-control only)" };
			case "desktop_read":
			case "desktop_stream":
				if (this.#headless || !this.#desktopSupported) {
					return { status: "unsupported", reason: this.#headless ? "Headless outpost mode" : "No desktop available" };
				}
				if (this.#screenLocked) {
					return { status: "temporarily_unavailable", reason: "Screen is locked" };
				}
				if (this.#platform === "darwin" && !this.#permissions.screenRecording) {
					return { status: "permission_blocked", reason: "Screen Recording permission required in System Settings" };
				}
				return { status: "enabled" };
			case "desktop_control":
				if (this.#headless || !this.#desktopSupported) {
					return { status: "unsupported", reason: this.#headless ? "Headless outpost mode" : "No desktop available" };
				}
				if (this.#screenLocked) {
					return { status: "temporarily_unavailable", reason: "Screen is locked" };
				}
				if (this.#platform === "darwin" && !this.#permissions.accessibility) {
					return { status: "permission_blocked", reason: "Accessibility permission required in System Settings" };
				}
				return { status: "enabled" };
			case "apps":
				if (this.#appsSupported) {
					if (this.#platform === "darwin" && !this.#permissions.appManagement) {
						return { status: "permission_blocked", reason: "App Management permission required in System Settings" };
					}
					return { status: "enabled" };
				}
				return { status: "unsupported", reason: "App supervision is not enabled on this outpost" };
			case "triggers":
				return this.#triggersSupported
					? { status: "enabled" }
					: { status: "unsupported", reason: "Trigger observers are not enabled on this outpost" };
		}
	}

	/**
	 * Verifies whether an incoming RPC op may execute locally. Returns null when allowed, or
	 * `{ code, message }` when refused due to pause, local revocation, missing permission, lock/sleep,
	 * wrong outpost binding, or stale epoch.
	 */
	checkCall(
		op: string,
		args: Record<string, unknown> = {},
	): { readonly code: string; readonly message: string } | null {
		if (typeof args.outpostId === "string" && args.outpostId !== "" && args.outpostId !== this.#outpostId) {
			return { code: "EACCES", message: `Call is bound to outpost ${args.outpostId}, not ${this.#outpostId}` };
		}
		if (typeof args.expectedEpoch === "number" && args.expectedEpoch !== this.#epoch) {
			return { code: "ESTALE", message: `Stale session epoch ${args.expectedEpoch}; current epoch is ${this.#epoch}` };
		}
		const cap = capabilityForOp(op, args);
		if (!cap) return null;
		if (this.#paused) {
			return { code: "EPAUSED", message: "Outpost access is paused locally" };
		}
		if (this.#localRevocations.has(cap)) {
			return { code: "EACCES", message: `Local permission for ${cap} was revoked` };
		}
		const state = this.#evaluate(cap);
		if (state.status !== "enabled") {
			// Unsupported capabilities fall through to pim-computer's canonical ENOSYS/status handlers
			// so existing Linux, headless, and browser_status contracts stay unchanged.
			if (state.status === "unsupported") return null;
			const code =
				state.status === "permission_blocked" || state.status === "disabled"
					? "EACCES"
					: "EAGAIN";
			return { code, message: state.reason ?? `Capability ${cap} is ${state.status}` };
		}
		return null;
	}

	registerTask(task: ActiveTask): void {
		this.#tasks.set(task.taskId, task);
		this.#onStateChange?.();
	}

	/** Attaches a spawned process group ID to an already-registered task; returns false if the task was already cancelled/cleared. */
	attachTaskPgid(taskId: string, pgid: number): boolean {
		const task = this.#tasks.get(taskId);
		if (!task) return false;
		task.pgid = pgid;
		return true;
	}

	clearTask(taskId: string): void {
		if (this.#tasks.delete(taskId)) this.#onStateChange?.();
	}

	activeTasks(): readonly ActiveTask[] {
		return [...this.#tasks.values()];
	}

	/**
	 * Stops ONLY active agent tasks' own process groups (`-pgid`) and aborts their signals.
	 * Never touches unrelated user apps, and bumps the session epoch to fence stale follow-ups.
	 */
	stopCurrentTasks(graceMs = 300): { readonly stoppedTaskIds: string[]; readonly epoch: number } {
		const stoppedTaskIds: string[] = [];
		const pgids: number[] = [];
		for (const task of this.#tasks.values()) {
			stoppedTaskIds.push(task.taskId);
			task.abort.abort(new Error("Stopped by user"));
			if (typeof task.pgid === "number" && task.pgid > 0) {
				pgids.push(task.pgid);
				try {
					process.kill(-task.pgid, "SIGTERM");
				} catch {}
			}
		}
		this.#tasks.clear();
		this.#epoch += 1;
		if (pgids.length > 0) {
			const timer = setTimeout(() => {
				for (const pgid of pgids) {
					try {
						process.kill(-pgid, "SIGKILL");
					} catch {}
				}
			}, graceMs);
			timer.unref();
		}
		this.#onStateChange?.();
		return { stoppedTaskIds, epoch: this.#epoch };
	}
}

/**
 * Durable append-only local receipt journal (`0700` directory, `0600` JSONL file).
 * Prevents duplicate side effects on retries and promotes interrupted `started` entries to
 * `unknown` on reload so ambiguous outcomes are never silently re-executed.
 */
export class LocalReceiptJournal {
	readonly #filePath: string;
	readonly #entries = new Map<string, ReceiptRecord>();

	constructor(filePath: string) {
		this.#filePath = filePath;
		this.#loadSync();
	}

	#loadSync(): void {
		if (!fsSync.existsSync(this.#filePath)) return;
		const text = fsSync.readFileSync(this.#filePath, "utf8");
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			try {
				const parsed = JSON.parse(line) as ReceiptRecord;
				if (typeof parsed.operationId === "string") this.#entries.set(parsed.operationId, parsed);
			} catch {}
		}
		// Any entry still marked `started` when reloading after restart has an unknown outcome.
		for (const [opId, entry] of this.#entries) {
			if (entry.state === "started") {
				const unknown: ReceiptRecord = {
					...entry,
					state: "unknown",
					timestampMs: Date.now(),
					outcome: "Process restarted before completion; outcome unknown",
				};
				this.#entries.set(opId, unknown);
				this.#appendSync(unknown);
			}
		}
	}

	begin(
		operationId: string,
		outpostId: string,
		capability: string,
		summary: string,
	): { readonly decision: "proceed" } | { readonly decision: "duplicate_completed" | "unknown_prior_outcome"; readonly entry: ReceiptRecord } {
		const existing = this.#entries.get(operationId);
		if (existing) {
			if (existing.state === "completed") return { decision: "duplicate_completed", entry: existing };
			if (existing.state === "started" || existing.state === "unknown") {
				return { decision: "unknown_prior_outcome", entry: existing };
			}
		}
		const record: ReceiptRecord = {
			operationId,
			outpostId,
			capability,
			summary: redactSecrets(summary),
			state: "started",
			timestampMs: Date.now(),
		};
		this.#entries.set(operationId, record);
		this.#appendSync(record);
		return { decision: "proceed" };
	}

	finish(operationId: string, state: ReceiptState, outcome?: string): void {
		const existing = this.#entries.get(operationId);
		if (!existing) return;
		const updated: ReceiptRecord = {
			...existing,
			state,
			timestampMs: Date.now(),
			...(outcome !== undefined ? { outcome: redactSecrets(outcome) } : {}),
		};
		this.#entries.set(operationId, updated);
		this.#appendSync(updated);
	}

	get(operationId: string): ReceiptRecord | undefined {
		return this.#entries.get(operationId);
	}

	recent(limit = 50): ReceiptRecord[] {
		return [...this.#entries.values()].slice(-limit).reverse();
	}

	#appendSync(record: ReceiptRecord): void {
		const dir = path.dirname(this.#filePath);
		fsSync.mkdirSync(dir, { recursive: true, mode: 0o700 });
		fsSync.chmodSync(dir, 0o700);
		const fd = fsSync.openSync(this.#filePath, fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_APPEND, 0o600);
		try {
			fsSync.fchmodSync(fd, 0o600);
			fsSync.writeSync(fd, `${JSON.stringify(record)}\n`);
			fsSync.fsyncSync(fd);
		} finally {
			fsSync.closeSync(fd);
		}
	}

	/** Async helper to verify directory permissions stay strictly `0700`. */
	async ensureSecureDir(): Promise<void> {
		const dir = path.dirname(this.#filePath);
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		await fs.chmod(dir, 0o700);
	}
}
