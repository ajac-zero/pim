#!/usr/bin/env node
/**
 * `pim`: the command a terminal on a PimOS computer uses to reach the person's web chats (docs/pimos-hooks.md). It writes one JSON line to the hook daemon's Unix socket
 * (`$PIM_OS_SOCK`, services/computer/pimos-hooks.ts) and reads its answer, and does nothing else that needs Pim, so it starts in a few milliseconds. It takes where it is
 * from the environment: `PIM_CHAT_ID` and `PIM_AGENT_ID` name the chat and the agent the terminal belongs to, `TMUX_PANE` the pane, and `PIM_LAST_EXIT`, which
 * `pimos-shell-hook.sh` keeps, the status of the command before this one.
 *
 * Node's strip-only TypeScript, no dependencies, so `#!/usr/bin/env node` is all it needs.
 */
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const DEFAULT_SOCKET = "/tmp/pimos-hooks.sock";
const DEFAULT_WORKTREES = "/workspace/.worktrees";
const SCROLLBACK_LINES = 60;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const USAGE = `pim: reach your web chats from this terminal.

Usage:
  pim send <message>                  Say something in the linked chat (--level info|success|warn|error).
  pim attach <path> [caption]         Attach a file from /workspace to the linked chat.
  pim ask [@agent] <prompt>           Ask the chat's agent, or another agent in a new chat, about this terminal: it sends the prompt with
                                      the directory, the last exit status (--exit-code N) and the last ${SCROLLBACK_LINES} lines of the tmux pane.
  pim done                            Mark the linked chat Done, when there is nothing for the person in it: it marks
                                      nothing unread and sends no notification.
  pim open <target>                   Show something in the web app: a /workspace file, a URL such as
                                      http://127.0.0.1:3000, tmux:<session>[:<pane>] or desktop[:<workspace>].
  pim approve <title> [--detail text] Wait for you to approve or deny in the web app; exits 0 when approved, 1 when
                                      denied or when it times out (--timeout seconds, default 600).
  pim worktree <name> [--repo dir] [--branch name]
                                      Make, or reuse, a git worktree at /workspace/.worktrees/<name> and print its
                                      path, so parallel agents never share a git index.
  pim sessions                        List the tmux sessions of this computer (tmux -L pimos) and whether each is attached.
  pim desktop reset                   Put the desktop back as it first was: removes ~/.config/xfce4 and ~/.config/labwc, which the
                                      next desktop that starts is given new defaults for (your own settings in them are lost).
  pim event <kind> [json]             Send a pimos.cmd.done, pimos.port.opened or pimos.pane.bell event (for hooks).
  pim --help                          This text.

Where: --chat <id> and --agent <id> override PIM_CHAT_ID and PIM_AGENT_ID. The hook daemon is at $PIM_OS_SOCK (default ${DEFAULT_SOCKET}).
`;

export type CliIo = {
	env: Record<string, string | undefined>;
	cwd: string;
	stdout(text: string): void;
	stderr(text: string): void;
	/** The text of standard input, for `pim send -`. */
	stdin?: () => Promise<string>;
};

class Usage extends Error {}
class Failure extends Error {}

