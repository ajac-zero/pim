/**
 * Host commands of the managed unkernel computer: programs that run on the computer's own machine (the container) when a guest process runs a name in
 * `/run/kw/bin`, so a startup-heavy CLI such as `gh` or `modal` starts natively instead of inside the emulated guest.
 *
 * Only the deployment's admin chooses them (the admin API, approved each time; `docs/reference.md`). The set is a manifest, `tools.json`, in the tools directory
 * (`PIM_UNKERNEL_TOOLS_DIR`), and every command in it is held to the same limits however it was added:
 *
 * - its name is a plain file name that is not a shell, its executable is not a shell or a general interpreter, and is not a file the guest can write;
 * - it runs with an environment made from nothing (never this process's, so never the computer's token), plus the variables its entry lists from the guest's own;
 * - it runs in `/workspace` or a folder of it, and reaches the network through the public-only egress proxy as far as the program honors its proxy settings;
 * - it ends when the guest process does.
 *
 * This is a guard against mistakes and a guest's casual reach, not a sandbox: the program runs with this process's user and files, so the admin approves only a program
 * they trust with that.
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { lookup } from "node:dns";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { isIP } from "node:net";
import * as path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isPublicAddress } from "./egress-proxy.ts";

/** The guest's view of a host command: what the unkernel SDK hands a handler, as far as this uses it. */
export type HostCommandContext = {
	readonly name: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly cwd: string;
	readonly uid: number;
	readonly stdin: ReadableStream<Uint8Array>;
	readonly stdout: WritableStream<Uint8Array | string>;
	readonly stderr: WritableStream<Uint8Array | string>;
	readonly signal: AbortSignal;
};
export type HostCommand = (ctx: HostCommandContext) => Promise<number | { exitCode?: number; signal?: string }>;

/** How a command's program got there. `path` registers a program already on this machine; the others fetch it into the tools directory, which removal empties again. */
export type InstallSpec =
	| { kind: "path"; path: string }
	| { kind: "npm"; package: string; bin?: string }
	| { kind: "uv"; package: string; bin?: string }
	| { kind: "download"; url: string; sha256: string; archive?: "tar.gz"; bin?: string };

export type HostCommandEntry = {
	name: string;
	/** The absolute path of the program (inside the tools directory when it was installed there). */
	executable: string;
	argsPrefix?: string[];
	/** The guest's environment variables the command may receive; nothing else of the guest's, and nothing of this process's, is passed. */
	envAllowlist?: string[];
	/** Runs only for guest processes of the guest's root user. */
	adminOnly?: boolean;
	install?: InstallSpec;
	addedAt: string;
};
/** What an admin asks for: the entry without what registering fills in. `install` says where the program comes from; `executable` registers one already here. */
export type HostCommandRequest = Pick<HostCommandEntry, "name" | "argsPrefix" | "envAllowlist" | "adminOnly"> & { executable?: string; install?: InstallSpec };

export const COMMAND_NAME = /^[A-Za-z0-9_+][A-Za-z0-9._+-]{0,63}$/;
const SHELLS = ["sh", "bash", "dash", "ash", "zsh", "ksh", "csh", "tcsh", "fish", "busybox"];
const RESERVED_NAMES = new Set(["kwcmd", "kwbox", "tools.json", ...SHELLS]);
/** Programs that run whatever they are told: registering one would hand the guest this machine. */
const GENERAL = new Set([...SHELLS, "env", "xargs", "sudo", "su", "nice", "nohup", "timeout", "strace"]);
const INTERPRETER = /^(python|pypy|ruby|perl|php|lua|node|nodejs|deno|bun|tclsh|wish)[\d.]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Variables that change how a program loads code or where it connects, or that this module sets itself. */
const ENV_FORBIDDEN = /^(PATH|HOME|PWD|OLDPWD|SHELL|IFS|ENV|BASH_ENV|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|PYTHON.*|PERL5?LIB|PERL5OPT|RUBY.*|GEM_.*|LD_.*|DYLD_.*|GCONV_PATH|LOCPATH|NLSPATH|MALLOC_.*|(HTTPS?|ALL|NO|FTP)_PROXY|(https?|all|no|ftp)_proxy|PIM_.*)$/;
const MAX_CONCURRENT = 8;
/** The most commands one computer registers. */
export const MAX_COMMANDS = 64;

