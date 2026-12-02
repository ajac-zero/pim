import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handle, Link, chromiumLaunchOptions, prepareBrowserProfile, type Machine } from "../pim-computer.ts";
import { managedComputer } from "../managed-computer.ts";
import { DEFAULT_IDLE_MS, KW_BIN_FIRST, UnkernelRuntime, type KernelSdk } from "../unkernel-runtime.ts";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
	const base = await mkdtemp(path.join(tmpdir(), "pim-managed-test-"));
	cleanups.push(() => rm(base, { recursive: true, force: true }));
	const root = path.join(base, "workspace"); await mkdir(root);
	return { base, root };
}
function sdkFake(root: string) {
	const exec = vi.fn(async (_file, _args, _options) => ({ stdout: "guest", stderr: "", exitCode: 0, signal: null }));
	const vsock = { listen: vi.fn() };
	const createKernel = vi.fn(async (_options) => ({ exec, vsock, addCommand: vi.fn(async () => {}), removeCommand: vi.fn(async () => {}), snapshot: vi.fn(async ({ commit }) => { await commit({ os: "saved" }, new AbortController().signal); }), stop: vi.fn(async () => {}) }));
	const wasi = { close: vi.fn() };
	const serveWasiPrograms = vi.fn((_vsock, _options) => wasi);
	const sdk: KernelSdk = { createKernel, nodeFs: vi.fn(() => ({ host: root })), encodeSnapshot: (s) => Buffer.from(JSON.stringify(s)), decodeSnapshot: (b) => JSON.parse(Buffer.from(b).toString()), serveWasiPrograms };
	/** The `drop_caches` writes the runtime made, in order: "2" or "3". */
	const drops = () => exec.mock.calls.flatMap(([, args]) => (/drop_caches/.test(String(args[1])) ? [String(args[1]).match(/echo (\d)/)![1]!] : []));
	return { sdk, createKernel, exec, vsock, wasi, serveWasiPrograms, drops };
}
async function runtimeFixture() {
	const { base, root } = await fixture(); const fake = sdkFake(root);
	const options = { root, snapshots: path.join(base, "snapshots"), guard: path.join(base, "guard"), load: async () => fake.sdk };
	const runtime = new UnkernelRuntime(options); cleanups.push(() => runtime.close());
	return { ...fake, root, base, options, runtime };
}

