// Runs in Node: the computer's display routing talks to a fake displayd and fake Cua Drivers over real HTTP.
import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DisplayClient, handle, Link, type Machine, primaryDesktop, runCommand, type ScreenHost, Terminals } from "../pim-computer";

// The Wayland stream is a module of its own that the computer loads when a display needs it; here it is stood in for.
vi.mock("../wayland-media", () => ({
	waylandScreen: (env: Record<string, string>): ScreenHost => ({
		clipboard: async () => `wayland ${env.WAYLAND_DISPLAY}`,
		async open(onMessage) {
			onMessage(`hello from ${env.WAYLAND_DISPLAY}`);
			return { send: () => {}, close: () => {} };
		},
	}),
}));

type Req = { method: string; url: string; body: any; auth?: string };

function serve(handler: (req: Req) => { status?: number; json: unknown }) {
	const seen: Req[] = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const text = Buffer.concat(chunks).toString();
			const r: Req = { method: req.method!, url: req.url!, body: text ? JSON.parse(text) : undefined, auth: req.headers.authorization };
			seen.push(r);
			const out = handler(r);
			res.writeHead(out.status ?? 200, { "content-type": "application/json" });
			res.end(JSON.stringify(out.json));
		});
	});
	return new Promise<{ base: string; seen: Req[]; close: () => void }>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve({ base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() })),
	);
}

/** A fake Cua Driver MCP server: it answers every tool call with its own name and what it received. */
const fakeDriver = (name: string) =>
	serve((r) => {
		if (r.body.method === "initialize") return { json: { jsonrpc: "2.0", id: r.body.id, result: {} } };
		if (r.body.method === "tools/call") {
			return { json: { jsonrpc: "2.0", id: r.body.id, result: { content: [{ type: "text", text: JSON.stringify({ driver: name, ...r.body.params }) }] } } };
		}
		return { json: {} };
	});

const closers: (() => void)[] = [];
let dir: string;
beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "displays-"));
	await fs.writeFile(path.join(dir, "token"), "secret\n");
});
afterEach(async () => {
	for (const close of closers.splice(0)) close();
	await fs.rm(dir, { recursive: true, force: true });
});
const start = async <T extends { close: () => void }>(server: Promise<T>) => {
	const s = await server;
	closers.push(s.close);
	return s;
};
const tokenFile = () => path.join(dir, "token");

const lease = (thread: string, driver: { base: string }, state = "active") => ({
	threadId: thread,
	state,
	env: { DISPLAY: `:${thread === "a" ? 100 : 101}`, XAUTHORITY: "/x" },
	driver: { base: driver.base, tokenFile: tokenFile() },
});
const text = (result: any) => result.content[0].text as string;

async function setup(leases: (thread: string) => { status?: number; json: unknown }) {
	const primary = await start(fakeDriver("primary"));
	const displayd = await start(serve((r) => (r.url === "/acquire" ? leases(r.body.threadId) : r.url === "/touch" ? { json: {} } : { json: { displays: [] } })));
	const machine = (extra: Partial<Machine> = {}): Machine => ({
		root: dir,
		exec: async (args) => ({ exitCode: 0, signal: null, stdout: JSON.stringify(args.env ?? null), stderr: "", timedOut: false, truncated: false }),
		displays: new DisplayClient({ url: displayd.base, tokenFile: tokenFile() }),
		...extra,
	});
	return { primary, displayd, machine };
}