export class HostCommandError extends Error {
	readonly code: "EINVAL" | "EEXIST" | "ENOENT" | "EUNSUPPORTED";
	constructor(code: "EINVAL" | "EEXIST" | "ENOENT" | "EUNSUPPORTED", message: string) {
		super(message);
		this.code = code;
	}
}
const invalid = (message: string) => new HostCommandError("EINVAL", message);

export function checkName(name: unknown): string {
	if (typeof name !== "string" || !COMMAND_NAME.test(name) || RESERVED_NAMES.has(name.toLowerCase())) {
		throw invalid(`A command name is 1 to 64 letters, digits, ".", "_", "+" or "-", not starting with "." or "-", and not kwcmd, kwbox, tools.json or a shell (${SHELLS.join(", ")}).`);
	}
	return name;
}

function strings(value: unknown, what: string, max: number, valid: (s: string) => boolean): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length > max || value.some((s) => typeof s !== "string" || s.length > 256 || s.includes("\0") || !valid(s))) throw invalid(`${what} must be a list of at most ${max} valid strings`);
	return value as string[];
}

/** An entry as the manifest or a request gives it, checked and with nothing else in it. */
export function parseEntry(raw: unknown): Pick<HostCommandEntry, "name" | "argsPrefix" | "envAllowlist" | "adminOnly"> & { executable?: string; install?: InstallSpec; addedAt?: string } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("A host command is an object");
	const r = raw as Record<string, unknown>;
	const name = checkName(r.name);
	const argsPrefix = strings(r.argsPrefix, "argsPrefix", 16, () => true);
	const envAllowlist = strings(r.envAllowlist, "envAllowlist", 32, (s) => ENV_NAME.test(s) && !ENV_FORBIDDEN.test(s));
	if (r.adminOnly !== undefined && typeof r.adminOnly !== "boolean") throw invalid("adminOnly must be true or false");
	if (r.executable !== undefined && (typeof r.executable !== "string" || !path.isAbsolute(r.executable) || r.executable.includes("\0"))) throw invalid("executable must be an absolute path");
	if (r.addedAt !== undefined && typeof r.addedAt !== "string") throw invalid("addedAt must be a time");
	return {
		name,
		...(r.executable !== undefined ? { executable: r.executable as string } : {}),
		...(argsPrefix ? { argsPrefix } : {}),
		...(envAllowlist ? { envAllowlist } : {}),
		...(r.adminOnly !== undefined ? { adminOnly: r.adminOnly as boolean } : {}),
		...(r.install !== undefined ? { install: parseInstall(r.install) } : {}),
		...(r.addedAt !== undefined ? { addedAt: r.addedAt as string } : {}),
	};
}

