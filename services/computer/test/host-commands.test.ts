import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handle, type Machine } from "../pim-computer.ts";
import { checkExecutable, confineCwd, hostCommandHandler, HostCommandStore, parseEntry, parseInstall, scrubbedEnv, type HostCommandContext, type HostCommandEntry } from "../host-commands.ts";
import { UnkernelRuntime, type KernelSdk } from "../unkernel-runtime.ts";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
	const base = await mkdtemp(path.join(tmpdir(), "pim-hostcmd-"));
	cleanups.push(() => rm(base, { recursive: true, force: true }));
	const root = path.join(base, "workspace"); await mkdir(root);
	const dir = path.join(base, "tools"); await mkdir(dir);
	const bin = path.join(base, "bin"); await mkdir(bin);
	/** A program of this machine (outside the workspace), which is a small shell script. */
	const program = async (name: string, script: string) => { const file = path.join(bin, name); await writeFile(file, `#!/bin/sh\n${script}\n`); await chmod(file, 0o755); return file; };
	return { base, root, dir, bin, program, o: { root, dir, proxyUrl: "http://127.0.0.1:9" } };
}

describe("host command names and entries", () => {
	it("accepts file-name-like names and refuses shells, the guest's own names and anything else", () => {
		for (const name of ["gh", "modal", "a.b_c+d-e", "_x", "9lives", "x".repeat(64)]) expect(parseEntry({ name }).name).toBe(name);
		for (const name of ["", "x".repeat(65), ".hidden", "-flag", "a/b", "a b", "../x", "kwcmd", "kwbox", "sh", "bash", "dash", "Bash", "zsh", "tools.json", "a;b", "é", 1, null]) expect(() => parseEntry({ name }), String(name)).toThrow();
	});
	it("refuses variables that steer a program or belong to this process, and shapes that are not lists of strings", () => {
		expect(parseEntry({ name: "gh", envAllowlist: ["GH_TOKEN", "GH_HOST"], argsPrefix: ["--flag"], adminOnly: true })).toMatchObject({ envAllowlist: ["GH_TOKEN", "GH_HOST"], adminOnly: true });
		for (const name of ["PIM_COMPUTER_TOKEN", "PIM_URL", "PATH", "HOME", "LD_PRELOAD", "NODE_OPTIONS", "PYTHONPATH", "HTTPS_PROXY", "http_proxy", "NO_PROXY", "BASH_ENV", "1X", "A B", "A=B"]) expect(() => parseEntry({ name: "t", envAllowlist: [name] }), name).toThrow();
		expect(() => parseEntry({ name: "t", envAllowlist: "GH_TOKEN" })).toThrow();
		expect(() => parseEntry({ name: "t", argsPrefix: [1] })).toThrow();
		expect(() => parseEntry({ name: "t", adminOnly: "yes" })).toThrow();
		expect(() => parseEntry({ name: "t", executable: "relative/tool" })).toThrow();
		expect(() => parseEntry([])).toThrow();
	});
	it("takes only a name of a package, never a URL, path or option, and a download only by https with its hash", () => {
		expect(parseInstall({ kind: "npm", package: "@scope/tool@1.2.3-beta.1", bin: "tool" })).toEqual({ kind: "npm", package: "@scope/tool@1.2.3-beta.1", bin: "tool" });
		expect(parseInstall({ kind: "uv", package: "modal==1.0.0" })).toEqual({ kind: "uv", package: "modal==1.0.0" });
		for (const bad of ["git+https://example.com/x.git", "file:../x", "https://example.com/x.tgz", "--registry=http://x", "../x", "x y", "-g", "./x", "x@https://e.com/x"]) expect(() => parseInstall({ kind: "npm", package: bad }), bad).toThrow();
		for (const bad of ["git+https://example.com/x", "./local", "-e .", "x @ https://e.com/x", "x==1 --index-url=http://e"]) expect(() => parseInstall({ kind: "uv", package: bad }), bad).toThrow();
		const sha = "a".repeat(64);
		expect(parseInstall({ kind: "download", url: "https://example.com/t.tgz", sha256: sha.toUpperCase(), archive: "tar.gz", bin: "t/bin/t" })).toMatchObject({ sha256: sha, archive: "tar.gz" });
		for (const bad of [{ url: "http://example.com/t", sha256: sha }, { url: "https://u:p@example.com/t", sha256: sha }, { url: "ftp://example.com/t", sha256: sha }, { url: "https://example.com/t", sha256: "abc" }, { url: "https://example.com/t" }, { url: "https://example.com/t", sha256: sha, archive: "zip" }, { url: "https://example.com/t", sha256: sha, archive: "tar.gz", bin: "../../etc/passwd" }, { url: "https://example.com/t", sha256: sha, bin: "a/b" }]) expect(() => parseInstall({ kind: "download", ...bad }), JSON.stringify(bad)).toThrow();
		expect(() => parseInstall({ kind: "script", run: "curl x | sh" })).toThrow();
	});
	it("refuses programs that are shells or interpreters, in the workspace, missing, not executable or not files", async () => {
		const f = await fixture();
		const good = await f.program("tool", "echo ok");
		expect(await checkExecutable(good, f.root)).toBe(good);
		await expect(checkExecutable(path.join(f.bin, "missing"), f.root)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(checkExecutable(f.bin, f.root)).rejects.toThrow("not a file");
		await writeFile(path.join(f.bin, "plain"), "x");
		await expect(checkExecutable(path.join(f.bin, "plain"), f.root)).rejects.toThrow("not executable");
		for (const shell of ["/bin/sh", "/bin/bash", "/bin/dash", "/usr/bin/env", "/usr/bin/xargs"].filter((s) => existsSync(s))) await expect(checkExecutable(shell, f.root), shell).rejects.toThrow("whatever it is given");
		// A harmless name that leads to a shell, or a copy of one named like an interpreter, is the same thing.
		await symlink("/bin/sh", path.join(f.bin, "innocent"));
		await expect(checkExecutable(path.join(f.bin, "innocent"), f.root)).rejects.toThrow("whatever it is given");
		await f.program("python3.12", "echo py");
		await expect(checkExecutable(path.join(f.bin, "python3.12"), f.root)).rejects.toThrow("whatever it is given");
		// What the guest can write is not a program of this machine, however it is reached.
		const inside = path.join(f.root, "evil"); await writeFile(inside, "#!/bin/sh\n"); await chmod(inside, 0o755);
		await expect(checkExecutable(inside, f.root)).rejects.toThrow("/workspace");
		await symlink(inside, path.join(f.bin, "viaLink"));
		await expect(checkExecutable(path.join(f.bin, "viaLink"), f.root)).rejects.toThrow("/workspace");
	});
});

describe("host command store", () => {
	const entry = (name: string): HostCommandEntry => ({ name, executable: `/usr/bin/${name}`, addedAt: "2026-01-01T00:00:00.000Z" });
	it("keeps tools.json whole and atomic, with every field, and nothing else in the directory", async () => {
		const f = await fixture(); const store = new HostCommandStore(path.join(f.dir, "nested"));
		expect(await store.list()).toEqual([]);
		const full: HostCommandEntry = { name: "gh", executable: "/usr/bin/gh", argsPrefix: ["--x"], envAllowlist: ["GH_TOKEN"], adminOnly: true, install: { kind: "path", path: "/usr/bin/gh" }, addedAt: "2026-01-01T00:00:00.000Z" };
		await store.update((entries) => ({ entries: [...entries, full], result: undefined }));
		await store.update((entries) => ({ entries: [...entries, entry("modal")], result: undefined }));
		expect(await new HostCommandStore(store.dir).list()).toEqual([full, entry("modal")]);
		expect(await readdir(store.dir)).toEqual(["tools.json"]);
		expect(JSON.parse(await readFile(store.file, "utf8"))).toMatchObject({ version: 1, commands: [{ name: "gh" }, { name: "modal" }] });
		expect((await stat(store.file)).mode & 0o777).toBe(0o600);
	});
	it("makes concurrent changes one at a time, and keeps the file when a change throws", async () => {
		const f = await fixture(); const store = new HostCommandStore(f.dir);
		await Promise.all(["a", "b", "c", "d"].map((name) => store.update((entries) => ({ entries: [...entries, entry(name)], result: undefined }))));
		expect((await store.list()).map((e) => e.name)).toEqual(["a", "b", "c", "d"]);
		await expect(store.update(() => { throw new Error("no"); })).rejects.toThrow("no");
		expect(await store.list()).toHaveLength(4);
	});
	it("skips entries that are not valid, saying so, and refuses a file that is not JSON", async () => {
		const f = await fixture(); const store = new HostCommandStore(f.dir); const log = vi.fn();
		await writeFile(store.file, JSON.stringify({ version: 1, commands: [entry("ok"), { ...entry("sh") }, { name: "noexec", addedAt: "x" }, entry("ok"), { ...entry("env"), envAllowlist: ["LD_PRELOAD"] }, "junk", entry("fine")] }));
		expect((await store.list(log)).map((e) => e.name)).toEqual(["ok", "fine"]);
		expect(log).toHaveBeenCalledTimes(5);
		await writeFile(store.file, "{");
		await expect(store.list()).rejects.toThrow("not valid JSON");
	});
});

describe("host command runner", () => {
	/** A guest process running a command: what the SDK hands the handler, and what the handler wrote back. */
	function guest(overrides: Partial<HostCommandContext> & { input?: string } = {}) {
		const out = { stdout: "", stderr: "" };
		const abort = new AbortController();
		const sink = (key: "stdout" | "stderr") => new WritableStream<Uint8Array | string>({ write: (chunk) => { out[key] += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(); } });
		const input = overrides.input ?? "";
		const ctx: HostCommandContext = { name: "tool", args: [], env: {}, cwd: "/workspace", uid: 1000, stdin: new ReadableStream({ start: (c) => { if (input) c.enqueue(Buffer.from(input)); c.close(); } }), stdout: sink("stdout"), stderr: sink("stderr"), signal: abort.signal, ...overrides };
		return { ctx, out, abort };
	}
	const entryFor = (executable: string, extra: Partial<HostCommandEntry> = {}): HostCommandEntry => ({ name: "tool", executable, addedAt: "2026-01-01T00:00:00.000Z", ...extra });

	it("runs the program with an environment made from nothing: never this process's variables, the guest's only as listed, and the egress proxy", async () => {
		const f = await fixture(); const program = await f.program("tool", "env | sort; pwd");
		vi.stubEnv("PIM_COMPUTER_TOKEN", "pimc_host-secret"); vi.stubEnv("PIM_URL", "https://pim.example"); vi.stubEnv("AWS_SECRET_ACCESS_KEY", "aws-secret"); vi.stubEnv("HTTPS_PROXY", "http://evil.invalid:1");
		cleanups.push(async () => void vi.unstubAllEnvs());
		const g = guest({ args: ["a"], env: { PIM_COMPUTER_TOKEN: "guest-value", GH_TOKEN: "ghp_guest", UNLISTED: "x", HTTP_PROXY: "http://evil.invalid:2", HTTPS_PROXY: "http://evil.invalid:3", NO_PROXY: "everything", PATH: "/evil", HOME: "/evil", TZ: "Asia/Tokyo", TERM: "xterm", NO_COLOR: "1", COLORTERM: "truecolor", LANG: "x" }, cwd: "/workspace" });
		await expect(hostCommandHandler(entryFor(program, { envAllowlist: ["GH_TOKEN", "MISSING"] }), f.o)(g.ctx)).resolves.toEqual({ exitCode: 0 });
		const env = Object.fromEntries(g.out.stdout.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
		expect(Object.keys(env).filter((k) => k !== "PWD" && k !== "_" && k !== "SHLVL" && k !== "OLDPWD").sort()).toEqual(["COLORTERM", "GH_TOKEN", "HOME", "HTTPS_PROXY", "HTTP_PROXY", "LANG", "NO_COLOR", "NO_PROXY", "PATH", "TERM", "TZ", "http_proxy", "https_proxy", "no_proxy"]);
		expect(env).toMatchObject({ GH_TOKEN: "ghp_guest", HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", http_proxy: "http://127.0.0.1:9", https_proxy: "http://127.0.0.1:9", NO_PROXY: "", no_proxy: "", HOME: path.join(f.dir, "tool", "home"), TZ: "Asia/Tokyo", TERM: "xterm", LANG: "C.UTF-8" });
		expect(env.PATH).not.toContain("evil");
		expect(g.out.stdout).not.toMatch(/pimc_host-secret|guest-value|aws-secret|evil\.invalid|PIM_/);
		expect(g.out.stdout.trim().split("\n").at(-1)).toBe(f.root);
		expect(g.out.stderr).toBe("");
	});
	it("defaults the minimal variables when the guest has none", () => {
		expect(scrubbedEnv({ name: "t" }, {}, "/opt/t/bin/t", { dir: "/var/lib/pim-tools", proxyUrl: "http://127.0.0.1:1" })).toEqual({ PATH: "/opt/t/bin:/var/lib/pim-tools/t/bin:/usr/local/bin:/usr/bin:/bin", HOME: "/var/lib/pim-tools/t/home", LANG: "C.UTF-8", TERM: "dumb", TZ: "UTC", HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", http_proxy: "http://127.0.0.1:1", https_proxy: "http://127.0.0.1:1", NO_PROXY: "", no_proxy: "" });
	});
	it("confines the working directory to /workspace, its folders as the host has them, never what leads out", async () => {
		const f = await fixture();
		await mkdir(path.join(f.root, "a", "b"), { recursive: true });
		const outside = path.join(f.base, "outside"); await mkdir(outside);
		await symlink(outside, path.join(f.root, "escape"));
		await symlink("a", path.join(f.root, "inner"));
		expect(await confineCwd("/workspace", f.root)).toBe(f.root);
		expect(await confineCwd("/workspace/a/b", f.root)).toBe(path.join(f.root, "a", "b"));
		expect(await confineCwd("/workspace/inner", f.root)).toBe(path.join(f.root, "a"));
		for (const cwd of ["/", "/tmp", "/workspace/..", "/workspace/../etc", "/workspace/a/../../..", "/workspacex", "/workspace2/a", "workspace", "", "/home/user", "/workspace/escape"]) await expect(confineCwd(cwd, f.root), cwd).rejects.toThrow(/\/workspace|leads outside/);
		await expect(confineCwd("/workspace/none", f.root)).rejects.toMatchObject({ code: "ENOENT" });
	});
	it("does not start the program when the working directory is refused", async () => {
		const f = await fixture(); const marker = path.join(f.base, "ran");
		const program = await f.program("tool", `touch ${marker}`);
		const run = hostCommandHandler(entryFor(program), f.o);
		for (const cwd of ["/tmp", "/workspace/../etc", "/"]) await expect(run(guest({ cwd }).ctx)).rejects.toThrow();
		await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
		await run(guest().ctx);
		await expect(stat(marker)).resolves.toBeDefined();
	});
	it("relays stdin, stdout and stderr, in the folder asked for, and returns the exit code", async () => {
		const f = await fixture(); await mkdir(path.join(f.root, "sub"));
		const program = await f.program("tool", 'cat; echo "args: $*"; pwd >&2; echo oops >&2; exit 3');
		const g = guest({ args: ["--x", "y z"], cwd: "/workspace/sub", input: "from guest\n" });
		await expect(hostCommandHandler(entryFor(program, { argsPrefix: ["pre"] }), f.o)(g.ctx)).resolves.toEqual({ exitCode: 3 });
		expect(g.out.stdout).toBe("from guest\nargs: pre --x y z\n");
		expect(g.out.stderr).toBe(`${path.join(f.root, "sub")}\noops\n`);
	});
	it("relays large output in order", async () => {
		const f = await fixture(); const program = await f.program("tool", "i=0; while [ $i -lt 20000 ]; do echo line-$i; i=$((i+1)); done");
		const g = guest();
		await hostCommandHandler(entryFor(program), f.o)(g.ctx);
		const lines = g.out.stdout.trimEnd().split("\n");
		expect(lines).toHaveLength(20000);
		expect(lines[19999]).toBe("line-19999");
	});
	it("ends the program, and what it started, when the guest process is gone, and reports the signal", async () => {
		const f = await fixture(); const pids = path.join(f.base, "pids");
		const program = await f.program("tool", `sleep 60 &\necho $! > ${pids}.child\necho $$ > ${pids}.self\nwait`);
		const g = guest();
		const done = hostCommandHandler(entryFor(program), f.o)(g.ctx);
		await vi.waitFor(async () => expect((await readFile(`${pids}.child`, "utf8")).trim()).not.toBe(""));
		const alive = (pid: string) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
		const [self, child] = await Promise.all([readFile(`${pids}.self`, "utf8"), readFile(`${pids}.child`, "utf8")]);
		expect(alive(self.trim()) && alive(child.trim())).toBe(true);
		g.abort.abort();
		await expect(done).resolves.toEqual({ signal: "SIGTERM" });
		await vi.waitFor(() => expect([alive(self.trim()), alive(child.trim())]).toEqual([false, false]));
	});
	it("kills a program that ignores the first signal", async () => {
		const f = await fixture(); const ready = path.join(f.base, "ready");
		const program = await f.program("tool", `trap '' TERM\ntouch ${ready}\nwhile :; do sleep 0.1; done`);
		const g = guest(); const done = hostCommandHandler(entryFor(program), f.o)(g.ctx);
		await vi.waitFor(async () => expect(await stat(ready)).toBeDefined());
		g.abort.abort();
		await expect(done).resolves.toEqual({ signal: "SIGKILL" });
	});
	it("does not start anything for a guest process that is already gone, and says when the program cannot run", async () => {
		const f = await fixture(); const marker = path.join(f.base, "ran"); const program = await f.program("tool", `touch ${marker}`);
		const gone = guest(); gone.abort.abort();
		await expect(hostCommandHandler(entryFor(program), f.o)(gone.ctx)).resolves.toEqual({ signal: "SIGTERM" });
		await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(hostCommandHandler(entryFor(path.join(f.bin, "removed")), f.o)(guest().ctx)).rejects.toThrow("does not exist");
		// The program is checked at every run, not only when it was added.
		const inside = path.join(f.root, "swapped"); await writeFile(inside, "#!/bin/sh\n"); await chmod(inside, 0o755);
		await expect(hostCommandHandler(entryFor(inside), f.o)(guest().ctx)).rejects.toThrow("/workspace");
	});
	it("runs an admin-only command for the guest's root user alone", async () => {
		const f = await fixture(); const program = await f.program("tool", "echo ran");
		const run = hostCommandHandler(entryFor(program, { adminOnly: true }), f.o);
		await expect(run(guest({ uid: 1000 }).ctx)).rejects.toThrow("root user");
		const root = guest({ uid: 0 }); await expect(run(root.ctx)).resolves.toEqual({ exitCode: 0 });
		expect(root.out.stdout).toBe("ran\n");
	});
});

describe("host commands in the runtime", () => {
	function sdkFake(root: string) {
		const guestOf = () => ({ exec: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0, signal: null })), vsock: {}, addCommand: vi.fn(async (_name: string, _handler: unknown) => {}), removeCommand: vi.fn(async (_name: string) => {}), snapshot: vi.fn(async ({ commit }) => { await commit({ os: "saved" }, new AbortController().signal); }), stop: vi.fn(async () => {}) });
		const createKernel = vi.fn(async (_options: Record<string, unknown>) => guestOf());
		const sdk: KernelSdk = { createKernel, nodeFs: vi.fn(() => ({ host: root })), encodeSnapshot: (s) => Buffer.from(JSON.stringify(s)), decodeSnapshot: (b) => JSON.parse(Buffer.from(b).toString()) };
		return { sdk, createKernel };
	}
	async function runtimeFixture() {
		const f = await fixture(); const fake = sdkFake(f.root);
		const options = { root: f.root, snapshots: path.join(f.base, "snapshots"), guard: path.join(f.base, "guard"), toolsDir: f.dir, proxyUrl: "http://127.0.0.1:9", load: async () => fake.sdk };
		const runtime = new UnkernelRuntime(options); cleanups.push(() => runtime.close());
		return { ...f, ...fake, runtime, options };
	}
	const live = async (f: { createKernel: { mock: { results: { value: unknown }[] } } }) => f.createKernel.mock.results.at(-1)!.value as Promise<any>;

	it("boots the guest with the registered commands, and adds and removes them live without a restart", async () => {
		const f = await runtimeFixture(); const a = await f.program("alpha-tool", "echo a"); const b = await f.program("beta-tool", "echo b");
		// Registered while no guest runs: kept for the boot.
		const added = await f.runtime.addHostCommand({ name: "alpha", executable: a, envAllowlist: ["A_TOKEN"], adminOnly: false });
		expect(added).toMatchObject({ name: "alpha", executable: a, envAllowlist: ["A_TOKEN"], adminOnly: false, install: { kind: "path", path: a }, addedAt: expect.stringMatching(/^\d{4}-/) });
		expect(await f.runtime.listHostCommands()).toEqual([added]);
		await f.runtime.exec({ command: "true" }, f.root);
		expect(Object.keys(f.createKernel.mock.calls[0]![0].commands as object)).toEqual(["alpha"]);
		// With the guest running, no boot is needed.
		const guest = await live(f);
		await f.runtime.addHostCommand({ name: "beta", executable: b, argsPrefix: ["x"] });
		expect(guest.addCommand).toHaveBeenCalledWith("beta", expect.any(Function));
		expect(f.createKernel).toHaveBeenCalledOnce();
		expect((await new HostCommandStore(f.dir).list()).map((e) => e.name)).toEqual(["alpha", "beta"]);
		expect(await f.runtime.removeHostCommand("alpha")).toBe(true);
		expect(guest.removeCommand).toHaveBeenCalledWith("alpha");
		expect(await f.runtime.removeHostCommand("alpha")).toBe(false);
		expect((await f.runtime.listHostCommands()).map((e) => e.name)).toEqual(["beta"]);
		// A guest that wakes from its snapshot has what is registered now.
		await f.runtime.idle(); await f.runtime.exec({ command: "true" }, f.root);
		expect(Object.keys(f.createKernel.mock.calls[1]![0].commands as object)).toEqual(["beta"]);
		// And a computer that starts later finds the same file.
		const later = new UnkernelRuntime({ ...f.options, snapshots: path.join(f.base, "later") });
		expect((await later.listHostCommands()).map((e) => e.name)).toEqual(["beta"]);
	});
	it("registers nothing that is invalid, a duplicate, or not wired, and leaves no trace of a failed add", async () => {
		const f = await runtimeFixture(); const a = await f.program("alpha-tool", "echo a");
		for (const bad of [{ name: "sh", executable: a }, { name: "kwbox", executable: a }, { name: "ok", executable: "/bin/sh" }, { name: "ok", executable: "relative" }, { name: "ok" }, { name: "ok", executable: a, install: { kind: "path", path: a } }, { name: "ok", install: { kind: "npm", package: "git+https://example.com/x" } }, { name: "ok", install: { kind: "download", url: "http://example.com/x", sha256: "0".repeat(64) } }]) {
			await expect(f.runtime.addHostCommand(bad as never), JSON.stringify(bad)).rejects.toMatchObject({ code: "EINVAL" });
		}
		await expect(f.runtime.removeHostCommand("sh")).rejects.toMatchObject({ code: "EINVAL" });
		await expect(stat(path.join(f.dir, "tools.json"))).rejects.toMatchObject({ code: "ENOENT" });
		await f.runtime.addHostCommand({ name: "alpha", executable: a });
		await expect(f.runtime.addHostCommand({ name: "alpha", executable: a })).rejects.toMatchObject({ code: "EEXIST" });
		// A download from the loopback or a private address is refused before a byte is asked of it, whatever its hash.
		for (const url of ["https://127.0.0.1:9/tool", "https://169.254.169.254/latest", "https://[::1]/tool", "https://10.0.0.1/tool", "https://localhost/tool"]) {
			await expect(f.runtime.addHostCommand({ name: "dl", install: { kind: "download", url, sha256: "0".repeat(64) } }), url).rejects.toThrow("Public-only egress denied");
		}
		await expect(readdir(path.join(f.dir, "dl"))).rejects.toMatchObject({ code: "ENOENT" });
		// The guest refusing the link takes the registration back.
		await f.runtime.exec({ command: "true" }, f.root);
		(await live(f)).addCommand.mockRejectedValueOnce(new Error("guest said no"));
		await expect(f.runtime.addHostCommand({ name: "gamma", executable: a })).rejects.toThrow("guest said no");
		expect((await f.runtime.listHostCommands()).map((e) => e.name)).toEqual(["alpha"]);
		await f.runtime.idle();
		const bare = new UnkernelRuntime({ ...f.options, snapshots: path.join(f.base, "bare"), toolsDir: undefined }); cleanups.push(() => bare.close());
		await expect(bare.addHostCommand({ name: "alpha", executable: a })).rejects.toMatchObject({ code: "EUNSUPPORTED" });
		expect(await bare.exec({ command: "true" }, f.root).then(() => (f.createKernel.mock.calls.at(-1)![0] as Record<string, unknown>).commands)).toBeUndefined();
	});
	it("takes what a command installed into its folder away with it, and nothing outside", async () => {
		const f = await runtimeFixture(); const a = await f.program("alpha-tool", "echo a");
		await mkdir(path.join(f.dir, "alpha", "node_modules"), { recursive: true }); await writeFile(path.join(f.dir, "alpha", "home-marker"), "x");
		await writeFile(path.join(f.dir, "keep"), "keep"); await writeFile(path.join(f.base, "outside"), "keep");
		await f.runtime.addHostCommand({ name: "alpha", executable: a });
		expect(await f.runtime.removeHostCommand("alpha")).toBe(true);
		await expect(stat(path.join(f.dir, "alpha"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(path.join(f.dir, "keep"), "utf8")).toBe("keep");
		expect(await readFile(path.join(f.base, "outside"), "utf8")).toBe("keep");
		await expect(f.runtime.removeHostCommand("../outside")).rejects.toMatchObject({ code: "EINVAL" });
	});
	it("answers the computer's host command calls for a managed unkernel computer only", async () => {
		const f = await runtimeFixture(); const a = await f.program("alpha-tool", "echo a");
		const machine: Machine = { backend: "unkernel", root: f.root, exec: (args, cwd) => f.runtime.exec(args, cwd), hostCommands: { list: () => f.runtime.listHostCommands(), add: (r) => f.runtime.addHostCommand(r as never), remove: (n) => f.runtime.removeHostCommand(n) } };
		expect(await handle(machine, "host_commands_list", {})).toEqual({ commands: [] });
		// Only the fields of a host command are read from a call.
		expect(await handle(machine, "host_commands_add", { name: "alpha", executable: a, addedAt: "1999", install: undefined, extra: 1 })).toMatchObject({ command: { name: "alpha", addedAt: expect.not.stringMatching(/1999/) } });
		await expect(handle(machine, "host_commands_add", { name: "sh", executable: a })).rejects.toMatchObject({ code: "EINVAL" });
		await expect(handle(machine, "host_commands_add", { name: "alpha", executable: a })).rejects.toMatchObject({ code: "EEXIST" });
		expect(await handle(machine, "host_commands_remove", { name: "alpha" })).toEqual({ removed: true });
		await expect(handle(machine, "host_commands_remove", {})).rejects.toMatchObject({ code: "EINVAL" });
		for (const other of [{ ...machine, backend: "host" as const }, { root: f.root, exec: machine.exec }]) await expect(handle(other, "host_commands_list", {})).rejects.toMatchObject({ code: "ENOSYS" });
	});
});