describe("driver calls with a thread", () => {
	it("routes two threads to their own displays, touches them, and defaults input to the foreground", async () => {
		const a = await start(fakeDriver("a"));
		const b = await start(fakeDriver("b"));
		const { primary, displayd, machine } = await setup((t) => ({ json: { lease: lease(t, t === "a" ? a : b) } }));
		const m = machine();
		const one = await (m.displays as DisplayClient).call("a", "click", { x: 1 });
		const two = await (m.displays as DisplayClient).call("b", "get_desktop_state", { session: "pim-b" });
		expect(JSON.parse(text(one))).toMatchObject({ driver: "a", name: "click", arguments: { x: 1, delivery_mode: "foreground" } });
		const sent = JSON.parse(text(two));
		expect(sent).toMatchObject({ driver: "b", name: "get_desktop_state" });
		expect(sent.arguments.delivery_mode).toBeUndefined();
		expect(sent.arguments.session).toMatch(/^pim-b-/);
		expect(displayd.seen.filter((r) => r.url === "/touch").map((r) => r.body.threadId)).toEqual(["a", "b"]);
		expect(displayd.seen[0]!.auth).toBe("Bearer secret");
		expect(displayd.seen[0]!.body).toMatchObject({ threadId: "a", waitMs: 60_000 });
		expect(primary.seen).toEqual([]);
		// An explicit delivery mode is kept.
		const kept = await (m.displays as DisplayClient).call("a", "click", { delivery_mode: "background" });
		expect(JSON.parse(text(kept)).arguments.delivery_mode).toBe("background");
	});

	it("surfaces a queued display as a retryable error, not the primary driver", async () => {
		const { primary, machine } = await setup(() => ({ status: 202, json: { lease: { threadId: "a", state: "queued" } } }));
		const result = (await (machine().displays as DisplayClient).call("a", "click", {})) as any;
		expect(result.isError).toBe(true);
		expect(text(result)).toMatch(/^display_queued /);
		expect(primary.seen).toEqual([]);
	});

	it("tells a queued thread its position, estimated wait and who holds the displays", async () => {
		const queue = { position: 2, estimatedWaitSec: 90, holders: [{ threadId: "h1", idleSec: 30, state: "active" }, { threadId: "h2", idleSec: 5, state: "idle" }] };
		const { primary, machine } = await setup(() => ({ status: 202, json: { lease: { threadId: "a", state: "queued", ...queue } } }));
		const result = (await (machine().displays as DisplayClient).call("a", "click", {})) as any;
		expect(result.isError).toBe(true);
		expect(text(result)).toMatch(/^display_queued /);
		expect(text(result)).toContain("position 2");
		expect(text(result)).toContain("estimated wait 90 s");
		expect(text(result)).toContain("h1 (active, idle 30 s)");
		expect(text(result)).toContain("h2 (idle, idle 5 s)");
		expect(text(result)).toMatch(/try again/i);
		expect(primary.seen).toEqual([]);
	});

	it("reports a timeout and a preempted display as retryable errors", async () => {
		const states = { a: { state: "timeout" }, b: { state: "gone", reason: "preempted" } } as const;
		const { machine } = await setup((t) => ({ status: 202, json: { lease: { threadId: t, ...states[t as "a" | "b"] } } }));
		const m = machine().displays as DisplayClient;
		expect(text(await m.call("a", "click", {}))).toMatch(/^display_timeout .*try again/);
		const gone = (await m.call("b", "click", {})) as any;
		expect(gone.isError).toBe(true);
		expect(text(gone)).toMatch(/^display_gone .*preempted.*try again/);
	});

	it("does not call the driver while a person controls the display", async () => {
		const a = await start(fakeDriver("a"));
		const { displayd, machine } = await setup((t) => ({ json: { lease: { ...lease(t, a), control: "user" } } }));
		const result = (await (machine().displays as DisplayClient).call("a", "click", {})) as any;
		expect(result.isError).toBe(true);
		expect(text(result)).toMatch(/^display_user_controlled .*(wait|try again)/i);
		expect(a.seen).toEqual([]);
		expect(displayd.seen.some((r) => r.url === "/touch")).toBe(false);
		// Handed back, the same call goes through.
		const back = await setup((t) => ({ json: { lease: { ...lease(t, a), control: "agent" } } }));
		expect(JSON.parse(text(await (back.machine().displays as DisplayClient).call("a", "click", {}))).driver).toBe("a");
	});

	it("says display_starting while the display comes up", async () => {
		const { machine } = await setup(() => ({ status: 202, json: { lease: { threadId: "a", state: "starting" } } }));
		expect(text(await (machine().displays as DisplayClient).call("a", "click", {}))).toMatch(/^display_starting /);
	});

	it("errors when displayd is unreachable, without touching the primary driver", async () => {
		const primary = await start(fakeDriver("primary"));
		const calls: string[] = [];
		const machine: Machine = {
			root: dir,
			exec: async () => ({}) as never,
			driver: { call: async (tool) => (calls.push(tool), { content: [] }) },
			displays: new DisplayClient({ url: "http://127.0.0.1:1", tokenFile: tokenFile() }),
		};
		const replies: any[] = [];
		const link = new Link(machine, (m) => replies.push(JSON.parse(m as string)));
		link.receive(JSON.stringify({ type: "call", id: "1", op: "driver", args: { tool: "click", arguments: {}, thread: "a" } }));
		await new Promise((r) => setTimeout(r, 200));
		expect(replies[0].error.message).toBe("no display allocated: displayd is not reachable on this computer");
		expect(calls).toEqual([]);
		expect(primary.seen).toEqual([]);
	});

	it("uses the primary driver for a call without a thread", async () => {
		const { machine } = await setup(() => ({ json: {} }));
		const calls: string[] = [];
		const replies: any[] = [];
		const link = new Link(machine({ driver: { call: async (tool) => (calls.push(tool), { content: [] }) } }), (m) => replies.push(JSON.parse(m as string)));
		link.receive(JSON.stringify({ type: "call", id: "1", op: "driver", args: { tool: "list_apps", arguments: {} } }));
		await new Promise((r) => setTimeout(r, 100));
		expect(calls).toEqual(["list_apps"]);
	});
});