const NPM_PACKAGE = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(@[A-Za-z0-9][A-Za-z0-9._+-]*)?$/;
const UV_PACKAGE = /^[A-Za-z0-9][A-Za-z0-9._-]*(==[A-Za-z0-9][A-Za-z0-9._+!-]*)?$/;
const BIN_NAME = /^[A-Za-z0-9_+][A-Za-z0-9._+-]{0,63}$/;
/** A path inside an archive: relative, with no `..`. */
const ARCHIVE_PATH = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._+\-/]{1,200}$/;
export function parseInstall(raw: unknown): InstallSpec {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("install must be an object");
	const r = raw as Record<string, unknown>;
	const bin = (value: unknown, pattern = BIN_NAME) => {
		if (value !== undefined && (typeof value !== "string" || !pattern.test(value))) throw invalid("install.bin is not a valid file name");
		return value === undefined ? {} : { bin: value as string };
	};
	switch (r.kind) {
		case "path":
			if (typeof r.path !== "string" || !path.isAbsolute(r.path) || r.path.includes("\0")) throw invalid("install.path must be an absolute path");
			return { kind: "path", path: r.path };
		case "npm":
			if (typeof r.package !== "string" || !NPM_PACKAGE.test(r.package)) throw invalid("install.package must be an npm package name, optionally with @version (no URLs or paths)");
			return { kind: "npm", package: r.package, ...bin(r.bin) };
		case "uv":
			if (typeof r.package !== "string" || !UV_PACKAGE.test(r.package)) throw invalid("install.package must be a PyPI package name, optionally with ==version (no URLs or paths)");
			return { kind: "uv", package: r.package, ...bin(r.bin) };
		case "download": {
			let url: URL;
			try { url = new URL(String(r.url)); } catch { throw invalid("install.url must be an https URL"); }
			if (url.protocol !== "https:" || url.username || url.password) throw invalid("install.url must be an https URL without credentials");
			if (typeof r.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(r.sha256)) throw invalid("install.sha256 must be the file's SHA-256, as 64 hex digits");
			if (r.archive !== undefined && r.archive !== "tar.gz") throw invalid("install.archive must be tar.gz, or left out for a plain binary");
			return { kind: "download", url: url.href, sha256: r.sha256.toLowerCase(), ...(r.archive ? { archive: "tar.gz" as const } : {}), ...bin(r.bin, r.archive ? ARCHIVE_PATH : BIN_NAME) };
		}
		default:
			throw invalid("install.kind must be path, npm, uv or download");
	}
}

const within = (parent: string, file: string) => {
	const relative = path.relative(parent, file);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

/** The real path of a program that may be a host command: a regular executable file that is not a shell or an interpreter and that the guest cannot write (not under `/workspace`). */
export async function checkExecutable(file: string, root: string): Promise<string> {
	let real: string;
	try { real = await fs.realpath(file); } catch { throw new HostCommandError("ENOENT", `${file} does not exist`); }
	if (!(await fs.stat(real)).isFile()) throw invalid(`${file} is not a file`);
	await fs.access(real, fs.constants.X_OK).catch(() => { throw invalid(`${file} is not executable`); });
	if (within(root, real) || within(root, path.resolve(file))) throw invalid("A host command's program cannot be in /workspace: the guest can change what is there");
	for (const base of [path.basename(real), path.basename(file)]) {
		if (GENERAL.has(base) || INTERPRETER.test(base)) throw invalid(`${base} runs whatever it is given, so it cannot be a host command`);
	}
	return real;
}

/** `/workspace` and its folders, as the guest names them, as a folder of the real workspace; anything else is refused. */
export async function confineCwd(guestCwd: string, root: string): Promise<string> {
	const normal = path.posix.normalize(guestCwd);
	if (normal !== "/workspace" && !normal.startsWith("/workspace/")) throw invalid("Host commands run in /workspace or a folder of it: cd there first");
	let real: string;
	try { real = await fs.realpath(path.join(root, normal.slice("/workspace".length))); } catch { throw new HostCommandError("ENOENT", `${normal} does not exist`); }
	if (!within(root, real)) throw invalid("The working directory leads outside /workspace");
	return real;
}

export type RunOptions = {
	/** The real folder `/workspace` stands for. */
	root: string;
	/** The tools directory. */
	dir: string;
	/** The public-only egress proxy, `http://127.0.0.1:port`. */
	proxyUrl: string;
};

/** What a host command is given as its environment: nothing of this process's, the proxy, and the guest variables its entry names. */
export function scrubbedEnv(entry: Pick<HostCommandEntry, "name" | "envAllowlist">, guestEnv: Readonly<Record<string, string>>, executable: string, o: Pick<RunOptions, "dir" | "proxyUrl">): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of entry.envAllowlist ?? []) if (ENV_NAME.test(key) && !ENV_FORBIDDEN.test(key) && guestEnv[key] !== undefined) env[key] = guestEnv[key]!;
	// Set after the allowlist, so nothing the guest sends can change them.
	Object.assign(env, {
		PATH: [path.dirname(executable), path.join(o.dir, entry.name, "bin"), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
		HOME: path.join(o.dir, entry.name, "home"),
		LANG: "C.UTF-8",
		TERM: guestEnv.TERM || "dumb",
		TZ: guestEnv.TZ || "UTC",
		...(guestEnv.NO_COLOR ? { NO_COLOR: guestEnv.NO_COLOR } : {}),
		...(guestEnv.COLORTERM ? { COLORTERM: guestEnv.COLORTERM } : {}),
		HTTP_PROXY: o.proxyUrl, HTTPS_PROXY: o.proxyUrl, http_proxy: o.proxyUrl, https_proxy: o.proxyUrl, NO_PROXY: "", no_proxy: "",
	});
	return env;
}

