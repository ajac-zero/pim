import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Readable, type Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { GuestPty } from "./guest-terminal.ts";
import type { ExecArgs, ExecResult } from "./pim-computer.ts";

/** The session a terminal opens when none is named. */
export const DEFAULT_SESSION = "main";
/** tmux reads `.` and `:` in a target as separators, and the name is also shown in a tab. */
const SESSION_NAME = /^[A-Za-z0-9_-]{1,32}$/;
/** What a chat or agent id the hooks are told may look like, as it is put in an environment variable. */
const HOOK_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** What `$PIM_USER`, the name the shell prompt shows before `@pimos`, may hold: it is put in an environment variable and in a prompt. */
const PIM_USER_CHARS = /[^A-Za-z0-9._-]/g;
const DEFAULT_USER = "pim";
const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const NO_PROXY = "127.0.0.1,localhost,::1";
/** How long a closed terminal's helper has to hang up the tmux client before it is killed. */
const DETACH_MS = 3_000;

/**
 * What every session of the tmux server gets, as one command sequence: the mouse scrolls the history and selects text, a long
 * history, and a selection is sent to the Web Terminal as OSC 52, which the browser puts on the clipboard (computer-terminal.tsx).
 */
const SERVER_DEFAULTS = ["set-option", "-g", "mouse", "on", ";", "set-option", "-g", "history-limit", "50000", ";", "set-option", "-s", "set-clipboard", "on", ";", "set-option", "-g", "status", "off"];

/** The prompt's user name from `$PIM_USER`: its letters, digits, `.`, `_` and `-`, at most 32, or `pim` when none are left. */
export function promptUser(value: string | undefined): string {
	return (value ?? "").replace(PIM_USER_CHARS, "").slice(0, 32) || DEFAULT_USER;
}

export function checkSession(name: string): string {
	if (!SESSION_NAME.test(name)) throw new Error("A terminal session name is 1 to 32 letters, digits, - or _");
	return name;
}

export type PimOsOptions = {
	/** The real path of `/workspace`. */
	root: string;
	/** The shell's home, which keeps its dotfiles and tmux configuration: `/workspace/.home`, so they survive a rebuilt container. */
	home?: string;
	/** Where each agent's `$TMPDIR` is made. */
	agentTmp?: string;
	/** The public-only egress proxy commands are told to use. */
	proxyUrl?: string;
	/** The name of the tmux server's socket (`tmux -L`). */
	socket?: string;
	/** What commands inherit of this process's environment: `PATH` and the locale. Nothing else is passed on, so a command never sees this computer's token. */
	env?: NodeJS.ProcessEnv;
	log?: (message: string) => void;
};

type Run = { code: number; stdout: string; stderr: string };

/**
 * A managed computer that is a Linux container, not an emulated guest (`PIM_COMPUTER_BACKEND=pimos`): commands
 * run natively in `/workspace` as this process's unprivileged user, and Web Terminals are tmux sessions that keep
 * their processes when a view closes. The container is the boundary; see docs/operations.md.
 */