describe("exec with a thread", () => {
	it("merges the display's environment only when the thread already holds one, and never acquires", async () => {
		const displayd = await start(
			serve((r) => ({ json: r.url === "/displays" ? { displays: [{ threadId: "a", state: "active", env: { DISPLAY: ":100" } }, { threadId: "q", state: "queued" }] } : {} })),
		);
		const machine: Machine = {
			root: dir,
			exec: async (args) => ({ exitCode: 0, signal: null, stdout: JSON.stringify(args.env ?? null), stderr: "", timedOut: false, truncated: false }),
			displays: new DisplayClient({ url: displayd.base, tokenFile: tokenFile() }),
		};
		const run = async (thread?: string) => JSON.parse(((await handle(machine, "exec", { command: "echo", ...(thread ? { thread } : {}) })) as any).stdout);
		expect(await run("a")).toEqual({ DISPLAY: ":100" });
		expect(await run("other")).toBeNull();
		expect(await run("q")).toBeNull();
		expect(await run()).toBeNull();
		expect(displayd.seen.some((r) => r.url === "/acquire")).toBe(false);
	});
});

describe("a thread's terminal", () => {
	it("shows a thread's commands with their output as it comes, how they ended, and nothing of other threads", async () => {
		const machine: Machine = { root: dir, exec: (args, cwd) => runCommand(args, cwd, dir), terminals: new Terminals() };
		const read = (thread: string, version?: number) => handle(machine, "terminal_read", { thread, ...(version === undefined ? {} : { version }) }) as Promise<any>;
		const running = handle(machine, "exec", { command: "printf 'one\\n'; sleep 0.4; printf 'two\\n' >&2; exit 3", thread: "a", callId: "shell-1" });
		let during: any;
		for (let waited = 0; waited < 2_000; waited += 20) {
			during = await read("a");
			if (during.commands[0]?.output) break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(during.commands).toMatchObject([{ id: 1, callId: "shell-1", command: "printf 'one\\n'; sleep 0.4; printf 'two\\n' >&2; exit 3", cwd: dir, output: "one\n", endedAt: null, exitCode: null }]);
		expect((await running as any).exitCode).toBe(3);
		const after = await read("a");
		expect(after.commands).toMatchObject([{ id: 1, output: "one\ntwo\n", exitCode: 3, timedOut: false }]);
		expect(after.commands[0].endedAt).toEqual(expect.any(Number));
		expect(after.version).toBeGreaterThan(during.version);
		// A reader that has seen this version gets no copy again.
		expect(await read("a", after.version)).toEqual({ version: after.version });
		// Another thread's terminal is its own; a command that names no thread is in none.
		await handle(machine, "exec", { command: "echo b", thread: "b", cwd: "/workspace" });
		await handle(machine, "exec", { command: "echo nobody" });
		expect((await read("a")).commands).toHaveLength(1);
		expect((await read("b")).commands.map((c: any) => c.output)).toEqual(["b\n"]);
		expect(await read("c")).toEqual({ version: 0, commands: [] });
	});

	it("keeps a thread's last twenty commands, with the end of a long output", async () => {
		const terminals = new Terminals();
		for (let i = 1; i <= 22; i++) terminals.start("a", `echo ${i}`, "/workspace").end({ exitCode: 0, signal: null, timedOut: false });
		const long = terminals.start("a", "yes", "/workspace");
		long.write(`${"x".repeat(40_000)}END`);
		const { commands } = terminals.read("a");
		expect(commands!.map((c) => c.command).slice(0, 2)).toEqual(["echo 4", "echo 5"]);
		expect(commands).toHaveLength(20);
		expect(commands!.at(-1)!.output).toHaveLength(32_000);
		expect(commands!.at(-1)!.output.endsWith("END")).toBe(true);
		expect(commands!.at(-1)!.truncated).toBe(true);
	});
});

describe("exec's display environment", () => {
	it("takes the primary display out for a thread without a lease, and leaves other calls alone", async () => {
		const saved = { DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY };
		process.env.DISPLAY = ":1";
		process.env.XAUTHORITY = "/tmp/primary-auth";
		try {
		const displayd = await start(serve((r) => ({ json: r.url === "/displays" ? { displays: [{ threadId: "a", state: "active", env: { DISPLAY: ":100" } }] } : {} })));
		const machine: Machine = {
			root: dir,
			exec: (args, cwd) => runCommand(args, cwd, dir),
			displays: new DisplayClient({ url: displayd.base, tokenFile: tokenFile() }),
		};
		const printed = async (thread?: string) => ((await handle(machine, "exec", { command: "printenv DISPLAY XAUTHORITY", ...(thread ? { thread } : {}) })) as any).stdout;
		expect(await printed("none")).toBe("");
		expect(await printed("a")).toBe(":100\n/tmp/primary-auth\n");
		expect(await printed()).toBe(":1\n/tmp/primary-auth\n");
		displayd.close();
		expect(await printed("none")).toBe("");
		} finally {
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});
});

describe("showing a Wayland display", () => {
	it("streams a display whose environment has a Wayland display with the computer's own stream, and others with cua-spacesd's", async () => {
		const driver = { base: "http://127.0.0.1:1", tokenFile: path.join(dir, "no-such-token") };
		const displayd = await start(
			serve(() => ({
				json: {
					displays: [
						{ threadId: "w", state: "active", driver, env: { WAYLAND_DISPLAY: "wayland-3", XDG_RUNTIME_DIR: "/run/x" } },
						{ threadId: "x", state: "active", driver: { ...driver, base: "http://127.0.0.1:2" }, env: { DISPLAY: ":101" } },
					],
				},
			})),
		);
		const client = new DisplayClient({ url: displayd.base, tokenFile: tokenFile() });
		const wayland = await client.screenOf("w");
		expect(await wayland.clipboard()).toBe("wayland wayland-3");
		// The same display's stream is one: its viewers share the encoder.
		expect(await client.screenOf("w")).toBe(wayland);
		const heard: string[] = [];
		await wayland.open((data) => void heard.push(String(data)), () => {});
		expect(heard).toEqual(["hello from wayland-3"]);
		// An X display has no Wayland to stream: it is Cua's, which has no token here.
		await expect((await client.screenOf("x")).clipboard()).rejects.toThrow(/doesn't stream its desktop/);
	});
});

describe("a PimOS computer's primary desktop", () => {
	it("leases the display `primary` when the person opens it or an agent drives it, keeps it alive while it is shown, and never uses cua-spacesd", async () => {
		const driver = await start(fakeDriver("primary"));
		const primary = { threadId: "primary", state: "active", driver: { base: driver.base, tokenFile: tokenFile() }, env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/x" } };
		const displayd = await start(serve((r) => (r.url === "/acquire" ? { json: { lease: primary } } : r.url === "/displays" ? { json: { displays: [primary] } } : { json: {} })));
		const displays = new DisplayClient({ url: displayd.base, tokenFile: tokenFile() });
		const machine: Machine = { root: dir, exec: async () => ({}) as never, displays, ...primaryDesktop(displays) };
		const sent: any[] = [];
		const link = new Link(machine, (m) => sent.push(typeof m === "string" ? JSON.parse(m) : m));
		const call = async (op: string, args: Record<string, unknown>) => {
			const id = `${op}-${sent.length}`;
			link.receive(JSON.stringify({ type: "call", id, op, args }));
			await vi.waitFor(() => expect(sent.some((m) => m.id === id)).toBe(true));
			return sent.find((m) => m.id === id);
		};
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			// No display is named: the stream is the primary desktop, a Wayland display leased for the thread `primary`.
			expect((await call("screen_open", { channel: 1 })).error).toBeUndefined();
			expect(displayd.seen.find((r) => r.url === "/acquire")!.body).toMatchObject({ threadId: "primary" });
			expect(sent.find((m) => m.type === "screen")).toMatchObject({ channel: 1, data: "hello from wayland-1" });
			expect((await call("screen_clipboard", {})).result).toBe("wayland wayland-1");
			const touches = () => displayd.seen.filter((r) => r.url === "/touch" && r.body.viewer);
			await vi.advanceTimersByTimeAsync(30_000);
			await vi.waitFor(() => expect(touches()).toHaveLength(1));
			expect(touches()[0]!.body).toEqual({ threadId: "primary", viewer: true });
			await call("screen_close", { channel: 1 });
			await vi.advanceTimersByTimeAsync(120_000);
			expect(touches()).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
		// The desktop tools without a thread reach the same display's driver, which input tools use in the foreground.
		const result = await call("driver", { tool: "click", arguments: { x: 1 } });
		expect(JSON.parse(text(result.result))).toMatchObject({ driver: "primary", name: "click", arguments: { x: 1, delivery_mode: "foreground" } });
		// A queued display is the retryable reason, not a blank stream.
		const queued = await start(serve(() => ({ json: { lease: { threadId: "primary", state: "queued", position: 1 } } })));
		const waiting = primaryDesktop(new DisplayClient({ url: queued.base, tokenFile: tokenFile() }));
		await expect(waiting.screen.open(() => {}, () => {})).rejects.toThrow(/display_queued/);
	});
});

describe("showing a thread's display", () => {
	/** A screen source that records which driver base each stream was opened on, and what its streams heard. */
	function fakeScreens() {
		const opened: { base: string; heard: string[]; closed: boolean }[] = [];
		const make = (base: string): ScreenHost => ({
			clipboard: async () => `clipboard of ${base}`,
			async open(onMessage, onClose) {
				const stream = { base, heard: [] as string[], closed: false };
				opened.push(stream);
				onMessage(JSON.stringify({ type: "hello", base }));
				return {
					send: (data) => stream.heard.push(data),
					close: () => {
						stream.closed = true;
						onClose();
					},
				};
			},
		});
		return { opened, make };
	}

	const leases = (driver: { base: string }) => [
		{ ...lease("a", driver), createdAt: 1, lastTouch: Date.now() - 245_000 },
		{ ...lease("u", driver), state: "idle", control: "user", lastTouch: Date.now() - 900_000 },
		{ threadId: "q2", state: "queued", position: 2, estimatedWaitSec: 60 },
		{ threadId: "q1", state: "queued", position: 1, estimatedWaitSec: 30 },
		{ threadId: "s", state: "starting", driver: null },
		{ threadId: "g", state: "gone", reason: "preempted" },
		{ ...lease("primary", driver), createdAt: 0 },
	];

	async function rig() {
		const a = await start(fakeDriver("a"));
		const displayd = await start(
			serve((r) => (r.url === "/displays" ? { json: { displays: leases(a) } } : r.url === "/control" ? { json: { lease: { threadId: r.body.threadId, control: r.body.mode } } } : { json: {} })),
		);
		const screens = fakeScreens();
		const primary = fakeScreens();
		const machine: Machine = {
			root: dir,
			exec: async () => ({}) as never,
			screen: primary.make("primary"),
			displays: new DisplayClient({ url: displayd.base, tokenFile: tokenFile(), screen: screens.make }),
		};
		const sent: any[] = [];
		const link = new Link(machine, (m) => sent.push(typeof m === "string" ? JSON.parse(m) : m));
		const call = async (op: string, args: Record<string, unknown>) => {
			const id = `${op}-${sent.length}`;
			link.receive(JSON.stringify({ type: "call", id, op, args }));
			await vi.waitFor(() => expect(sent.some((m) => m.id === id)).toBe(true));
			return sent.find((m) => m.id === id);
		};
		return { a, displayd, screens, primary, link, sent, call };
	}

	it("lists displays and the queue in order, without gone ones or secrets, with idle time", async () => {
		const { call } = await rig();
		const { result } = await call("displays_list", {});
		expect(result.displays.map((d: any) => [d.threadId, d.state, d.control])).toEqual([["a", "active", "agent"], ["u", "idle", "user"], ["s", "starting", "agent"]]);
		expect(result.displays[0].idleSec).toBeGreaterThanOrEqual(245);
		expect(result.displays[0].idleSec).toBeLessThan(260);
		// A person's own display isn't idle while they have it.
		expect(result.displays[1].idleSec).toBe(0);
		expect(result.queue.map((d: any) => [d.threadId, d.position, d.estimatedWaitSec])).toEqual([["q1", 1, 30], ["q2", 2, 60]]);
		expect(JSON.stringify(result)).not.toMatch(/driver|env|tokenFile/);
	});

	it("streams the thread's own display, and the primary desktop without a display, never leasing", async () => {
		const { a, displayd, screens, primary, call, link, sent } = await rig();
		expect((await call("screen_open", { channel: 1, display: "a" })).error).toBeUndefined();
		expect((await call("screen_open", { channel: 2 })).error).toBeUndefined();
		expect(screens.opened.map((s) => s.base)).toEqual([a.base]);
		expect(primary.opened.map((s) => s.base)).toEqual(["primary"]);
		// Each stream's input goes only to its own.
		link.receive(JSON.stringify({ type: "screen", channel: 1, data: "to-a" }));
		link.receive(JSON.stringify({ type: "screen", channel: 2, data: "to-primary" }));
		expect(screens.opened[0]!.heard).toEqual(["to-a"]);
		expect(primary.opened[0]!.heard).toEqual(["to-primary"]);
		expect(sent.filter((m) => m.type === "screen").map((m) => m.channel)).toEqual([1, 2]);
		expect((await call("screen_clipboard", { display: "a" })).result).toBe(`clipboard of ${a.base}`);
		expect((await call("screen_clipboard", {})).result).toBe("clipboard of primary");
		expect(displayd.seen.some((r) => r.url === "/acquire")).toBe(false);
	});

	it("refuses an unknown, queued, starting or gone display", async () => {
		const { screens, call } = await rig();
		for (const display of ["nobody", "q1", "s", "g"]) {
			const reply = await call("screen_open", { channel: 9, display });
			expect(reply.error?.code, display).toBe("ENODISPLAY");
		}
		expect((await call("screen_clipboard", { display: "q1" })).error?.code).toBe("ENODISPLAY");
		expect(screens.opened).toEqual([]);
	});

	it("tells displayd someone is watching, at once and every 30 seconds, until the stream closes", async () => {
		const { displayd, call } = await rig();
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			await call("screen_open", { channel: 1, display: "a" });
			const touches = () => displayd.seen.filter((r) => r.url === "/touch");
			await vi.waitFor(() => expect(touches()).toHaveLength(1));
			expect(touches()[0]!.body).toEqual({ threadId: "a", viewer: true });
			await vi.advanceTimersByTimeAsync(30_000);
			await vi.waitFor(() => expect(touches()).toHaveLength(2));
			await vi.advanceTimersByTimeAsync(29_000);
			expect(touches()).toHaveLength(2);
			await call("screen_close", { channel: 1 });
			await vi.advanceTimersByTimeAsync(120_000);
			expect(touches()).toHaveLength(2);
			// The primary desktop is never touched this way.
			await call("screen_open", { channel: 2 });
			await vi.advanceTimersByTimeAsync(60_000);
			expect(touches()).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("takes a display over and hands it back through displayd, and says when it has none", async () => {
		const { displayd, call } = await rig();
		expect((await call("display_control", { thread: "a", mode: "user" })).result).toEqual({ control: "user" });
		expect(displayd.seen.find((r) => r.url === "/control")!.body).toEqual({ threadId: "a", mode: "user" });
		expect((await call("display_control", { thread: "a", mode: "agent" })).result).toEqual({ control: "agent" });
		expect((await call("display_control", { thread: "a", mode: "root" })).error?.code).toBe("EINVAL");
		const none = await start(serve(() => ({ status: 404, json: { error: "the thread has no display" } })));
		const machine: Machine = { root: dir, exec: async () => ({}) as never, displays: new DisplayClient({ url: none.base, tokenFile: tokenFile() }) };
		await expect(machine.displays!.control!("x", "user")).rejects.toMatchObject({ code: "ENODISPLAY" });
	});
});