let running = 0;

/** The handler the unkernel SDK calls for each guest process that runs the command. */
export function hostCommandHandler(entry: HostCommandEntry, o: RunOptions): HostCommand {
	return async (ctx) => {
		if (entry.adminOnly && ctx.uid !== 0) throw new Error(`${entry.name} can be run only by the guest's root user`);
		if (running >= MAX_CONCURRENT) throw new Error(`Too many host commands are running (${MAX_CONCURRENT}): try again when one ends`);
		const cwd = await confineCwd(ctx.cwd, o.root);
		const executable = await checkExecutable(entry.executable, o.root);
		const env = scrubbedEnv(entry, ctx.env, executable, o);
		await fs.mkdir(env.HOME!, { recursive: true, mode: 0o700 });
		if (ctx.signal.aborted) return { signal: "SIGTERM" };
		running++;
		const stdin = ctx.stdin.getReader();
		const stdout = ctx.stdout.getWriter();
		const stderr = ctx.stderr.getWriter();
		try {
			const child = spawn(executable, [...(entry.argsPrefix ?? []), ...ctx.args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
			// A process group, so what the program started ends with it.
			const kill = (signal: NodeJS.Signals) => { try { process.kill(-child.pid!, signal); } catch { try { child.kill(signal); } catch { /* gone */ } } };
			let hardKill: ReturnType<typeof setTimeout> | undefined;
			const end = () => { kill("SIGTERM"); hardKill ??= setTimeout(() => kill("SIGKILL"), 3_000); hardKill.unref(); };
			ctx.signal.addEventListener("abort", end, { once: true });
			const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
				child.once("error", reject);
				child.once("close", (code, signal) => resolve({ code, signal }));
			});
			child.stdin.on("error", () => {});
			void (async () => {
				try {
					for (;;) {
						const { done, value } = await stdin.read();
						if (done) break;
						if (!child.stdin.write(value)) await new Promise((resolve) => child.stdin.once("drain", resolve));
					}
				} catch { /* the guest or the program closed it */ }
				child.stdin.end();
			})();
			const pump = async (from: Readable, to: WritableStreamDefaultWriter<Uint8Array | string>) => {
				try { for await (const chunk of from) await to.write(chunk); } catch { end(); from.resume(); }
			};
			try {
				const [result] = await Promise.all([exited, pump(child.stdout, stdout), pump(child.stderr, stderr)]);
				return result.signal ? { signal: result.signal } : { exitCode: result.code ?? 1 };
			} finally {
				clearTimeout(hardKill);
				ctx.signal.removeEventListener("abort", end);
				if (child.exitCode === null && child.signalCode === null) kill("SIGKILL");
			}
		} finally {
			running--;
			void stdin.cancel().catch(() => {});
			stdout.releaseLock();
			stderr.releaseLock();
		}
	};
}