describe("managed guest lifecycle", () => {
	it("boots a worker with a host mount, public egress and limits; maps shell cwd and environment", async () => {
		const f = await runtimeFixture();
		await f.runtime.exec({ command: "pwd", env: { FOO: "bar" } }, path.join(f.root, "sub"));
		expect(f.createKernel).toHaveBeenCalledWith(expect.objectContaining({ worker: true, cpus: 1, mounts: { "/workspace": { host: f.root } }, net: { kind: "net", backend: { kind: "direct", egress: "public", limits: { connections: 32, bytes: 4194304, intervalMs: 1000 } } } }));
		expect(f.createKernel.mock.calls[0]![0]).not.toHaveProperty("distro");
		expect(f.exec).toHaveBeenCalledWith("/bin/sh", ["-lc", `${KW_BIN_FIRST}\npwd`], expect.objectContaining({ cwd: "/workspace/sub", env: { FOO: "bar", PIM_WORKSPACE: "/workspace" } }));
		await expect(f.runtime.exec({ command: "pwd" }, path.dirname(f.root))).rejects.toThrow("escapes");
	});
	it("passes the distro image on boot, restore and fallback, and flushes as root", async () => {
		const f = await runtimeFixture();
		const runtime = new UnkernelRuntime({ ...f.options, image: "/opt/unkernel/debian.erofs" });
		cleanups.push(() => runtime.close());
		await runtime.exec({ command: "true" }, f.root);
		expect(f.drops()).toEqual([]);
		await runtime.idle();
		expect(f.exec).toHaveBeenCalledWith("/bin/sh", ["-c", "sync && echo 3 > /proc/sys/vm/drop_caches"], expect.objectContaining({ user: "root", cwd: "/" }));
		await runtime.exec({ command: "true" }, f.root);
		expect(f.createKernel.mock.calls[1]![0]).toHaveProperty("restore", { os: "saved" });
		await runtime.idle();
		f.createKernel.mockRejectedValueOnce(new Error("bad fingerprint"));
		await runtime.exec({ command: "true" }, f.root);
		expect(f.createKernel).toHaveBeenCalledTimes(4);
		for (const [options] of f.createKernel.mock.calls) expect(options).toHaveProperty("distro", "/opt/unkernel/debian.erofs");
	});
	it("commits idle OS state without copying workspace, restores, and consumes the snapshot", async () => {
		const f = await runtimeFixture(); const bytes = Buffer.alloc(1024 * 1024, 42);
		await writeFile(path.join(f.root, "data"), bytes);
		await f.runtime.exec({ command: "true" }, f.root); await f.runtime.idle();
		expect((await stat(path.join(f.options.snapshots, "guest.snapshot"))).size).toBeLessThan(100);
		expect((await readFile(path.join(f.root, "data"))).equals(bytes)).toBe(true);
		await f.runtime.exec({ command: "true" }, f.root);
		expect(f.createKernel.mock.calls[1]![0]).toHaveProperty("restore", { os: "saved" });
		await expect(stat(path.join(f.options.snapshots, "guest.snapshot"))).rejects.toMatchObject({ code: "ENOENT" });
	});
	it("falls back on corrupt or incompatible snapshots", async () => {
		const f = await runtimeFixture(); await mkdir(f.options.snapshots);
		await writeFile(path.join(f.options.snapshots, "guest.snapshot"), "corrupt");
		await f.runtime.exec({ command: "true" }, f.root);
		expect(f.createKernel).toHaveBeenCalledTimes(1);
		await f.runtime.idle();
		f.createKernel.mockRejectedValueOnce(new Error("bad fingerprint"));
		await f.runtime.exec({ command: "true" }, f.root);
		expect(f.createKernel).toHaveBeenCalledTimes(3);
	});
	it("enforces shared active-guest slots, releases on idle, and rejects duplicate owners", async () => {
		const f = await runtimeFixture();
		const other = new UnkernelRuntime({ ...f.options, snapshots: path.join(f.base, "other") }); cleanups.push(() => other.close());
		const duplicate = new UnkernelRuntime(f.options); cleanups.push(() => duplicate.close());
		await f.runtime.exec({ command: "true" }, f.root);
		await expect(other.exec({ command: "true" }, f.root)).rejects.toThrow("concurrency limit");
		await expect(duplicate.exec({ command: "true" }, f.root)).rejects.toThrow("already owned");
		await f.runtime.idle();
		await expect(other.exec({ command: "true" }, f.root)).resolves.toHaveProperty("stdout", "guest");
	});
	it("releases its active slot when boot fails", async () => {
		const f = await runtimeFixture(); f.createKernel.mockRejectedValueOnce(new Error("boot failed"));
		await expect(f.runtime.exec({ command: "true" }, f.root)).rejects.toThrow("boot failed");
		const other = new UnkernelRuntime({ ...f.options, snapshots: path.join(f.base, "other") }); cleanups.push(() => other.close());
		await expect(other.exec({ command: "true" }, f.root)).resolves.toHaveProperty("stdout", "guest");
	});
	it("retains the live guest and removes stale snapshots if a commit fails", async () => {
		const f = await runtimeFixture(); await f.runtime.exec({ command: "true" }, f.root);
		const guest = await f.createKernel.mock.results[0]!.value;
		guest.snapshot.mockRejectedValueOnce(new Error("disk full"));
		await expect(f.runtime.idle()).rejects.toThrow("disk full");
		await expect(stat(path.join(f.options.snapshots, "guest.snapshot"))).rejects.toMatchObject({ code: "ENOENT" });
		await f.runtime.exec({ command: "true" }, f.root); expect(f.createKernel).toHaveBeenCalledTimes(1);
	});
	it("keeps the guest's caches between commands and drops them only for a host edit, or before a snapshot", async () => {
		const f = await runtimeFixture();
		const machine: Machine = { backend: "unkernel", root: f.root, exec: (args, cwd) => f.runtime.exec(args, cwd), workspaceChanged: () => f.runtime.markWorkspaceDirty() };
		const run = () => f.runtime.exec({ command: "cat file" }, f.root);
		await run(); await run(); await run();
		// Reading through the file tools is no change.
		await writeFile(path.join(f.root, "file"), "a");
		await handle(machine, "read", { path: "/workspace/file" }); await handle(machine, "readdir", { path: "/workspace" }); await handle(machine, "stat", { path: "/workspace/file" });
		await run();
		expect(f.drops()).toEqual([]);
		// A host write (and each other change of the files) makes the next command look again, once, without dropping file pages.
		await handle(machine, "write", { path: "/workspace/file", data: Buffer.from("b").toString("base64") });
		await run(); await run();
		expect(f.drops()).toEqual(["2"]);
		for (const [op, args] of [["mkdir", { path: "/workspace/d" }], ["rename", { from: "/workspace/d", to: "/workspace/e" }], ["rm", { path: "/workspace/e", recursive: true }]] as const) {
			await handle(machine, op, args); await run();
		}
		expect(f.drops()).toEqual(["2", "2", "2", "2"]);
		// Static apps and Notes also edit the host mount; the next shell command must see their changes.
		await handle(machine, "static_mkdir", { root: "/workspace", path: "notes" });
		await handle(machine, "static_write", { root: "/workspace", path: "notes/document.md", text: "from Notes", expectedRevision: "absent" });
		await run(); await run();
		expect(f.drops()).toEqual(["2", "2", "2", "2", "2"]);
		// A write that fails may have changed something: it counts.
		await expect(handle(machine, "rm", { path: "/workspace/missing" })).rejects.toThrow();
		await run();
		expect(f.drops()).toHaveLength(6);
		// Before a snapshot, everything clean is dropped, so the saved state stays small.
		await f.runtime.idle();
		expect(f.drops().at(-1)).toBe("3");
		const guest = await f.createKernel.mock.results[0]!.value;
		expect(f.exec.mock.invocationCallOrder.at(-1)!).toBeLessThan(guest.snapshot.mock.invocationCallOrder[0]!);
		// A restored guest has nothing cached: it needs no drop for what the host changed while it slept.
		await writeFile(path.join(f.root, "file"), "c"); f.runtime.markWorkspaceDirty();
		await f.runtime.exec({ command: "true" }, f.root);
		expect(f.drops()).toHaveLength(7);
		await f.runtime.idle(); f.runtime.markWorkspaceDirty();
		await run();
		expect(f.drops()).toHaveLength(8);
	});
	it("retries the drop on the next command if it failed, and a change made while it ran is not lost", async () => {
		const f = await runtimeFixture();
		await f.runtime.exec({ command: "true" }, f.root);
		f.runtime.markWorkspaceDirty();
		f.exec.mockResolvedValueOnce({ stdout: "", stderr: "denied", exitCode: 1, signal: null });
		await expect(f.runtime.exec({ command: "true" }, f.root)).rejects.toThrow("denied");
		await f.runtime.exec({ command: "true" }, f.root);
		await f.runtime.exec({ command: "true" }, f.root);
		expect(f.drops()).toEqual(["2", "2"]);
	});
	it("defaults to five minutes before the guest is put to sleep", async () => {
		expect(DEFAULT_IDLE_MS).toBe(300_000);
		const f = await runtimeFixture();
		vi.useFakeTimers();
		try {
			await f.runtime.exec({ command: "true" }, f.root);
			await vi.advanceTimersByTimeAsync(299_000);
			expect(f.exec).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(2_000);
			await vi.waitFor(() => expect(f.drops()).toEqual(["3"]));
		} finally { vi.useRealTimers(); }
	});
	it("serves WASI programs on the guest's vsock until it sleeps or stops, and boots without it where it cannot", async () => {
		const f = await runtimeFixture();
		await f.runtime.exec({ command: "true" }, f.root); await f.runtime.exec({ command: "true" }, f.root);
		expect(f.serveWasiPrograms).toHaveBeenCalledOnce();
		expect(f.serveWasiPrograms.mock.calls[0]![0]).toBe(f.vsock);
		expect(f.wasi.close).not.toHaveBeenCalled();
		await f.runtime.idle();
		expect(f.wasi.close).toHaveBeenCalledOnce();
		await f.runtime.exec({ command: "true" }, f.root);
		expect(f.serveWasiPrograms).toHaveBeenCalledTimes(2);
		await f.runtime.close();
		expect(f.wasi.close).toHaveBeenCalledTimes(2);
		const g = await runtimeFixture();
		g.serveWasiPrograms.mockImplementationOnce(() => { throw new Error("port busy"); });
		const log = vi.fn();
		const runtime = new UnkernelRuntime({ ...g.options, log }); cleanups.push(() => runtime.close());
		await expect(runtime.exec({ command: "true" }, g.root)).resolves.toHaveProperty("exitCode", 0);
		expect(log).toHaveBeenCalledWith(expect.stringContaining("port busy"));
		const h = await runtimeFixture();
		const { serveWasiPrograms: _, ...old } = h.sdk;
		const bare = new UnkernelRuntime({ ...h.options, load: async () => old }); cleanups.push(() => bare.close());
		await expect(bare.exec({ command: "true" }, h.root)).resolves.toHaveProperty("exitCode", 0);
	});
	it("puts /run/kw/bin before ~/.local/bin in commands and terminals, whatever the login profile did to PATH", async () => {
		const { execFileSync } = await import("node:child_process");
		const fixed = (path: string) => execFileSync("/bin/sh", ["-c", `${KW_BIN_FIRST}\nprintf %s "$PATH"`], { env: { PATH: path } }).toString();
		expect(fixed("/home/u/.local/bin:/usr/bin:/run/kw/bin")).toBe("/run/kw/bin:/home/u/.local/bin:/usr/bin:/run/kw/bin");
		expect(fixed("/run/kw/bin:/home/u/.local/bin")).toBe("/run/kw/bin:/home/u/.local/bin");
		expect(fixed("/usr/bin")).toBe("/run/kw/bin:/usr/bin");
		// The same line as an interactive shell's prompt hook, for the login profile that runs before it.
		expect(execFileSync("/bin/sh", ["-c", `eval "$PROMPT_COMMAND"; printf %s "$PATH"`], { env: { PATH: "/home/u/.local/bin", PROMPT_COMMAND: KW_BIN_FIRST } }).toString()).toBe("/run/kw/bin:/home/u/.local/bin");
	});
	it("runs the configured idle timer and serializes concurrent calls", async () => {
		const f = await runtimeFixture(); f.options.load = async () => f.sdk;
		const runtime = new UnkernelRuntime({ ...f.options, idleMs: 10 }); cleanups.push(() => runtime.close());
		await Promise.all([runtime.exec({ command: "a" }, f.root), runtime.exec({ command: "b" }, f.root)]);
		await vi.waitFor(async () => expect(await stat(path.join(f.options.snapshots, "guest.snapshot"))).toBeDefined());
		expect(f.createKernel).toHaveBeenCalledTimes(1);
	});
});