/** Writes one hook to the daemon and waits for its one answer line. */
export function callHook(socketPath: string, hook: Record<string, unknown>, timeoutMs = 30_000): Promise<{ ok: boolean; result?: unknown; error?: string }> {
	return new Promise((resolve, reject) => {
		const socket = net.connect(socketPath);
		let buffered = "";
		const timer = setTimeout(() => (socket.destroy(), reject(new Failure("pim: Pim did not answer in time."))), timeoutMs);
		const done = (fn: () => void) => (clearTimeout(timer), fn());
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify(hook)}\n`));
		socket.on("data", (chunk: string) => {
			buffered += chunk;
			const newline = buffered.indexOf("\n");
			if (newline < 0) return;
			socket.destroy();
			done(() => {
				try {
					resolve(JSON.parse(buffered.slice(0, newline)));
				} catch {
					reject(new Failure("pim: the hook daemon answered something that is not JSON."));
				}
			});
		});
		socket.on("error", (error: NodeJS.ErrnoException) => done(() => reject(new Failure(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? `pim: cannot reach the PimOS hook daemon at ${socketPath} (set PIM_OS_SOCK).` : `pim: ${error.message}`))));
		socket.on("close", () => done(() => reject(new Failure("pim: the hook daemon closed the connection without answering."))));
	});
}

const run_ = (command: string, args: string[], options: { cwd?: string; env: Record<string, string | undefined> }): Promise<{ code: number; stdout: string; stderr: string; missing: boolean }> =>
	new Promise((resolve) => {
		execFile(command, args, { cwd: options.cwd, env: options.env as NodeJS.ProcessEnv, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
			const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1) : 0;
			resolve({ code, stdout, stderr, missing: (error as NodeJS.ErrnoException | null)?.code === "ENOENT" });
		});
	});

/** What `pim open` was asked to open, from how the argument looks. */
export function detectTarget(argument: string, cwd: string, home = "/"): Record<string, unknown> {
	const tmux = /^tmux:([^:]+)(?::(%?\d+))?$/.exec(argument);
	if (tmux) return { kind: "terminal", session: tmux[1], ...(tmux[2] ? { pane: tmux[2] } : {}) };
	const desktop = /^desktop(?::(.+))?$/.exec(argument);
	if (desktop) return { kind: "desktop", ...(desktop[1] ? { workspace: desktop[1] } : {}) };
	if (/^https?:\/\//i.test(argument)) return { kind: "app", url: argument };
	if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+/.test(argument)) return { kind: "app", url: `http://${argument.replace(/^0\.0\.0\.0/, "127.0.0.1")}` };
	if (/^(\/|\.\.?\/|~\/)/.test(argument) || existsSync(path.resolve(cwd, argument))) return { kind: "file", path: path.resolve(cwd, argument.startsWith("~/") ? path.join(home, argument.slice(2)) : argument) };
	throw new Usage(`pim open: I can't tell what "${argument}" is. Give a file, a URL, tmux:<session> or desktop.`);
}

const OPTIONS = {
	chat: { type: "string" },
	agent: { type: "string" },
	level: { type: "string" },
	"exit-code": { type: "string" },
	detail: { type: "string" },
	timeout: { type: "string" },
	repo: { type: "string" },
	branch: { type: "string" },
	help: { type: "boolean", short: "h" },
} as const;

/** Runs one `pim` command and returns its exit status: 0 done, 1 failed (or an approval that was not given), 2 used wrongly. */
export async function run(argv: string[], io: CliIo): Promise<number> {
	try {
		const parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
		const [command, ...words] = parsed.positionals;
		const values = parsed.values;
		if (values.help || !command || command === "help" || command === "--help") {
			io.stdout(USAGE);
			return command || values.help ? 0 : 2;
		}
		const socket = io.env.PIM_OS_SOCK || DEFAULT_SOCKET;
		const chatId = values.chat ?? io.env.PIM_CHAT_ID;
		const agentId = values.agent ?? io.env.PIM_AGENT_ID;
		const link = { ...(chatId ? { chatId } : {}), ...(agentId ? { agentId } : {}) };
		const asked = async (hook: Record<string, unknown>, timeoutMs?: number) => {
			const reply = await callHook(socket, hook, timeoutMs);
			if (!reply.ok) throw new Failure(`pim: ${reply.error ?? "Pim refused that."}`);
			return reply.result;
		};
		switch (command) {
			case "send": {
				let message = words.join(" ");
				if (message === "-" && io.stdin) message = (await io.stdin()).trim();
				if (!message) throw new Usage("pim send: say what to send, as in: pim send \"build finished\"");
				await asked({ action: "send", ...link, message, ...(values.level ? { level: values.level } : {}) });
				return 0;
			}
			case "attach": {
				const [file, ...caption] = words;
				if (!file) throw new Usage("pim attach: name a file, as in: pim attach report.pdf \"the report\"");
				await asked({ action: "attach", ...link, path: path.resolve(io.cwd, file), ...(caption.length ? { caption: caption.join(" ") } : {}) });
				return 0;
			}
			case "ask": {
				const target = words[0]?.startsWith("@") && words[0].length > 1 ? words.shift()!.slice(1) : undefined;
				const prompt = words.join(" ");
				if (!prompt) throw new Usage("pim ask: ask something, as in: pim ask @coder why did this fail?");
				const exit = values["exit-code"] ?? io.env.PIM_LAST_EXIT;
				if (exit !== undefined && !/^-?\d+$/.test(exit)) throw new Usage("pim ask: --exit-code is a whole number");
				let scrollback: string | undefined;
				if (io.env.TMUX) {
					const captured = await run_("tmux", ["capture-pane", "-p", "-S", `-${SCROLLBACK_LINES}`, ...(io.env.TMUX_PANE ? ["-t", io.env.TMUX_PANE] : [])], { env: io.env });
					if (captured.code === 0 && captured.stdout.trim()) scrollback = captured.stdout.replace(/\s+$/, "");
				}
				await asked({ action: "ask", ...link, ...(target ? { targetAgent: target } : {}), prompt, cwd: io.cwd, ...(exit !== undefined ? { exitCode: Number(exit) } : {}), ...(scrollback ? { scrollback } : {}) });
				return 0;
			}
			case "done": {
				if (!chatId) throw new Usage("pim done: this terminal is not linked to a chat; run it where PIM_CHAT_ID is set, or name one with --chat");
				await asked({ action: "done", chatId });
				return 0;
			}
			case "open": {
				if (words.length !== 1) throw new Usage("pim open: give one thing to open: a file, a URL, tmux:<session> or desktop");
				await asked({ action: "open", ...(chatId ? { chatId } : {}), target: detectTarget(words[0]!, io.cwd, io.env.HOME) });
				return 0;
			}
			case "approve": {
				const title = words.join(" ");
				if (!title) throw new Usage("pim approve: say what to approve, as in: pim approve \"Deploy to production\" --detail \"v2.3\"");
				const seconds = values.timeout === undefined ? 600 : Number(values.timeout);
				if (!Number.isFinite(seconds) || seconds < 1) throw new Usage("pim approve: --timeout is a number of seconds");
				const timeoutMs = Math.floor(seconds * 1000);
				const result = (await asked({ action: "approve", ...(chatId ? { chatId } : {}), title, detail: values.detail ?? "", timeoutMs }, timeoutMs + 30_000)) as { decision?: string } | null;
				const decision = result?.decision ?? "denied";
				io.stdout(`${decision}\n`);
				return decision === "approved" ? 0 : 1;
			}
			case "worktree":
				return await worktree(words, values, io);
			case "sessions":
				return await sessions(io);
			case "desktop":
				return await desktop(words, io);
			case "event": {
				const [kind, json] = words;
				if (!kind) throw new Usage("pim event: name the event, as in: pim event pimos.pane.bell '{\"session\":\"work\"}'");
				let payload: unknown = {};
				try {
					payload = json ? JSON.parse(json) : {};
				} catch {
					throw new Usage("pim event: the payload is JSON");
				}
				await asked({ action: "event", kind, payload });
				return 0;
			}
			default:
				throw new Usage(`pim: no command "${command}". Try pim --help.`);
		}
	} catch (error) {
		if (error instanceof Usage || (error as NodeJS.ErrnoException).code?.startsWith?.("ERR_PARSE_ARGS")) {
			io.stderr(`${(error as Error).message}\n`);
			return 2;
		}
		io.stderr(`${(error as Error).message}\n`);
		return 1;
	}
}

async function git(repo: string, args: string[], io: CliIo) {
	return run_("git", ["-C", repo, ...args], { env: io.env });
}

/** Makes `name`'s worktree of the repository, or finds the one made before, and prints its path. */
async function worktree(words: string[], values: { repo?: string | undefined; branch?: string | undefined }, io: CliIo): Promise<number> {
	const [name] = words;
	if (!name || words.length !== 1) throw new Usage("pim worktree: name the worktree, as in: pim worktree fix-login --repo /workspace/app");
	if (!NAME.test(name)) throw new Usage("pim worktree: a name is letters, digits, dots, dashes and underscores");
	const repoArg = path.resolve(io.cwd, values.repo ?? ".");
	const top = await git(repoArg, ["rev-parse", "--show-toplevel"], io);
	if (top.missing) throw new Failure("pim worktree: git is not installed.");
	if (top.code !== 0) throw new Failure(`pim worktree: ${repoArg} is not in a git repository.`);
	const repo = await fs.realpath(top.stdout.trim());
	const destination = path.join(io.env.PIM_WORKTREES_DIR || DEFAULT_WORKTREES, name);
	const listed = await git(repo, ["worktree", "list", "--porcelain"], io);
	const known = listed.stdout.split("\n").flatMap((line, index, lines) => (line.startsWith("worktree ") ? [{ path: line.slice(9), branch: lines.slice(index + 1, index + 5).find((one) => one.startsWith("branch "))?.slice(7).replace("refs/heads/", "") }] : []));
	const real = await fs.realpath(destination).catch(() => destination);
	const existing = known.find((one) => one.path === destination || one.path === real);
	if (existing) {
		if (values.branch && existing.branch !== values.branch) throw new Failure(`pim worktree: ${destination} is already a worktree, on ${existing.branch ?? "no branch"}, not ${values.branch}.`);
		io.stderr(`pim: reusing the worktree ${destination}\n`);
		io.stdout(`${destination}\n`);
		return 0;
	}
	if (existsSync(destination)) throw new Failure(`pim worktree: ${destination} exists and is not a worktree of ${repo}.`);
	const branch = values.branch ?? `pim/${name}`;
	if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) || branch.includes("..")) throw new Usage("pim worktree: that is not a branch name");
	await fs.mkdir(path.dirname(destination), { recursive: true });
	const exists = (await git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], io)).code === 0;
	const added = await git(repo, exists ? ["worktree", "add", destination, branch] : ["worktree", "add", "-b", branch, destination], io);
	if (added.code !== 0) throw new Failure(`pim worktree: git could not make it: ${added.stderr.trim()}`);
	io.stderr(`pim: made the worktree ${destination} on ${branch}\n`);
	io.stdout(`${destination}\n`);
	return 0;
}