export class PimOsRuntime {
	readonly options: PimOsOptions;
	readonly home: string;
	readonly agentTmp: string;
	readonly socket: string;
	constructor(options: PimOsOptions) {
		this.options = options;
		this.home = options.home ?? path.join(options.root, ".home");
		this.agentTmp = options.agentTmp ?? "/tmp/pim-agents";
		this.socket = options.socket ?? "pimos";
	}
	/** Makes the home and the base of the agents' temporary folders, and gives a new home the shell's usual dotfiles. */
	async start(): Promise<void> {
		for (const dir of [this.home, path.join(this.home, ".config"), path.join(this.home, ".cache"), this.agentTmp]) {
			await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		}
		await fs.chmod(this.home, 0o700);
		// So a login shell has a prompt and a PATH that includes ~/.local/bin; only what is missing is copied, never over an edit.
		for (const file of await fs.readdir("/etc/skel").catch(() => [])) {
			await fs.copyFile(path.join("/etc/skel", file), path.join(this.home, file), fs.constants.COPYFILE_EXCL).catch(() => {});
		}
	}
	/** `PATH` with what people install into their home (mise's shims, then `~/.local/bin`) ahead of the system's, once. */
	path(inherited: string): string {
		const first = [path.join(this.home, ".local/share/mise/shims"), path.join(this.home, ".local/bin")];
		return [...new Set([...first, ...inherited.split(":").filter((dir) => dir !== "")])].join(":");
	}
	/**
	 * The environment of a command or terminal: `$TMPDIR` is the agent's own when `thread` names one. `thread` is the chat the command is for, so it is also `$PIM_CHAT_ID`, and
	 * `agent` is `$PIM_AGENT_ID`: where the `pim` command (docs/pimos-hooks.md) says which chat and agent it speaks for. `$PIM_OS_SOCK`, where the hook daemon listens, and `$PIM_USER`, the
	 * name the shell prompt shows (`<user>@pimos`, from /etc/bash.bashrc), are passed to every command and terminal; nothing else of this process's environment is.
	 */
	env(thread?: string, agent?: string): Record<string, string> {
		const inherited = this.options.env ?? process.env;
		const proxy = this.options.proxyUrl;
		const env: Record<string, string> = {
			PATH: this.path(inherited.PATH ?? DEFAULT_PATH),
			HOME: this.home,
			XDG_CONFIG_HOME: path.join(this.home, ".config"),
			XDG_CACHE_HOME: path.join(this.home, ".cache"),
			// mise (https://mise.jdx.dev) installs CLIs and runtimes into the home, so they outlast a rebuilt container.
			MISE_DATA_DIR: path.join(this.home, ".local/share/mise"),
			MISE_CONFIG_DIR: path.join(this.home, ".config/mise"),
			MISE_CACHE_DIR: path.join(this.home, ".cache/mise"),
			PIM_WORKSPACE: this.options.root,
			LANG: inherited.LANG ?? "C.UTF-8",
			PIM_USER: promptUser(inherited.PIM_USER),
			TERM: "xterm-256color",
			NO_PROXY: NO_PROXY,
			no_proxy: NO_PROXY,
			...(proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy } : {}),
		};
		for (const name of ["TZ", "SHELL", "USER", "LOGNAME", "PIM_CHROME", "PIM_OS_SOCK"]) if (inherited[name]) env[name] = inherited[name]!;
		if (thread && HOOK_ID.test(thread)) env.PIM_CHAT_ID = thread;
		if (agent && HOOK_ID.test(agent)) env.PIM_AGENT_ID = agent;
		if (thread) env.TMPDIR = path.join(this.agentTmp, /^[A-Za-z0-9_-]{1,64}$/.test(thread) ? thread : createHash("sha256").update(thread).digest("hex").slice(0, 32));
		return env;
	}
	async exec(args: ExecArgs, cwd: string): Promise<ExecResult> {
		const relative = path.relative(this.options.root, cwd);
		if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Working directory escapes /workspace");
		const env = this.env(args.thread, args.agent);
		if (env.TMPDIR) await fs.mkdir(env.TMPDIR, { recursive: true, mode: 0o700 });
		const { runCommand } = await import("./pim-computer.ts");
		// Everything the command gets is in `env`; nothing of this process's environment (its token, its URL) is inherited.
		return runCommand({ ...args, env: { ...env, ...args.env }, unset: Object.keys(process.env) }, cwd, this.options.root);
	}
	// ---- tmux: one server for the container, whose sessions are the Web Terminal's ----
	#tmux(args: string[]): Promise<Run> {
		return new Promise((resolve, reject) => {
			execFile("tmux", ["-L", this.socket, "-u", ...args], { env: this.env(), cwd: this.options.root, encoding: "utf8", timeout: 15_000 }, (error, stdout, stderr) => {
				const code = (error as { code?: unknown } | null)?.code;
				if (!error) resolve({ code: 0, stdout, stderr });
				else if (typeof code === "number") resolve({ code, stdout, stderr });
				else reject(new Error(`Cannot run tmux: ${error.message}`));
			});
		});
	}
	async listSessions(): Promise<string[]> {
		const result = await this.#tmux(["list-sessions", "-F", "#{session_name}"]);
		if (result.code !== 0) {
			// With no server (nothing was opened yet, or the last session ended) there are no sessions.
			if (/no server running|error connecting|no sessions/.test(result.stderr)) return [];
			throw new Error(`tmux: ${result.stderr.trim()}`);
		}
		return result.stdout.split("\n").filter((name) => name !== "");
	}
	/** Makes the session, with its shell in `/workspace`, unless it is already there; the first one starts the tmux server. */
	async ensureSession(name: string): Promise<void> {
		checkSession(name);
		// `=` makes the name exact; without it tmux takes a prefix of one.
		if ((await this.#tmux(["has-session", "-t", `=${name}`])).code === 0) {
			// A server another client started, such as the desktop's terminal, has not had the defaults yet.
			await this.#tmux(SERVER_DEFAULTS);
			return;
		}
		// A server that outlived this process has the variables of the one before it, so the session is given the current ones.
		const env = Object.entries(this.env()).flatMap(([key, value]) => (key === "TERM" ? [] : ["-e", `${key}=${value}`]));
		// One invocation, because a server with no session ends when its command sequence does, and the defaults come before the
		// session so its first pane gets the history limit.
		const made = await this.#tmux(["start-server", ";", ...SERVER_DEFAULTS, ";", "new-session", "-d", "-s", name, "-c", this.options.root, "-x", "200", "-y", "50", ...env]);
		if (made.code !== 0 && !/duplicate session/.test(made.stderr)) throw new Error(`Cannot start terminal session ${name}: ${made.stderr.trim()}`);
	}
	/** Ends the session and what runs in it; false when there was none. */
	async killSession(name: string): Promise<boolean> {
		checkSession(name);
		const result = await this.#tmux(["kill-session", "-t", `=${name}`]);
		if (result.code === 0) return true;
		if (/can't find session|no server running|error connecting/.test(result.stderr)) return false;
		throw new Error(`Cannot end terminal session ${name}: ${result.stderr.trim()}`);
	}
	/** A view of a session. Closing it detaches the tmux client, and what runs in the session goes on. */
	async openTerminal(cols: number, rows: number, session: string = DEFAULT_SESSION): Promise<GuestPty> {
		await this.ensureSession(checkSession(session));
		const helper = fileURLToPath(new URL("./pty-helper.py", import.meta.url));
		const child = spawn("python3", [helper, String(cols), String(rows), "tmux", "-L", this.socket, "-u", "new-session", "-A", "-s", session, "-c", this.options.root], {
			cwd: this.options.root,
			env: this.env(),
			stdio: ["pipe", "pipe", "pipe", "pipe"],
		});
		const control = child.stdio[3] as Writable;
		let size = `${cols} ${rows}`;
		let diagnostics = "";
		child.stderr!.setEncoding("utf8");
		child.stderr!.on("data", (text: string) => { diagnostics = (diagnostics + text).slice(-2_000); });
		for (const stream of [child.stdin!, control]) stream.on("error", () => {});
		const ended = new Promise<unknown>((resolve) => {
			child.on("error", (error) => { diagnostics += String(error); });
			child.on("close", (code, signal) => {
				if (diagnostics.trim()) this.options.log?.(`Terminal helper for ${session}: ${diagnostics.trim()}`);
				resolve({ type: "exit", code, signal });
			});
		});
		return {
			output: Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
			write: (data) => new Promise<void>((resolve, reject) => {
				if (child.stdin!.destroyed) return reject(new Error("Terminal closed"));
				child.stdin!.write(data, (error) => (error ? reject(error) : resolve()));
			}),
			resize: (nextCols, nextRows) => {
				const next = `${nextCols} ${nextRows}`;
				// The relay sends the size with every keystroke; the helper hears of a change only.
				if (next === size || control.destroyed) return;
				size = next;
				control.write(`${next}\n`);
			},
			close: async () => {
				child.stdin!.end();
				control.end();
				const kill = setTimeout(() => child.kill("SIGKILL"), DETACH_MS);
				try { await ended; } finally { clearTimeout(kill); }
			},
			ended,
		};
	}
	async close(): Promise<void> {}
}