it("wires managed shell and canonical files, denies desktop, and defaults Chromium to WebSocket/proxy with a storage owner", async () => {
	const f = await runtimeFixture();
	await symlink(f.root, path.join(f.base, "alias"));
	const root = await realpath(path.join(f.base, "alias"));
	const machine: Machine = { backend: "unkernel", root, exec: (args, cwd) => f.runtime.exec(args, cwd) };
	await handle(machine, "exec", { command: "pwd", cwd: "/workspace" }); expect(f.exec).toHaveBeenCalledTimes(1);
	await writeFile(path.join(root, "file"), "canonical");
	expect(await handle(machine, "browser_path", { path: "/workspace/file" })).toEqual({ path: path.join(root, "file") });
	const replies: string[] = []; const link = new Link(machine, (s) => replies.push(String(s)));
	link.receive(JSON.stringify({ type: "call", id: "1", op: "driver", args: { tool: "screenshot", thread: "t" } }));
	await vi.waitFor(() => expect(replies.join("")).toContain("has no desktop"));
	const profile = path.join(f.base, "browser");
	const old = { transport: process.env.PIM_BROWSER_TRANSPORT, proxy: process.env.PIM_BROWSER_PROXY_SERVER };
	const env = { PIM_BROWSER_DATA_DIR: profile, PIM_UNKERNEL_SNAPSHOTS: f.options.snapshots, PIM_UNKERNEL_GUARD_DIR: f.options.guard };
	delete process.env.PIM_BROWSER_TRANSPORT;
	const managed = await managedComputer(root, { ...env, PIM_UNKERNEL_IMAGE: "/opt/unkernel/debian.erofs" }, () => {});
	try {
		expect(managed.runtime.options.image).toBe("/opt/unkernel/debian.erofs");
		expect(process.env.PIM_BROWSER_TRANSPORT).toBeUndefined();
		expect(chromiumLaunchOptions(profile, false)).toEqual(expect.arrayContaining(["--remote-debugging-port=0", `--proxy-server=${managed.proxy.url}`, "--proxy-bypass-list=<-loopback>", "--password-store=basic", "--use-mock-keychain"]));
		await expect(managedComputer(root, env, () => {})).rejects.toThrow("owned");
		await prepareBrowserProfile(profile); expect((await stat(profile)).mode & 0o777).toBe(0o700);
	} finally {
		await managed.close();
		for (const [key, value] of [["PIM_BROWSER_TRANSPORT", old.transport], ["PIM_BROWSER_PROXY_SERVER", old.proxy]]) { if (value === undefined) delete process.env[key!]; else process.env[key!] = value; }
	}
});

