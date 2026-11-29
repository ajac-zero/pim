// Coding workspaces on OpenShell (https://github.com/ai-openshell/openshell): one OpenShell sandbox per coding session, made through its gateway with the official TypeScript SDK. The gateway's Docker driver runs the sandbox as a runc container
// with no capabilities and no network; OpenShell's own runtime confines it with Landlock and seccomp and sends every outbound connection through a supervisor that applies the egress policy made here. Pim needs no agent daemon or egress proxy of its own: commands
// go through the gateway's exec, and the few file operations are commands too.
//
// What this does not do, on purpose: it keeps no environment snapshots or dependency caches, runs no interactive terminals, and does not confine paths itself (the sandbox's filesystem policy is the boundary). A gateway restart ends the commands running through it;
// the sandbox, its files and the vendor session survive, and the next turn resumes them.
//
// Disk is bounded by the Docker daemon, not here: the daemon of the stack must run overlay2 on an XFS filesystem mounted with `pquota` and a default `overlay2.size`, which caps every container's writable layer (and so /workspace). `create` reads the size of /workspace from inside
// the new sandbox and refuses, deleting it, one that is not bounded to `diskQuotaMiB`.
import { type ExecStreamEvent, SandboxClient, SdkError, type SandboxRef, type SandboxSpec } from "@ai-openshell/sdk";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { posix } from "node:path";
import { egressPolicy } from "./egress";
import {
	type ExecEvent,
	type ExecOptions,
	type FileStat,
	WORKSPACE_ROOT,
	type Workspace,
	WorkspaceFileError,
	WorkspaceLostError,
	type WorkspaceFilter,
	type WorkspaceInfo,
	WorkspaceNotFoundError,
	type WorkspaceProvider,
	type WorkspaceRef,
	type WorkspaceSpec,
	type WorkspaceState,
} from "./types";

/** The slice of the SDK's `SandboxClient` this provider uses, so a test can stand in for the gateway. */
export type OpenShellSandboxes = {
	create(spec: SandboxSpec): Promise<SandboxRef>;
	get(name: string): Promise<SandboxRef>;
	listAll(): Promise<SandboxRef[]>;
	delete(name: string, options?: { allowMissing?: boolean }): Promise<{ outcome: string; sandboxId?: string }>;
	waitReady(name: string, timeoutSecs: number): Promise<SandboxRef>;
	waitDeleted(name: string, timeoutSecs: number, options?: { expectedSandboxId?: string }): Promise<void>;
	/** Stops the sandbox's container, which ends every process in it and keeps its files, and starts it again. */
	stop(name: string): Promise<unknown>;
	start(name: string): Promise<unknown>;
	execStream(name: string, command: string[], options?: { workdir?: string; environment?: Record<string, string>; timeoutSecs?: number; stdin?: Buffer; noLoginShell?: boolean; signal?: AbortSignal }): AsyncIterable<ExecStreamEvent>;
};

export type OpenShellOptions = {
	/** The gateway's address, and the CA and client certificate it authenticates this deployment with (mutual TLS), read when the first call needs them so a stack that is still starting is waited for. */
	gateway: string;
	credentials: () => { caCert: Buffer; clientCert: Buffer; clientKey: Buffer };
	/** What the Docker daemon behind the gateway caps each container's disk at, in MiB: the operator's statement that `/workspace` is quota-bounded, which `create` checks from inside every sandbox. There is no default; unbounded disk is refused. */
	diskQuotaMiB: number;
	/** How long a new sandbox has to become ready (it pulls the image on first use). 180 s when absent. */
	readySeconds?: number;
};

/** A new sandbox whose /workspace is not bounded to the quota the operator stated: the Docker daemon is not set up for it. Nothing runs in such a sandbox. */
export class WorkspaceUnboundedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WorkspaceUnboundedError";
	}
}

