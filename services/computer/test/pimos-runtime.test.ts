import { execFileSync, spawnSync } from "node:child_process";
import { Buffer } from "node:buffer";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuestTerminals } from "../guest-terminal.ts";
import { pimosComputer } from "../managed-computer.ts";
import { Apps, chromiumLaunchOptions, handle, Link, type Machine } from "../pim-computer.ts";
import { PimOsRuntime } from "../pimos-runtime.ts";

const available = (program: string) => spawnSync(program, ["-V"], { stdio: "ignore" }).error === undefined;
const hasTmux = available("tmux") && available("python3");

let base: string;
let runtime: PimOsRuntime;
let terminals: GuestTerminals;
beforeEach(async () => {
	base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pimos-test-")));
	// A socket of its own, so a test never touches another tmux server.
	runtime = new PimOsRuntime({ root: base, agentTmp: path.join(base, "agents"), socket: `pimos-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`, proxyUrl: "http://127.0.0.1:3128" });
	terminals = new GuestTerminals((cols, rows, session) => runtime.openTerminal(cols, rows, session), { list: () => runtime.listSessions(), kill: (session) => runtime.killSession(session) });
	await runtime.start();
});
afterEach(async () => {
	await terminals.closeAll();
	if (hasTmux) {
		spawnSync("tmux", ["-L", runtime.socket, "kill-server"], { stdio: "ignore" });
		// kill-server returns as soon as the command is sent; the server and its pane shells exit after it. A shell
		// can still write its history into .home while the tree is being removed (ENOTEMPTY), and a program the
		// test left running in a pane (a flood, say) is still being torn down. The server exits only once its
		// panes are gone, so wait until it reports no server before removing anything.
		const gone = await until(() => {
			const result = spawnSync("tmux", ["-L", runtime.socket, "list-sessions"], { encoding: "utf8" });
			return result.status !== 0 && /no server running|error connecting/.test(result.stderr ?? "");
		}, (down) => down);
		expect(gone).toBe(true);
	}
	await fs.rm(base, { recursive: true, force: true });
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async <T>(read: () => T | Promise<T>, done: (value: T) => boolean, ms = 10_000): Promise<T> => {
	for (const end = Date.now() + ms; ; await new Promise((resolve) => setTimeout(resolve, 25))) {
		const value = await read();
		if (done(value) || Date.now() > end) return value;
	}
};

/** What a view has printed so far, read until `text` appears. */
async function screenHas(id: string, text: string, seen = { offset: 0, text: "" }) {
	for (const end = Date.now() + 10_000; Date.now() < end && !seen.text.includes(text);) {
		const read = await terminals.read(id, seen.offset);
		seen.offset = read.offset; seen.text += Buffer.from(read.data, "base64").toString();
		if (read.ended) break;
	}
	return seen;
}
async function type(id: string, sequence: { n: number }, data: string, cols = 100, rows = 30) { await terminals.input(id, ++sequence.n, data, cols, rows); }

describe("the PimOS computer's native shell", () => {
	it("makes its home on the volume, 0700, and keeps what a login shell needs there", async () => {
		const home = path.join(base, ".home");
		expect((await fs.stat(home)).mode & 0o777).toBe(0o700);
		for (const dir of [".config", ".cache"]) expect((await fs.stat(path.join(home, dir))).isDirectory()).toBe(true);
		expect((await fs.stat(path.join(base, "agents"))).isDirectory()).toBe(true);
		// A second start leaves an edited dotfile as it is.
		await fs.writeFile(path.join(home, ".profile"), "edited");
		await runtime.start();
		expect(await fs.readFile(path.join(home, ".profile"), "utf8")).toBe("edited");
	});
	it("runs in /workspace with its own home, a proxy that skips loopback, an agent's own $TMPDIR, and none of this process's secrets", async () => {
		process.env.PIM_COMPUTER_TOKEN = "pimc_secret";
		try {
			const result = await runtime.exec({ command: 'printf "%s\\n" "$PWD" "$HOME" "$PIM_WORKSPACE" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$HTTP_PROXY" "$https_proxy" "$NO_PROXY" "$TMPDIR" "${PIM_COMPUTER_TOKEN-unset}"', thread: "chat-1" }, base);
			expect(result.stdout.split("\n").slice(0, 10)).toEqual([base, `${base}/.home`, base, `${base}/.home/.config`, `${base}/.home/.cache`, "http://127.0.0.1:3128", "http://127.0.0.1:3128", "127.0.0.1,localhost,::1", `${base}/agents/chat-1`, "unset"]);
			expect((await fs.stat(`${base}/agents/chat-1`)).mode & 0o777).toBe(0o700);
			const plain = await runtime.exec({ command: 'printf "%s" "${TMPDIR-unset}"' }, base);
			expect(plain.stdout).toBe("unset");
			const hostile = await runtime.exec({ command: 'printf "%s" "$TMPDIR"', thread: "../../etc" }, base);
			expect(path.dirname(hostile.stdout)).toBe(`${base}/agents`);
		} finally { delete process.env.PIM_COMPUTER_TOKEN; }
	});
	it("starts a shell with what people install into their home, mise's shims first, ahead of the system's PATH, and keeps mise's data in the home", () => {
		const home = `${base}/.home`;
		const env = runtime.env();
		const dirs = env.PATH!.split(":");
		expect(dirs.slice(0, 2)).toEqual([`${home}/.local/share/mise/shims`, `${home}/.local/bin`]);
		expect(dirs.length).toBe(new Set(dirs).size);
		expect(dirs.indexOf("/usr/bin")).toBeGreaterThan(1);
		expect([env.MISE_DATA_DIR, env.MISE_CONFIG_DIR, env.MISE_CACHE_DIR]).toEqual([`${home}/.local/share/mise`, `${home}/.config/mise`, `${home}/.cache/mise`]);
		// A PATH that already has them, as the image's does, is not given them twice.
		const again = new PimOsRuntime({ root: base, env: { PATH: `${home}/.local/bin:/usr/bin`, LANG: "C.UTF-8" } });
		expect(again.env().PATH).toBe(`${home}/.local/share/mise/shims:${home}/.local/bin:/usr/bin`);
	});
	it("tells every command where the hook daemon is, and the chat and agent it is for, as the pim command reads them, without anything a hostile id could add", async () => {
		process.env.PIM_OS_SOCK = "/tmp/hooks-test.sock";
		try {
			const show = 'printf "%s|%s|%s" "${PIM_OS_SOCK-unset}" "${PIM_CHAT_ID-unset}" "${PIM_AGENT_ID-unset}"';
			expect((await runtime.exec({ command: show, thread: "chat-1", agent: "agent_7" }, base)).stdout).toBe("/tmp/hooks-test.sock|chat-1|agent_7");
			expect((await runtime.exec({ command: show }, base)).stdout).toBe("/tmp/hooks-test.sock|unset|unset");
			expect((await runtime.exec({ command: show, thread: "a b;c", agent: "$(x)" }, base)).stdout).toBe("/tmp/hooks-test.sock|unset|unset");
			// A terminal session has the socket too, and no chat of its own.
			await runtime.ensureSession("hooks");
			await new Promise((resolve) => setTimeout(resolve, 100));
			const environment = (await runtime.exec({ command: `tmux -L ${runtime.socket} show-environment -t hooks PIM_OS_SOCK` }, base)).stdout;
			expect(environment.trim()).toBe("PIM_OS_SOCK=/tmp/hooks-test.sock");
			await runtime.killSession("hooks");
		} finally { delete process.env.PIM_OS_SOCK; }
	});
	it("tells every command and terminal the name its prompt shows as $PIM_USER, cut to letters, digits and . _ -, at most 32, and pim when none is left", async () => {
		const user = (value: string | undefined) => new PimOsRuntime({ root: base, env: { PATH: "/usr/bin", ...(value === undefined ? {} : { PIM_USER: value }) } }).env().PIM_USER;
		expect(user("anibal")).toBe("anibal");
		expect(user("a.b_c-9")).toBe("a.b_c-9");
		expect(user(undefined)).toBe("pim");
		expect(user("")).toBe("pim");
		expect(user("$(id);`x` y")).toBe("idxy");
		expect(user("!! ??")).toBe("pim");
		expect(user("a".repeat(40))).toBe("a".repeat(32));
		process.env.PIM_USER = "anibal";
		try {
			expect((await runtime.exec({ command: 'printf "%s" "$PIM_USER"', thread: "chat-1" }, base)).stdout).toBe("anibal");
		} finally { delete process.env.PIM_USER; }
		expect((await runtime.exec({ command: 'printf "%s" "$PIM_USER"' }, base)).stdout).toBe("pim");
	});
	it("refuses a working directory outside /workspace and kills a timed-out command's whole process group", async () => {
		await expect(runtime.exec({ command: "true" }, path.dirname(base))).rejects.toThrow("escapes");
		const started = Date.now();
		const result = await runtime.exec({ command: `sleep 30 & echo $! > ${base}/child.pid; wait`, timeoutMs: 400 }, base);
		expect(result).toMatchObject({ timedOut: true, signal: "SIGKILL" });
		expect(Date.now() - started).toBeLessThan(10_000);
		const pid = Number(await fs.readFile(path.join(base, "child.pid"), "utf8"));
		expect(await until(() => alive(pid), (up) => !up)).toBe(false);
	});
});

describe.skipIf(!hasTmux)("persistent terminal sessions in tmux", () => {
	it("lists, makes and ends sessions by exact name", async () => {
		expect(await runtime.listSessions()).toEqual([]);
		await runtime.ensureSession("main"); await runtime.ensureSession("main"); await runtime.ensureSession("build-2");
		expect((await runtime.listSessions()).sort()).toEqual(["build-2", "main"]);
		// tmux would take "ma" for the prefix of "main".
		expect(await runtime.killSession("ma")).toBe(false);
		expect(await runtime.killSession("main")).toBe(true);
		expect(await runtime.listSessions()).toEqual(["build-2"]);
		expect(await runtime.killSession("main")).toBe(false);
		for (const bad of ["a.b", "a:b", "", "x".repeat(33), "$(id)", "../x"]) await expect(runtime.ensureSession(bad)).rejects.toThrow("session name");
	});
	it("gives the server scrolling, a long history, clipboard and no status line as defaults, even when a session was made by another client", async () => {
		const option = async (flag: string, name: string) => (await runtime.exec({ command: `tmux -L ${runtime.socket} show-options ${flag} -v ${name}` }, base)).stdout.trim();
		await runtime.ensureSession("main");
		expect([await option("-g", "mouse"), await option("-g", "history-limit"), await option("-s", "set-clipboard")]).toEqual(["on", "50000", "on"]);
		expect(await option("-g", "status")).toBe("off");
		await runtime.exec({ command: `tmux -L ${runtime.socket} set -g mouse off \\; set -s set-clipboard off \\; set -g status on` }, base);
		await runtime.ensureSession("main");
		expect([await option("-g", "mouse"), await option("-s", "set-clipboard"), await option("-g", "status")]).toEqual(["on", "on", "off"]);
		// A session made by the desktop's terminal, which does not go through ensureSession, has no status line once the defaults are given.
		await runtime.exec({ command: `tmux -L ${runtime.socket} new-session -d -s desk` }, base);
		await runtime.ensureSession("main");
		expect((await runtime.exec({ command: `tmux -L ${runtime.socket} show-options -t desk -A -v status` }, base)).stdout.trim()).toBe("off");
	});
	it("keeps a session's processes running when its view closes, and shows them again on reattach", async () => {
		const first = await terminals.open(100, 30);
		const seen = { offset: 0, text: "" };
		const n = { n: 0 };
		await type(first.id, n, `echo $$ > ${base}/shell.pid; echo ready-$((20+22))\r`);
		await screenHas(first.id, "ready-42", seen);
		expect(seen.text).toContain("ready-42");
		await type(first.id, n, `(sleep 600 & echo $! > ${base}/sleep.pid; wait) &\r`);
		const sleeper = Number(await until(async () => fs.readFile(path.join(base, "sleep.pid"), "utf8").catch(() => ""), (text) => text.trim() !== "").then(Number));
		await terminals.close(first.id);
		await until(() => runtime.listSessions(), (names) => names.includes("main"));
		expect(await runtime.listSessions()).toEqual(["main"]);
		expect(alive(sleeper)).toBe(true);
		expect(alive(Number(await fs.readFile(path.join(base, "shell.pid"), "utf8")))).toBe(true);
		const again = await terminals.open(100, 30, "main");
		const redrawn = await screenHas(again.id, "ready-42");
		expect(redrawn.text).toContain("ready-42");
	});
	it("gives every named session its own shell, its own history and the container's environment", async () => {
		const a = await terminals.open(90, 24, "alpha"); const b = await terminals.open(90, 24, "beta");
		const n = { n: 0 }; const m = { n: 0 };
		await type(a.id, n, 'printf "A:%s:%s:%s\\n" "$HOME" "$NO_PROXY" "${PIM_COMPUTER_TOKEN-unset}"\r', 90, 24);
		await type(b.id, m, "echo only-in-beta\r", 90, 24);
		const sawA = await screenHas(a.id, `A:${base}/.home:127.0.0.1,localhost,::1:unset`);
		expect(sawA.text).toContain(`A:${base}/.home:127.0.0.1,localhost,::1:unset`);
		expect(sawA.text).not.toContain("only-in-beta");
		// Killing a session whose view is still attaching would be undone by that view, which makes the session when it is missing.
		await screenHas(b.id, "only-in-beta");
		expect((await terminals.sessions())).toEqual({ persistent: true, sessions: expect.arrayContaining(["alpha", "beta"]) });
				expect(await terminals.kill("beta")).toEqual({ killed: true });
		
		// Its view ends with it.
		const seenB = { offset: 0, text: "" };
		await screenHas(b.id, "\u0000never", seenB);
		expect(seenB.text).toContain("only-in-beta");
		expect((await terminals.read(b.id, seenB.offset)).ended).toBe(true);
		expect((await terminals.sessions()).sessions).toEqual(["alpha"]);
	});
	it("follows the view's size, with out-of-band resizes", async () => {
		const view = await terminals.open(100, 30);
		const n = { n: 0 };
		const size = async () => (await until(async () => fs.readFile(path.join(base, "size"), "utf8").catch(() => ""), (text) => text.endsWith("\n"))).trim();
		await type(view.id, n, `stty size > ${base}/size\r`, 100, 30);
		expect(await size()).toBe("30 100");
		await fs.rm(path.join(base, "size"));
		// As the web app does, a resize arrives on its own (an empty input) before the next keys.
		await type(view.id, n, "", 132, 41);
		await new Promise((resolve) => setTimeout(resolve, 300));
		await type(view.id, n, `stty size > ${base}/size\r`, 132, 41);
		expect(await size()).toBe("41 132");
	});
	it("relays raw bytes both ways, and a Ctrl-C reaches a program while its output is unread", async () => {
		const view = await terminals.open(100, 30);
		const n = { n: 0 };
		await type(view.id, n, "yes flood | head -c 3000000 > /dev/null; yes loud\r");
		// Nobody reads, so the helper's buffers fill; the interrupt still gets through.
		await new Promise((resolve) => setTimeout(resolve, 700));
		await type(view.id, n, "\x03");
		await type(view.id, n, "echo back-$((6*7))λ\r");
		const text = await screenHas(view.id, "back-42λ");
		expect(text.text).toContain("back-42λ");
	});
	it("ends the view, and the tmux session, when the shell exits", async () => {
		const view = await terminals.open(100, 30);
		await type(view.id, { n: 0 }, "exit\r");
		const seen = await screenHas(view.id, "\u0000never");
		expect(seen.text).toContain("exited");
		expect(await until(() => runtime.listSessions(), (names) => names.length === 0)).toEqual([]);
	});
	it("tells the helper to hang up when this process vanishes without closing a view", async () => {
		const pty = await runtime.openTerminal(80, 24, "orphan");
		const helper = (execFileSync("pgrep", ["-f", `pty-helper.py 80 24 tmux -L ${runtime.socket}`], { encoding: "utf8" })).trim().split("\n").map(Number)[0]!;
		await pty.close();
		expect(await until(() => alive(helper), (up) => !up)).toBe(false);
		expect(await runtime.listSessions()).toEqual(["orphan"]);
	});
});

describe("the PimOS computer's wiring", () => {
	it("reports non-persistent terminals for a computer without tmux, and refuses a named session there", async () => {
		const pty = { output: new ReadableStream<Uint8Array>(), write: async () => {}, resize: () => {}, close: async () => {}, ended: new Promise(() => {}) };
		const plain = new GuestTerminals(async () => pty);
		expect(await plain.sessions()).toEqual({ persistent: false, sessions: [] });
		await expect(plain.open(80, 24, "extra")).rejects.toThrow("not persistent");
		await expect(plain.kill("main")).rejects.toThrow("not persistent");
	});
	it("serves the session calls on a pimos machine and validates names before anything runs", async () => {
		const machine: Machine = { backend: "pimos", root: base, exec: (args, cwd) => runtime.exec(args, cwd), guestTerminals: terminals };
		expect(await handle(machine, "pty_sessions", {})).toEqual({ persistent: true, sessions: [] });
		for (const session of ["a.b", "x".repeat(33), 7, ""]) await expect(handle(machine, "pty_open", { cols: 80, rows: 24, session })).rejects.toThrow("session");
		await expect(handle(machine, "pty_kill", {})).rejects.toThrow("session");
		await expect(handle(machine, "pty_kill", { session: "a:b" })).rejects.toThrow("session");
		expect(await handle(machine, "pty_kill", { session: "nothere" })).toEqual({ killed: false });
		const hostless: Machine = { root: base, exec: vi.fn() };
		await expect(handle(hostless, "pty_sessions", {})).rejects.toThrow("managed unkernel");
	});
	it("makes the app relay work natively on pimos, and keeps refusing it on unkernel", async () => {
		const apps = new Apps();
		try {
			const call = (machine: Machine, op: string, args: Record<string, unknown>) => new Promise<any>((resolve) => {
				const link = new Link(machine, (message) => resolve(JSON.parse(String(message))));
				link.receive(JSON.stringify({ type: "call", id: "1", op, args }));
			});
			const port = await new Promise<number>((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
			await fs.mkdir(path.join(base, "site"));
			await fs.writeFile(path.join(base, "site", "server.js"), 'require("node:http").createServer((req, res) => res.end("hello " + req.url)).listen(Number(process.env.PORT), "127.0.0.1");');
			const id = "0a1b2c3d-0000-4000-8000-0000000000aa";
			const pimos: Machine = { backend: "pimos", root: base, exec: (args, cwd) => runtime.exec(args, cwd), apps };
			const started = await call(pimos, "app_start", { id, dir: "/workspace/site", command: `${JSON.stringify(process.execPath)} server.js`, port });
			expect(started.error).toBeUndefined();
			const answered = await call(pimos, "app_http", { id, method: "GET", path: "/x", headers: [] });
			expect(Buffer.from(answered.result.body, "base64").toString()).toBe("hello /x");
			const unkernel: Machine = { ...pimos, backend: "unkernel" };
			expect((await call(unkernel, "app_status", {})).error?.code).toBe("ENOSYS");
		} finally { await apps.stopAll(); }
	});
	it("is a managed computer: it starts the shell's home, a proxy and a storage owner, and closes them", async () => {
		const browser = path.join(base, "browser");
		const old = { proxy: process.env.PIM_BROWSER_PROXY_SERVER, loopback: process.env.PIM_BROWSER_LOOPBACK };
		const computer = await pimosComputer(base, { PIM_BROWSER_DATA_DIR: browser }, () => {});
		try {
			expect(computer.runtime).toBeInstanceOf(PimOsRuntime);
			expect(computer.terminals.persistent).toBe(true);
			expect(process.env.PIM_BROWSER_LOOPBACK).toBe("direct");
			expect(chromiumLaunchOptions(path.join(base, "profile"), false)).toEqual(expect.arrayContaining([`--proxy-server=${computer.proxy.url}`]));
			expect(chromiumLaunchOptions(path.join(base, "profile"), false)).not.toContain("--proxy-bypass-list=<-loopback>");
			expect(computer.proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
			await expect(pimosComputer(base, { PIM_BROWSER_DATA_DIR: browser }, () => {})).rejects.toThrow("owned");
		} finally {
			await computer.close();
			for (const [key, value] of [["PIM_BROWSER_PROXY_SERVER", old.proxy], ["PIM_BROWSER_LOOPBACK", old.loopback]] as const) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
		}
	});
});