/** The directories of the home's configuration that make up the desktop (displayd's seeded defaults, services/displayd/src/desktop.js). */
const DESKTOP_CONFIG = ["xfce4", "labwc"];

/** `pim desktop reset`: removes the desktop's configuration, so the next display that starts is seeded with the defaults again; a desktop that is open keeps what it loaded. */
async function desktop(words: string[], io: CliIo): Promise<number> {
	if (words.length !== 1 || words[0] !== "reset") throw new Usage("pim desktop: the command is `pim desktop reset`");
	const config = io.env.XDG_CONFIG_HOME || (io.env.HOME ? path.join(io.env.HOME, ".config") : undefined);
	if (!config) throw new Failure("pim desktop reset: neither XDG_CONFIG_HOME nor HOME is set.");
	const removed: string[] = [];
	for (const name of DESKTOP_CONFIG) {
		const directory = path.join(config, name);
		if (!existsSync(directory)) continue;
		await fs.rm(directory, { recursive: true, force: true });
		removed.push(directory);
	}
	if (removed.length === 0) io.stdout("The desktop has no settings of its own: it is already at its defaults.\n");
	else io.stdout(`Removed ${removed.join(" and ")}.\n`);
	io.stdout("The defaults come back when the next desktop starts; one that is open keeps what it loaded.\n");
	return 0;
}