it("preserves explicit pipe transport opt-in", async () => {
	const { base, root } = await fixture();
	const old = { transport: process.env.PIM_BROWSER_TRANSPORT, proxy: process.env.PIM_BROWSER_PROXY_SERVER };
	process.env.PIM_BROWSER_TRANSPORT = "pipe";
	const managed = await managedComputer(root, { PIM_BROWSER_DATA_DIR: path.join(base, "browser") }, () => {});
	try {
		expect(process.env.PIM_BROWSER_TRANSPORT).toBe("pipe");
		expect(chromiumLaunchOptions(path.join(base, "browser"), false)).toContain("--remote-debugging-pipe");
	} finally {
		await managed.close();
		for (const [key, value] of [["PIM_BROWSER_TRANSPORT", old.transport], ["PIM_BROWSER_PROXY_SERVER", old.proxy]]) { if (value === undefined) delete process.env[key!]; else process.env[key!] = value; }
	}
});

it.skipIf(!process.env.PIM_UNKERNEL_MODULE)("real pinned worker boots, snapshots, restores host files, and falls back from corruption", async () => {
	const { base, root } = await fixture();
	const runtime = new UnkernelRuntime({ root, snapshots: path.join(base, "snapshots"), guard: path.join(base, "guard"), image: process.env.PIM_UNKERNEL_IMAGE });
	cleanups.push(() => runtime.close());
	const machine: Machine = { backend: "unkernel", root, exec: (args, cwd) => runtime.exec(args, cwd) };
	if (process.env.PIM_UNKERNEL_IMAGE) {
		const distro = await runtime.exec({ command: "cat /usr/lib/kw-distro; id -u; for tool in apt apt-get curl sudo; do command -v \"$tool\" || exit; done; sudo -n true; test -w /workspace" }, root);
		expect(distro.exitCode, distro.stderr).toBe(0);
		expect(distro.stdout).toContain("debian\n1000\n");
		for (const tool of ["apt", "apt-get", "curl", "sudo"]) expect(distro.stdout).toMatch(new RegExp("/[^\\n]*/" + tool + "\\n"));
		if ((await runtime.exec({ command: "cat /usr/lib/kw-image" }, root)).stdout.includes("pim-managed-git-python3")) {
			expect(await runtime.exec({ command: "git --version && python3 --version" }, root)).toMatchObject({ exitCode: 0, stdout: expect.stringMatching(/git version .*\nPython 3\./) });
		}
		// Install a local package without depending on a remote repository.
		const install = await runtime.exec({ command: "mkdir -p /tmp/pkg/DEBIAN /tmp/pkg/usr/local/share; printf 'Package: pim-snapshot-test\\nVersion: 1\\nArchitecture: all\\nMaintainer: test <test@example.com>\\nDescription: snapshot test\\n' > /tmp/pkg/DEBIAN/control; echo installed > /tmp/pkg/usr/local/share/pim-snapshot-test; dpkg-deb --root-owner-group -b /tmp/pkg /tmp/pkg.deb && sudo -n apt-get install -y /tmp/pkg.deb", timeoutMs: 120_000 }, root);
		expect(install.exitCode, install.stderr).toBe(0);
	}
	const first = await handle(machine, "exec", { command: "printf os-state > /tmp/os-proof; printf guest-data > proof; pwd; cat proof", cwd: "/workspace" });
	expect(first).toMatchObject({ exitCode: 0, stdout: "/workspace\nguest-data" });
	expect(await readFile(path.join(root, "proof"), "utf8")).toBe("guest-data");
	await runtime.idle();
	const initialSize = (await stat(path.join(base, "snapshots", "guest.snapshot"))).size;
	// Growing host storage while the guest is asleep never adds it to the saved OS state.
	await writeFile(path.join(root, "large"), Buffer.alloc(16 * 1024 * 1024, 71));
	await writeFile(path.join(root, "proof"), "host-update");
	expect((await stat(path.join(base, "snapshots", "guest.snapshot"))).size).toBe(initialSize);
	const restored = await runtime.exec({ command: "cat /tmp/os-proof; cat proof; cat large > /dev/null; wc -c < large" }, root);
	expect(restored).toMatchObject({ exitCode: 0, stdout: "os-statehost-update16777216\n" });
	if (process.env.PIM_UNKERNEL_IMAGE) expect(await runtime.exec({ command: "dpkg-query -W -f '${Status}' pim-snapshot-test; cat /usr/local/share/pim-snapshot-test" }, root)).toMatchObject({ exitCode: 0, stdout: "install ok installedinstalled\n" });
	await runtime.idle();
	expect((await stat(path.join(base, "snapshots", "guest.snapshot"))).size).toBeLessThan(initialSize + 8 * 1024 * 1024);
	await writeFile(path.join(base, "snapshots", "guest.snapshot"), "corrupt");
	expect(await runtime.exec({ command: "test ! -e /tmp/os-proof && cat proof; wc -c < large" }, root)).toMatchObject({ exitCode: 0, stdout: "host-update16777216\n" });
	expect((await readFile(path.join(root, "large"))).equals(Buffer.alloc(16 * 1024 * 1024, 71))).toBe(true);
}, 300_000);