/** `tools.json`: the commands registered in the tools directory, kept as the admin left them. */
export class HostCommandStore {
	readonly dir: string;
	#queue: Promise<unknown> = Promise.resolve();
	constructor(dir: string) { this.dir = dir; }
	get file() { return path.join(this.dir, "tools.json"); }

	/** What is registered, skipping (and saying) an entry that is not valid: the rest still run. */
	async list(log?: (message: string) => void): Promise<HostCommandEntry[]> {
		let text: string;
		try { text = await fs.readFile(this.file, "utf8"); } catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		let raw: unknown;
		try { raw = JSON.parse(text); } catch (error) { throw new Error(`${this.file} is not valid JSON: ${String(error)}`); }
		const list = Array.isArray((raw as { commands?: unknown })?.commands) ? (raw as { commands: unknown[] }).commands : [];
		const entries: HostCommandEntry[] = [];
		for (const item of list) {
			try {
				const parsed = parseEntry(item);
				if (!parsed.executable || !parsed.addedAt || entries.some((e) => e.name === parsed.name)) throw invalid("an entry needs its executable and time, and a name once");
				entries.push(parsed as HostCommandEntry);
			} catch (error) { log?.(`Ignoring a host command in ${this.file}: ${(error as Error).message}`); }
		}
		return entries;
	}

	/** Runs `change` on the current entries and writes what it returns, whole and atomically (a temporary file, then a rename). Changes are made one at a time. */
	update<T>(change: (entries: HostCommandEntry[]) => { entries: HostCommandEntry[]; result: T }): Promise<T> {
		const next = this.#queue.then(async () => {
			await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
			const { entries, result } = change(await this.list());
			const temporary = path.join(this.dir, `.tools.json.${process.pid}.tmp`);
			const file = await fs.open(temporary, "w", 0o600);
			try {
				await file.writeFile(`${JSON.stringify({ version: 1, commands: entries }, null, 2)}\n`);
				await file.sync();
			} finally { await file.close(); }
			await fs.rename(temporary, this.file);
			const directory = await fs.open(this.dir, "r");
			try { await directory.sync(); } finally { await directory.close(); }
			return result;
		});
		this.#queue = next.catch(() => {});
		return next;
	}
}

const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const INSTALL_TIMEOUT_MS = 5 * 60_000;

/** Resolves a name for a download only to public addresses, so a URL cannot reach this machine's network. */
const publicLookup = ((host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
	const finish = (error: Error | null, addresses: { address: string; family: number }[]) => {
		if (error) return callback(error);
		if (!addresses.length || addresses.some((a) => !isPublicAddress(a.address))) return callback(new Error("Public-only egress denied this destination"));
		return options.all ? callback(null, addresses) : callback(null, addresses[0]!.address, addresses[0]!.family);
	};
	if (isIP(host)) return finish(null, [{ address: host, family: isIP(host) }]);
	lookup(host, { all: true }, (error, addresses) => finish(error, addresses));
}) as never;

async function download(url: string, to: string, sha256: string, hops = 0): Promise<void> {
	if (hops > 5) throw invalid("The download redirected too many times");
	const target = new URL(url);
	if (target.protocol !== "https:") throw invalid("A download must be over https");
	// A name is checked when it is resolved (publicLookup); an address is never resolved, so it is checked here.
	const literal = target.hostname.replace(/^\[|\]$/g, "");
	if (isIP(literal) && !isPublicAddress(literal)) throw invalid("Public-only egress denied this destination");
	const response = await new Promise<IncomingMessage>((resolve, reject) => {
		const req = request(target, { lookup: publicLookup, timeout: 60_000, headers: { "user-agent": "pim-computer" } }, resolve);
		req.on("timeout", () => req.destroy(new Error("The download timed out")));
		req.on("error", reject);
		req.end();
	});
	const status = response.statusCode ?? 0;
	if (status >= 300 && status < 400 && response.headers.location) {
		response.resume();
		return download(new URL(response.headers.location, target).href, to, sha256, hops + 1);
	}
	if (status !== 200) { response.resume(); throw invalid(`The download answered ${status}`); }
	const hash = createHash("sha256");
	let bytes = 0;
	response.on("data", (chunk: Buffer) => {
		hash.update(chunk);
		if ((bytes += chunk.length) > MAX_DOWNLOAD_BYTES) response.destroy(new Error("The download is larger than 256 MiB"));
	});
	await pipeline(response, createWriteStream(to, { mode: 0o700 }));
	if (hash.digest("hex") !== sha256) throw invalid("The download does not match install.sha256");
}