const MANAGED = "pim.ai/managed";
const SESSION = "pim.ai/session";
/** The workspace user's numeric identity in the workspace image (deploy/workspace/Dockerfile). */
const WORKLOAD_ID = "10001";
/** Under the gateway's 1 MiB limit on one request message (a command's stdin travels in it), measured live: a 3 MiB chunk was refused. */
const WRITE_CHUNK = 512 * 1024;
/** Exit codes the file scripts use for "no such path" and "a directory where a file was expected". */
const NOT_FOUND = 44;
const IS_DIRECTORY = 45;
const DIFFERENT_DEVICE = 46;
const NESTED_MOUNT = 47;
/** The paths the filesystem policy lets the workload write (besides /dev/null). */
const WRITABLE = [WORKSPACE_ROOT, "/tmp", "/home/workspace"];
/** Prints the root filesystem's block size and count when the writable paths share its device and have no mount beneath them; the marker names it in tests. */
const VERIFY_SCRIPT = `root=$(stat -c %d /); shift; for p in "$@"; do [ "$(stat -c %d "$p")" = "$root" ] || { echo "$p" >&2; exit ${DIFFERENT_DEVICE}; }; done; nested=$(awk '{print $5}' /proc/self/mountinfo | grep -E "^($(printf '%s|' "$@" | sed 's/|$//'))/" | head -1); [ -z "$nested" ] || { echo "$nested" >&2; exit ${NESTED_MOUNT}; }; stat -f -c '%S %b' /`;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SESSION_ID = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The environment of every command: the sandbox's own, since the gateway hands commands none of the image's. */
const WORKSPACE_ENV = {
	HOME: WORKSPACE_ROOT,
	PATH: `${WORKSPACE_ROOT}/.local/share/mise/shims:/home/workspace/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
	NPM_CONFIG_PREFIX: "/home/workspace/.npm-global",
	MISE_YES: "1",
	MISE_TRUSTED_CONFIG_PATHS: WORKSPACE_ROOT,
};

/** The filesystem the workload may touch, enforced by Landlock: the system read-only, /workspace, /tmp and the npm prefix read-write. */
const FILESYSTEM = {
	includeWorkdir: true,
	readOnly: ["/bin", "/usr", "/lib", "/lib64", "/sbin", "/etc", "/opt", "/proc", "/dev/urandom", "/dev/zero", "/var/log"],
	readWrite: [WORKSPACE_ROOT, "/tmp", "/dev/null", "/home/workspace"],
};

/** `*.example.com` in an allowlist means any subdomain (OpenShell's `**.example.com`); a plain host, with a port after a colon when it isn't 443, is that host. A workspace reaches hosts by name only: an address (an IP literal) or localhost is refused, as the egress proxy this replaces refused it. */
function networkPolicies(allow: readonly string[]) {
	const entries = allow.map((entry, index) => {
		const [host, port] = entry.split(":") as [string, string | undefined];
		if (!host || isIP(host) || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".") || (port !== undefined && !(/^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535))) throw new TypeError(`Not a host a workspace may reach: ${entry}`);
		const pattern = host.startsWith("*.") ? `**.${host.slice(2)}` : host;
		return [`egress_${index}`, { name: entry, endpoints: [{ host: pattern, port: port === undefined ? 443 : Number(port) }], binaries: [{ path: "/**" }] }] as const;
	});
	return Object.fromEntries(entries);
}

const state = (phase: SandboxRef["phase"]): WorkspaceState => (phase === "ready" || phase === "completed" ? "running" : phase === "provisioning" || phase === "starting" ? "creating" : phase === "stopped" || phase === "stopping" || phase === "suspended" || phase === "suspending" ? "stopped" : "gone");

export class OpenShellWorkspaceProvider implements WorkspaceProvider {
	readonly id = "openshell";
	readonly #connect: () => Promise<OpenShellSandboxes>;
	#connected: Promise<OpenShellSandboxes> | undefined;
	readonly #quotaMiB: number;
	readonly #readySeconds: number;
	/** The sandboxes (by the gateway's id) whose disk was verified, so no command of Pim's runs in one before it is. */
	readonly #verified = new Map<string, Promise<void>>();

	/** `sandboxes` is the SDK's `SandboxClient`, or a stand-in, or what makes it on the first call (tried again after a failure). */
	constructor(sandboxes: OpenShellSandboxes | (() => Promise<OpenShellSandboxes>), o: Pick<OpenShellOptions, "diskQuotaMiB" | "readySeconds">) {
		if (!Number.isInteger(o.diskQuotaMiB) || o.diskQuotaMiB <= 0) throw new WorkspaceUnboundedError("PIM_CODING_DISK_QUOTA_MIB must state the disk cap, in MiB, of the Docker daemon behind the OpenShell gateway: workspaces are not run on unbounded disk");
		this.#connect = typeof sandboxes === "function" ? sandboxes : async () => sandboxes;
		this.#quotaMiB = o.diskQuotaMiB;
		this.#readySeconds = o.readySeconds ?? 180;
	}

	/** A provider for the gateway in `o`. Nothing is read or sent until the first call, which is when an unreachable gateway or a missing certificate shows. */
	static connect(o: OpenShellOptions): OpenShellWorkspaceProvider {
		return new OpenShellWorkspaceProvider(async () => {
			const client = await SandboxClient.connect({ gateway: o.gateway, ...o.credentials() });
			// Stopping and starting are not in the SDK's curated client: they are the gateway's own calls.
			const scope = { selection: { case: "workspace" as const, value: "default" } };
			return Object.assign(Object.create(client), {
				stop: (name: string) => client.raw.stopSandbox({ name, workspaceScope: scope }),
				start: (name: string) => client.raw.startSandbox({ name, workspaceScope: scope }),
			}) as OpenShellSandboxes;
		}, o);
	}

	#sandboxes(): Promise<OpenShellSandboxes> {
		const connecting = (this.#connected ??= this.#connect());
		connecting.catch(() => (this.#connected = undefined));
		return connecting;
	}

	async create(spec: WorkspaceSpec): Promise<WorkspaceRef> {
		const name = spec.sessionId;
		if (!SESSION_ID.test(name)) throw new Error(`A session id must be a DNS label (lowercase letters, digits and dashes): ${name}`);
		const ref: WorkspaceRef = { id: name, providerId: this.id, sessionId: name };
		const existing = await (await this.#sandboxes()).get(name).catch((error) => (error instanceof SdkError && error.code === "not_found" ? null : Promise.reject(error)));
		if (existing) {
			if (existing.labels[SESSION] !== name || existing.labels[MANAGED] !== "true") throw new Error(`A sandbox named ${name} exists that Pim did not make`);
			if (state(existing.phase) !== "gone") return ref;
			// One that failed to start (or is going) is replaced.
			await this.destroy(ref);
		}
		const environment: Record<string, string> = WORKSPACE_ENV;
		await (await this.#sandboxes()).create({
			name,
			image: spec.image,
			labels: { [MANAGED]: "true", [SESSION]: name },
			environment,
			// The SDK's generated message types want `$typeName` on nested messages that the init shape does not.
			policy: { version: 1, filesystem: FILESYSTEM, landlock: { compatibility: "best_effort" }, process: { runAsUser: WORKLOAD_ID, runAsGroup: WORKLOAD_ID }, networkPolicies: networkPolicies(egressPolicy(spec.egress).allow) } as unknown as SandboxSpec["policy"],
			rawSpec: { template: { image: spec.image, resources: { limits: { cpu: String(spec.limits.cpu), memory: `${spec.limits.memMiB}Mi` } } } },
		});
		try {
			const ready = await (await this.#sandboxes()).waitReady(name, this.#readySeconds);
			await this.#verify(ready.id, name);
		} catch (error) {
			await this.destroy(ref).catch(() => {});
			// A sandbox the gateway could not start (the host's kernel failing OpenShell's checks is one way) says no more than that here; the gateway's log says why.
			if (error instanceof SdkError) throw new Error(`Sandbox ${name} did not become ready: ${error.message}. The OpenShell gateway's log says why.`, { cause: error });
			throw error;
		}
		return ref;
	}

	/**
	 * Checks, from inside, that everything the workload may write is on one filesystem that is capped to the stated quota: /workspace, /tmp and the home directory share the root's device (so none is a volume or
	 * another mount, which the cap would not cover), no mount is made beneath them (an image's declared volume would be), and that filesystem is no larger than the quota. The size alone is not the proof: a separate
	 * volume reports a size of its own. Once per sandbox and start; a sandbox that fails is refused for every command, and the one `create` made is deleted.
	 */
	#verify(id: string, name: string): Promise<void> {
		let done = this.#verified.get(id);
		if (!done) {
			done = (async () => {
				const r = await new OpenShellWorkspace(await this.#sandboxes(), name, async () => {}, async () => {}).run(["sh", "-c", VERIFY_SCRIPT, "pim-verify", WORKSPACE_ROOT, ...WRITABLE], {});
				const [size, blocks] = r.stdout.toString("utf8").trim().split(" ").map(Number);
				const total = (size ?? 0) * (blocks ?? 0);
				if (r.code === DIFFERENT_DEVICE) throw new WorkspaceUnboundedError(`A path the workload may write is on another mount than the root filesystem, which the Docker daemon's disk cap does not cover (${r.stderr.trim()})`);
				if (r.code === NESTED_MOUNT) throw new WorkspaceUnboundedError(`A mount lies beneath a path the workload may write, so its disk is not covered by the Docker daemon's cap (${r.stderr.trim()})`);
				if (r.code !== 0 || !Number.isFinite(total) || total <= 0 || total > (this.#quotaMiB + 1) * 1024 * 1024) {
					throw new WorkspaceUnboundedError(`The workspace filesystem is ${Number.isFinite(total) && total > 0 ? `${Math.round(total / 1024 / 1024)} MiB` : "of unknown size"}, not bounded to ${this.#quotaMiB} MiB: the Docker daemon behind the OpenShell gateway must run overlay2 on XFS with pquota and a default overlay2.size (docs/v2-operations.md, "Coding sandboxes")`);
				}
			})();
			this.#verified.set(id, done);
			done.catch(() => this.#verified.delete(id));
		}
		return done;
	}

	/** Ends every process in a sandbox, a detached one included, which the gateway's own timeout and cancellation do not: its container is stopped and started again, so its files stay and its disk is checked again. */
	async #restart(id: string, name: string): Promise<void> {
		const sandboxes = await this.#sandboxes();
		this.#verified.delete(id);
		await sandboxes.stop(name);
		for (let i = 0; ; i++) {
			if ((await sandboxes.get(name)).phase === "stopped") break;
			if (i >= 120) throw new WorkspaceLostError(`Sandbox ${name} did not stop`);
			await new Promise((r) => setTimeout(r, 500));
		}
		await sandboxes.start(name);
		const ready = await sandboxes.waitReady(name, this.#readySeconds);
		await this.#verify(ready.id, name);
	}

	#open(sandboxes: OpenShellSandboxes, found: SandboxRef): Workspace {
		// Nothing runs before the disk is verified, and a sandbox restarted after a timeout or abort is verified again.
		return new OpenShellWorkspace(sandboxes, found.name, () => this.#verify(found.id, found.name), () => this.#restart(found.id, found.name));
	}

	async get(ref: WorkspaceRef): Promise<Workspace | null> {
		const found = await this.#find(ref.sessionId);
		// The id is only a name: the sandbox must be the one made for this session.
		if (!found || ref.id !== ref.sessionId || state(found.phase) !== "running") return null;
		return this.#open(await this.#sandboxes(), found);
	}

	async #find(sessionId: string): Promise<SandboxRef | null> {
		if (!SESSION_ID.test(sessionId)) return null;
		try {
			const found = await (await this.#sandboxes()).get(sessionId);
			return found.labels[MANAGED] === "true" && found.labels[SESSION] === sessionId ? found : null;
		} catch (error) {
			if (error instanceof SdkError && error.code === "not_found") return null;
			throw error;
		}
	}

	async destroy(ref: WorkspaceRef): Promise<void> {
		const found = await this.#find(ref.sessionId);
		if (!found) return;
		const result = await (await this.#sandboxes()).delete(found.name, { allowMissing: true });
		if (result.outcome === "accepted") await (await this.#sandboxes()).waitDeleted(found.name, 120, { expectedSandboxId: found.id });
	}

	async list(filter: WorkspaceFilter = {}): Promise<WorkspaceInfo[]> {
		const all = await (await this.#sandboxes()).listAll();
		return all
			.filter((s) => s.labels[MANAGED] === "true" && s.labels[SESSION] === s.name)
			.map((s): WorkspaceInfo => ({ ref: { id: s.name, providerId: this.id, sessionId: s.name }, state: state(s.phase), createdAt: s.createdAtMs ?? 0 }))
			.filter((info) => (!filter.sessionId || info.ref.sessionId === filter.sessionId) && (!filter.state || info.state === filter.state));
	}
}

/** One sandbox's commands and files. Files are plain commands (`cat`, `find`, `rm`, `mv`) run with sh, so the image needs a POSIX shell and GNU coreutils and findutils, as the workspace image has. */
export class OpenShellWorkspace implements Workspace {
	/** `ready` resolves once the sandbox's disk is verified (and rejects when it is not): every operation waits for it. `restart` ends every process in the sandbox. */
	constructor(
		private readonly sandboxes: OpenShellSandboxes,
		private readonly name: string,
		private readonly ready: () => Promise<void>,
		private readonly restart: () => Promise<void>,
	) {}

	async *exec(cmd: string[], o: ExecOptions): AsyncIterable<ExecEvent> {
		if (cmd.length === 0 || cmd.some((arg) => typeof arg !== "string" || arg.includes("\0"))) throw new TypeError("A command is a list of strings without NUL bytes");
		const env = Object.entries(o.env ?? {});
		for (const [key, value] of env) if (!ENV_NAME.test(key) || typeof value !== "string" || value.includes("\0")) throw new TypeError(`Not an environment variable: ${key}`);
		await this.ready();
		let argv = cmd;
		if (env.length > 0) {
			// The gateway logs the start of every command line, environment included, so a value (a key, a login code) goes in through a file and never through the request.
			const file = `/tmp/.pim-env-${randomBytes(8).toString("hex")}`;
			const text = env.map(([key, value]) => `export ${key}='${value.replaceAll("'", "'\\''")}'\n`).join("");
			const written = await this.run(["sh", "-c", 'umask 077; cat > "$1"', "pim-env", file], { stdin: Buffer.from(text) });
			if (written.code !== 0) throw new WorkspaceFileError(`The command's environment could not be written: ${written.stderr.trim()}`);
			argv = ["sh", "-c", '. "$1"; rm -f "$1"; shift; exec "$@"', "pim-env", file, ...cmd];
		}
		const seconds = Math.max(1, Math.ceil(o.timeoutMs / 1000));
		const started = Date.now();
		const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
		let exit: number | undefined;
		try {
			for await (const event of this.sandboxes.execStream(this.name, argv, {
				workdir: posix.resolve(WORKSPACE_ROOT, o.cwd ?? "."),
				environment: {},
				timeoutSecs: seconds,
				...(o.stdin === undefined ? {} : { stdin: Buffer.from(o.stdin) }),
				noLoginShell: true,
				...(o.signal ? { signal: o.signal } : {}),
			})) {
				if ("type" in event) exit = event.exitCode;
				else {
					const data = decoders[event.stream].decode(event.data, { stream: true });
					if (data) yield { type: event.stream, data };
				}
			}
		} catch (error) {
			if (o.signal?.aborted) {
				// The gateway ends the stream but leaves the command, and what it started, running: the sandbox is restarted, which ends them all and keeps the files.
				await this.#endEverything();
				return yield { type: "exit", code: null, signal: "SIGKILL" };
			}
			if (error instanceof SdkError && error.code === "not_found") throw new WorkspaceNotFoundError(`Sandbox ${this.name} no longer exists`);
			throw new WorkspaceLostError(`The gateway stopped answering while the command ran, so it was ended (${error instanceof Error ? error.message : String(error)}). The workspace's files are kept.`);
		}
		for (const stream of ["stdout", "stderr"] as const) {
			const data = decoders[stream].decode();
			if (data) yield { type: stream, data };
		}
		if (exit === undefined) throw new WorkspaceLostError("The command's stream ended without an exit status");
		// The gateway reports a command it timed out as 124; one that exits 124 on its own, well before its time, is not that.
		if (exit === 124 && Date.now() - started >= seconds * 1000 - 1500) {
			await this.#endEverything();
			yield { type: "exit", code: null, signal: "SIGKILL", timedOut: true };
		} else if (exit === 143) {
			// Killed by SIGTERM, which Pim never sends: what ends a command when the gateway restarts under it.
			yield { type: "exit", code: null, signal: "SIGTERM" };
		} else yield { type: "exit", code: exit };
	}

	async #endEverything(): Promise<void> {
		try {
			await this.restart();
		} catch (error) {
			throw error instanceof WorkspaceLostError || error instanceof WorkspaceUnboundedError ? error : new WorkspaceLostError(`The sandbox could not be restarted to end what the command left running (${error instanceof Error ? error.message : String(error)})`);
		}
	}

	/** Runs a command to its end, keeping its output as bytes. */
	async run(cmd: string[], o: { stdin?: Uint8Array; timeoutMs?: number }): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
		const out: Buffer[] = [];
		let stderr = "";
		let code: number | null = null;
		const seconds = Math.max(1, Math.ceil((o.timeoutMs ?? 120_000) / 1000));
		try {
			for await (const event of this.sandboxes.execStream(this.name, cmd, { workdir: WORKSPACE_ROOT, environment: {}, timeoutSecs: seconds, ...(o.stdin ? { stdin: Buffer.from(o.stdin) } : {}), noLoginShell: true })) {
				if ("type" in event) code = event.exitCode;
				else if (event.stream === "stdout") out.push(event.data);
				else stderr += event.data.toString("utf8");
			}
		} catch (error) {
			if (error instanceof SdkError && error.code === "not_found") throw new WorkspaceNotFoundError(`Sandbox ${this.name} no longer exists`);
			throw new WorkspaceLostError(`The gateway stopped answering (${error instanceof Error ? error.message : String(error)})`);
		}
		return { code, stdout: Buffer.concat(out), stderr: stderr.slice(-2000) };
	}

	/** Runs a script with the paths as its arguments, never interpolated into it. Exit 44 and 45 are the file errors. */
	async #script(script: string, args: string[], o: { stdin?: Uint8Array } = {}) {
		await this.ready();
		const r = await this.run(["sh", "-c", script, "pim-file", ...args], o);
		if (r.code === NOT_FOUND) throw new WorkspaceFileError(`No such file or directory: ${args[0]}`);
		if (r.code === IS_DIRECTORY) throw new WorkspaceFileError(`Is a directory: ${args[0]}`);
		if (r.code !== 0) throw new WorkspaceFileError(`${script.split(" ")[0]} failed (${r.code}): ${r.stderr.trim()}`);
		return r;
	}

	#abs(p: string) {
		return posix.resolve(WORKSPACE_ROOT, p);
	}

	async readFile(p: string): Promise<Uint8Array> {
		return (await this.#script(`[ -d "$1" ] && exit ${IS_DIRECTORY}; [ -e "$1" ] || exit ${NOT_FOUND}; cat -- "$1"`, [this.#abs(p)])).stdout;
	}

	async writeFile(p: string, data: Uint8Array, mode = 0o644): Promise<void> {
		await this.ready();
		const path = this.#abs(p);
		const octal = (mode & 0o7777).toString(8);
		// Written beside the file and moved into place, so a reader never sees half of it and a symlink at `path` is replaced, not followed.
		const temp = `${posix.dirname(path)}/.pim-write-${randomBytes(6).toString("hex")}`;
		const prepare = 'mkdir -p -- "$(dirname -- "$2")" && ';
		// `-T`: a directory at `path` is an error, not a place to move the file into.
		const finish = '&& chmod "$3" "$1" && mv -fT -- "$1" "$2"';
		try {
			if (data.length <= WRITE_CHUNK) {
				await this.#script(`${prepare}cat > "$1" ${finish}`, [temp, path, octal], { stdin: data });
				return;
			}
			await this.#script(`${prepare}: > "$1"`, [temp, path, octal]);
			for (let at = 0; at < data.length; at += WRITE_CHUNK) await this.#script('cat >> "$1"', [temp], { stdin: data.subarray(at, at + WRITE_CHUNK) });
			await this.#script(`true ${finish}`, [temp, path, octal]);
		} catch (error) {
			await this.run(["rm", "-f", "--", temp], {}).catch(() => {});
			throw error;
		}
	}

	async list(p: string): Promise<FileStat[]> {
		const r = await this.#script(`[ -d "$1" ] || exit ${NOT_FOUND}; find "$1" -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%m\\t%T@\\t%f\\0'`, [this.#abs(p)]);
		return r.stdout
			.toString("utf8")
			.split("\0")
			.filter(Boolean)
			.map(entry)
			.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	}

	async stat(p: string): Promise<FileStat> {
		const path = this.#abs(p);
		const r = await this.#script(`[ -e "$1" ] || [ -L "$1" ] || exit ${NOT_FOUND}; find "$1" -maxdepth 0 -printf '%y\\t%s\\t%m\\t%T@\\t%f\\0'`, [path]);
		return entry(r.stdout.toString("utf8").replace(/\0$/, ""));
	}

	async remove(p: string): Promise<void> {
		await this.#script(`[ -e "$1" ] || [ -L "$1" ] || exit ${NOT_FOUND}; rm -rf -- "$1"`, [this.#abs(p)]);
	}
}

/** One `find -printf '%y\t%s\t%m\t%T@\t%f'` record: the type is the path itself (a symlink is `l`, not what it points to). */
function entry(record: string): FileStat {
	const [type = "f", size = "0", mode = "0", mtime = "0", ...name] = record.split("\t");
	return { name: name.join("\t"), type: type === "d" ? "dir" : type === "l" ? "symlink" : "file", size: Number(size), mode: Number.parseInt(mode, 8), mtimeMs: Math.round(Number(mtime) * 1000) };
}