it("spawns the interactive shell inside the guest and prevents idle snapshots until hangup", async () => {
	const f = await runtimeFixture();
	let end!: (value: unknown) => void;
	const pty = { output: new ReadableStream<Uint8Array>(), write: vi.fn(async () => {}), resize: vi.fn(), close: vi.fn(async () => { end({ type: "closed" }); }), ended: new Promise((resolve) => { end = resolve; }) };
	const spawn = vi.fn(async () => pty);
	const kernel = await f.createKernel({});
	f.createKernel.mockResolvedValueOnce(Object.assign(kernel, { spawn }));
	await f.runtime.openTerminal(100, 40);
	expect(spawn).toHaveBeenCalledWith("/bin/bash", ["-l"], { cwd: "/workspace", env: { PIM_WORKSPACE: "/workspace", TERM: "xterm-256color", PROMPT_COMMAND: KW_BIN_FIRST }, cols: 100, rows: 40 });
	await f.runtime.idle();
	expect(kernel.snapshot).not.toHaveBeenCalled();
	await f.runtime.close();
	expect(pty.close).toHaveBeenCalledOnce();
	expect(kernel.snapshot).toHaveBeenCalledOnce();
});

it.skipIf(!process.env.PIM_UNKERNEL_MODULE)("real interactive PTY runs in the managed guest with control keys, workspace files and resize", async () => {
	const { base, root } = await fixture();
	const runtime = new UnkernelRuntime({ root, snapshots: path.join(base, "snapshots"), guard: path.join(base, "guard"), image: process.env.PIM_UNKERNEL_IMAGE });
	cleanups.push(() => runtime.close());
	const pty = await runtime.openTerminal(80, 24);
	let output = "";
	const reader = (async () => { for await (const bytes of pty.output) output += Buffer.from(bytes).toString(); })();
	try {
		pty.resize(100, 40);
		await pty.write("uname -s; pwd; stty size; echo guest-pty > /workspace/pty-proof\r");
		await vi.waitFor(() => expect(output).toContain("40 100"), { timeout: 30_000 });
		expect(output).toContain("Linux\r\n/workspace\r\n");
		await vi.waitFor(async () => expect(await readFile(path.join(root, "pty-proof"), "utf8")).toBe("guest-pty\n"));
		await pty.write("sleep 30\r");
		await vi.waitFor(() => expect(output).toContain("sleep 30\r\n"));
		await pty.write("\x03");
		await pty.write("echo __PTY_CONTROL_OK__\r");
		await vi.waitFor(() => expect(output).toContain("\r\n__PTY_CONTROL_OK__\r\n"), { timeout: 10_000 });
		await pty.write("exit\r");
		await reader;
		expect(await pty.ended).toMatchObject({ type: "exit", code: 0 });
	} finally { await pty.close(); }
}, 120_000);