const exec = (file: string, args: string[], options: { cwd: string; env: Record<string, string> }) =>
	new Promise<void>((resolve, reject) => {
		execFile(file, args, { ...options, timeout: INSTALL_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, _stdout, stderr) => {
			if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return reject(new HostCommandError("EUNSUPPORTED", `${file} is not installed on this computer`));
			if (error) return reject(invalid(`${file} failed: ${String(stderr || error.message).trim().split("\n").slice(-5).join(" | ").slice(0, 500)}`));
			resolve();
		});
	});

/**
 * Makes the program of a request: `path` checks one that is here, the others fetch it into `<dir>/<name>`, with the scripts of packages left unrun, the network through the
 * egress proxy, and a download checked against its SHA-256. Returns the program's real path; what an install made is removed again when it fails.
 */
export async function installExecutable(request: HostCommandRequest, o: RunOptions): Promise<string> {
	if (request.install && request.executable) throw invalid("Give an executable or an install, not both");
	const install: InstallSpec | undefined = request.install ?? (request.executable ? { kind: "path", path: request.executable } : undefined);
	if (!install) throw invalid("Give an executable or an install");
	if (install.kind === "path") return checkExecutable(install.path, o.root);
	const target = path.join(o.dir, request.name);
	await fs.rm(target, { recursive: true, force: true });
	await fs.mkdir(path.join(target, "home"), { recursive: true, mode: 0o700 });
	const env = scrubbedEnv({ name: request.name }, {}, "/usr/bin/true", o);
	const bin = install.kind === "npm" || install.kind === "uv" ? install.bin ?? install.package.replace(/^@[^/]+\//, "").replace(/(@|==).*$/, "") : install.bin ?? request.name;
	try {
		let file: string;
		if (install.kind === "npm") {
			await exec("npm", ["install", "--prefix", target, "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier", install.package], { cwd: target, env });
			file = path.join(target, "node_modules", ".bin", bin);
		} else if (install.kind === "uv") {
			await exec("uv", ["tool", "install", "--no-config", install.package], { cwd: target, env: { ...env, UV_TOOL_DIR: path.join(target, "uv"), UV_TOOL_BIN_DIR: path.join(target, "bin"), UV_CACHE_DIR: path.join(target, ".cache") } });
			file = path.join(target, "bin", bin);
		} else if (install.archive) {
			const archive = path.join(target, ".download.tar.gz");
			await download(install.url, archive, install.sha256);
			await fs.mkdir(path.join(target, "pkg"));
			await exec("tar", ["-xzf", archive, "-C", path.join(target, "pkg"), "--no-same-owner"], { cwd: target, env });
			await fs.rm(archive);
			file = path.join(target, "pkg", install.bin ?? request.name);
		} else {
			await fs.mkdir(path.join(target, "bin"));
			file = path.join(target, "bin", bin);
			await download(install.url, file, install.sha256);
			await fs.chmod(file, 0o755);
		}
		const real = await checkExecutable(file, o.root);
		if (!within(await fs.realpath(target), real)) throw invalid("The installed program leads outside its folder");
		return real;
	} catch (error) {
		await fs.rm(target, { recursive: true, force: true });
		throw error;
	}
}

/** Removes what an install of `name` left in the tools directory (and the command's home), never anything outside it. */
export async function removeInstalled(dir: string, name: string): Promise<void> {
	await fs.rm(path.join(dir, checkName(name)), { recursive: true, force: true });
}