/** Lists the sessions of the tmux server PimOS runs (`tmux -L pimos`), attached or not. */
async function sessions(io: CliIo): Promise<number> {
	const listed = await run_("tmux", ["-L", "pimos", "list-sessions", "-F", "#{session_name}\t#{session_attached}\t#{session_windows}"], { env: io.env });
	if (listed.missing) throw new Failure("pim sessions: tmux is not installed.");
	if (listed.code !== 0) {
		// No server running is no sessions, not a failure.
		if (/no server running|no sessions|error connecting/.test(listed.stderr)) return io.stdout("No sessions.\n"), 0;
		throw new Failure(`pim sessions: ${listed.stderr.trim() || "tmux failed"}`);
	}
	const rows = listed.stdout.trim().split("\n").filter(Boolean).map((line) => line.split("\t"));
	const width = Math.max(...rows.map((row) => row[0]!.length), 4);
	for (const [name, attached, windows] of rows) io.stdout(`${name!.padEnd(width)}  ${Number(attached) > 0 ? "attached" : "detached"}  ${windows} window${windows === "1" ? "" : "s"}\n`);
	if (rows.length === 0) io.stdout("No sessions.\n");
	return 0;
}

// Run as a program, not when tests import `run`.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
	const code = await run(process.argv.slice(2), {
		env: process.env,
		cwd: process.cwd(),
		stdout: (text) => void process.stdout.write(text),
		stderr: (text) => void process.stderr.write(text),
		stdin: async () => {
			const chunks: Buffer[] = [];
			for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
			return Buffer.concat(chunks).toString("utf8");
		},
	});
	process.exitCode = code;
}
