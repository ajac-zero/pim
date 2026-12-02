// Runs in Node against a real display: displayd (../../displayd) starts Xvnc, openbox, the accessibility bus and Pim's own desktop driver (../desktop-driver.ts) for a thread, and
// the computer's DisplayClient calls the driver's tools as an agent's desktop tools do, on a real GTK app. It needs those programs (deploy/Dockerfile.computer installs them; CI's
// `desktop` job too, with PIM_REQUIRE_DESKTOP=1 so a missing one fails rather than skips).
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type DesktopHost, desktopDriver, driverServer, parseSwayTree, parseWindows, pngSize } from "../desktop-driver";
import { DisplayClient } from "../pim-computer";

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = net.createServer();
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as { port: number };
			probe.close(() => resolve(port));
		});
		probe.on("error", reject);
	});
}

const ROOT = path.resolve(import.meta.dirname, "../../..");
const available = (() => {
	try {
		for (const program of ["Xvnc", "openbox", "dbus-daemon", "xauth", "xdotool", "wmctrl"]) execFileSync("sh", ["-c", `command -v ${program}`]);
		execFileSync("python3", ["-c", "import gi; gi.require_version('Atspi', '2.0'); gi.require_version('Gtk', '3.0'); gi.require_version('Gdk', '3.0')"]);
		return true;
	} catch {
		return false;
	}
})();

// A window with a text field, a button and a label that counts the button's presses.
const APP = `#!/usr/bin/env python3
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk
window = Gtk.Window(title="Pim desktop test")
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
entry = Gtk.Entry()
label = Gtk.Label(label="presses: 0")
button = Gtk.Button(label="Count")
count = [0]
def pressed(_):
    count[0] += 1
    label.set_text(f"presses: {count[0]}")
button.connect("clicked", pressed)
for widget in (entry, button, label):
    box.pack_start(widget, False, False, 4)
window.add(box)
window.set_default_size(400, 200)
window.connect("destroy", Gtk.main_quit)
window.show_all()
Gtk.main()
`;

describe("Pim's desktop driver on parsing", () => {
	it("reads wmctrl's listing, titles with spaces included", () => {
		expect(parseWindows("0x00200003  0 13780  441  327  400  200  host Pim test window\n0x0040000a -1 0 0 0 1280 800 N/A \nnot a window\n")).toEqual([
			{ id: 0x200003, pid: 13780, x: 441, y: 327, w: 400, h: 200, title: "Pim test window" },
			{ id: 0x40000a, pid: 0, x: 0, y: 0, w: 1280, h: 800, title: "" },
		]);
	});

	it("survives an aborted HTTP request without crashing the driver server", async () => {
		const server = driverServer("secret", desktopDriver());
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as { port: number };
		try {
			// Wait until the server has entered `for await (req)` and received the partial body chunk, then destroy the socket mid-stream and wait for the server-side request to close.
			let socket!: net.Socket;
			const aborted = new Promise<void>((resolve) => {
				server.once("request", (req) => {
					req.once("data", () => socket.destroy());
					req.once("close", () => resolve());
				});
			});
			socket = net.connect(port, "127.0.0.1", () => {
				socket.write("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer secret\r\nContent-Length: 100\r\n\r\n{\"partial\":");
			});
			await aborted;
			const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
				method: "POST",
				headers: { authorization: "Bearer secret", "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
			});
			expect(res.status).toBe(200);
			expect((await res.json()) as Record<string, unknown>).toMatchObject({ id: 1, result: { serverInfo: { name: "pim-desktop-driver" } } });
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});

/** sway's tree as `swaymsg -t get_tree` gives it: the workspaces of one output, with a split of two windows, a floating dialog and a window in the scratchpad. */
const SWAY_TREE = JSON.stringify({
	id: 1,
	type: "root",
	nodes: [
		{
			id: 2,
			type: "output",
			name: "HEADLESS-1",
			nodes: [
				{
					id: 3,
					type: "workspace",
					name: "1: Main",
					nodes: [
						{
							id: 10,
							type: "con",
							name: null,
							nodes: [
								{ id: 11, type: "con", name: "foot", pid: 100, focused: false, visible: true, rect: { x: 0, y: 22, width: 640, height: 778 }, window_rect: { x: 1, y: 1, width: 638, height: 776 }, nodes: [], floating_nodes: [] },
								{ id: 12, type: "con", name: "Pim desktop test", pid: 200, focused: true, visible: true, rect: { x: 640, y: 22, width: 640, height: 778 }, window_rect: { x: 1, y: 1, width: 638, height: 776 }, nodes: [], floating_nodes: [] },
							],
							floating_nodes: [],
						},
					],
					floating_nodes: [{ id: 13, type: "floating_con", name: "Save as", pid: 200, focused: false, visible: true, rect: { x: 300, y: 200, width: 400, height: 300 }, window_rect: { x: 2, y: 2, width: 396, height: 296 }, nodes: [], floating_nodes: [] }],
				},
				{ id: 4, type: "workspace", name: "4: Browser", nodes: [{ id: 14, type: "con", name: "Chromium", pid: 300, visible: false, rect: { x: 0, y: 22, width: 1280, height: 778 }, nodes: [], floating_nodes: [] }], floating_nodes: [] },
			],
			floating_nodes: [],
		},
	],
	floating_nodes: [],
});

/** A PNG's first bytes: its signature and the header chunk, which says how large it is. */
const png = (width: number, height: number) => {
	const bytes = new Uint8Array(33);
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
	new DataView(bytes.buffer).setUint32(16, width);
	new DataView(bytes.buffer).setUint32(20, height);
	return bytes;
};

describe("Pim's desktop driver on parsing a Wayland display", () => {
	it("reads sway's tree: the windows with their workspaces, where their contents start, and the one in focus", () => {
		const { windows, focused } = parseSwayTree(SWAY_TREE);
		// The split that holds two windows is not one; the floating dialog and the window of another workspace are.
		expect(windows.map((w) => [w.id, w.pid, w.title, w.workspace, w.visible])).toEqual([
			[11, 100, "foot", "1: Main", true],
			[12, 200, "Pim desktop test", "1: Main", true],
			[13, 200, "Save as", "1: Main", true],
			[14, 300, "Chromium", "4: Browser", false],
		]);
		expect(windows[1]).toMatchObject({ x: 640, y: 22, w: 640, h: 778, content: { x: 641, y: 23 } });
		expect(windows[2]?.content).toEqual({ x: 302, y: 202 });
		expect(focused).toBe(12);
		expect(parseSwayTree("not json")).toEqual({ windows: [], focused: undefined });
	});

	it("reads a PNG's size from its header", () => {
		expect(pngSize(png(1280, 800))).toEqual({ width: 1280, height: 800 });
		// As a view into a larger buffer, as a read file's bytes are.
		const inside = new Uint8Array(100);
		inside.set(png(1920, 1080), 10);
		expect(pngSize(inside.subarray(10))).toEqual({ width: 1920, height: 1080 });
	});
});

describe("Pim's desktop driver on a Wayland display, with its programs stood in for", () => {
	/** The programs the driver runs, recorded, with the answers a display would give. */
	function rig(env: Record<string, string> = { WAYLAND_DISPLAY: "wayland-1", SWAYSOCK: "/run/sway.sock" }) {
		const ran: string[] = [];
		const helperAnswers: Record<string, unknown> = {};
		const host: DesktopHost = {
			env,
			async run(command, args) {
				if (command === "python3") {
					ran.push(`atspi ${args[1]}`);
					return JSON.stringify({ ok: helperAnswers[args[1]!] });
				}
				ran.push([command, ...args].join(" "));
				if (command === "swaymsg" && args.includes("get_tree")) return SWAY_TREE;
				if (command === "wmctrl") return "0x00200003  0 13780  441  327  400  200  host Window\n";
				if (command === "xdotool" && args[0] === "getactivewindow") return "2097155\n";
				return "";
			},
			async runBinary(command, args) {
				ran.push([command, ...args].join(" "));
				return png(1280, 800);
			},
			async start() {
				throw new Error("not here");
			},
		};
		return { driver: desktopDriver(host), ran, helperAnswers };
	}
	const text = (result: { content: readonly unknown[] }) => (result.content as { type: string; text?: string }[]).filter((c) => c.type === "text").map((c) => c.text).join("\n");

	it("looks at the desktop with grim, and lists the windows sway has, with their workspaces", async () => {
		const { driver, ran } = rig();
		const result = await driver.call("get_desktop_state", {});
		expect(result.isError).toBeUndefined();
		expect(ran).toContain("grim -");
		expect(ran.some((line) => /wmctrl|xdotool/.test(line))).toBe(false);
		const image = result.content[0] as { type: string; mimeType: string; data: string };
		expect(image).toMatchObject({ type: "image", mimeType: "image/png" });
		expect(Buffer.from(image.data, "base64")).toEqual(Buffer.from(png(1280, 800)));
		expect(text(result)).toBe(
			[
				"The desktop, 1280×800; x and y in desktop_act are this screenshot's pixels.",
				"Windows:",
				'- window_id 11, pid 100: "foot" at (0, 22), 640×778, workspace "1: Main"',
				'- window_id 12, pid 200: "Pim desktop test" at (640, 22), 640×778, workspace "1: Main" (active)',
				'- window_id 13, pid 200: "Save as" at (300, 200), 400×300, workspace "1: Main"',
				'- window_id 14, pid 300: "Chromium" at (0, 22), 1280×778, workspace "4: Browser" (not showing)',
			].join("\n"),
		);
	});

	it("clicks with sway's pointer: focus the window by its container, move, press and let go", async () => {
		const { driver, ran } = rig();
		await driver.call("click", { x: 120, y: 340, window_id: 14 });
		expect(ran.filter((line) => !line.includes("get_tree"))).toEqual([
			"swaymsg [con_id=14] focus",
			"swaymsg --quiet seat seat0 cursor set 120 340; seat seat0 cursor press button1",
			"swaymsg --quiet seat seat0 cursor set 120 340; seat seat0 cursor release button1",
		]);
		ran.length = 0;
		expect(text(await driver.call("right_click", { x: 5, y: 6 }))).toBe("Right-clicked (5, 6).");
		expect(ran.filter((line) => /button/.test(line)).map((line) => line.replace(/.*; /, ""))).toEqual(["seat seat0 cursor press button3", "seat seat0 cursor release button3"]);
		ran.length = 0;
		expect(text(await driver.call("double_click", { x: 5, y: 6 }))).toBe("Double-clicked (5, 6).");
		expect(ran.filter((line) => /press button1/.test(line))).toHaveLength(2);
		expect((await driver.call("click", { x: 1, y: 1, window_id: 999 })).isError).toBe(true);
	});

	it("types and presses keys through wtype where the display has no input helper, names as an agent writes them", async () => {
		const { driver, ran } = rig();
		await driver.call("type_text", { text: "héllo" });
		await driver.call("press_key", { key: "enter" });
		await driver.call("press_key", { key: "ctrl+shift+T" });
		await driver.call("hotkey", { keys: ["cmd", "Page_Down"] });
		await driver.call("hotkey", { keys: ["alt", "F4"] });
		expect(ran.filter((line) => line.startsWith("wtype"))).toEqual([
			"wtype -s 30 -- héllo",
			"wtype -s 30 -k Return",
			"wtype -s 30 -M ctrl -M shift -k t -m shift -m ctrl",
			"wtype -s 30 -M logo -k Next -m logo",
			"wtype -s 30 -M alt -k F4 -m alt",
		]);
		const modifiersOnly = await driver.call("hotkey", { keys: ["ctrl", "shift"] });
		expect(modifiersOnly.isError).toBe(true);
		expect(text(modifiersOnly)).toMatch(/Name a key/);
	});

	it("scrolls with sway's wheel buttons at the place named, or where the pointer is", async () => {
		const { driver, ran } = rig();
		expect(text(await driver.call("scroll", { direction: "down", amount: 3, x: 50, y: 60 }))).toBe("Scrolled down 3 at (50, 60).");
		expect(ran.at(-1)).toBe("swaymsg --quiet seat seat0 cursor set 50 60; seat seat0 cursor press button5; seat seat0 cursor press button5; seat seat0 cursor press button5");
		await driver.call("scroll", { direction: "left", amount: 1 });
		expect(ran.at(-1)).toBe("swaymsg --quiet seat seat0 cursor press button6");
		expect((await driver.call("scroll", { direction: "sideways" })).isError).toBe(true);
	});

	it("adds the window's place to what a native Wayland toolkit says of its elements, which it gives within the window", async () => {
		const { driver, ran, helperAnswers } = rig();
		// The accessibility bus puts the window's frame at (0, 0): a toolkit that doesn't know where its window is.
		helperAnswers.tree = {
			app: "app.py",
			window: "Pim desktop test",
			cut: false,
			elements: [
				{ path: [0], role: "frame", name: "Pim desktop test", states: [], actions: [], x: 0, y: 0, w: 638, h: 776 },
				{ path: [0, 1], role: "button", name: "Count", states: [], actions: ["click"], x: 0, y: 46, w: 638, h: 34 },
				{ path: [0, 2], role: "label", name: "hidden", states: [], actions: [], x: 0, y: 0, w: 0, h: 0 },
			],
		};
		const read = text(await driver.call("get_window_state", { pid: 200 }));
		expect(read).toContain('[1] frame "Pim desktop test" at (641, 23) 638×776');
		expect(read).toContain('[2] button "Count" at (641, 69) 638×34');
		// An element with no place on the screen has none still.
		expect(read).toContain('[3] label "hidden" at (0, 0) 0×0');
		// Acting on it goes to the middle of where it is on the screen.
		helperAnswers.act = { x: 0, y: 46, w: 638, h: 34 };
		ran.length = 0;
		expect(text(await driver.call("click", { element_token: "s1:2", pid: 200 }))).toBe('Clicked button "Count" at (960, 86).');
		expect(ran.filter((line) => /cursor press/.test(line))).toEqual(["swaymsg --quiet seat seat0 cursor set 960 86; seat seat0 cursor press button1"]);
	});

	it("still drives an X display with wmctrl and xdotool", async () => {
		const { driver, ran } = rig({ DISPLAY: ":100" });
		await driver.call("click", { x: 10, y: 20 });
		await driver.call("press_key", { key: "ctrl+s" });
		await driver.call("list_apps", {});
		expect(ran).toContain("xdotool mousemove --sync 10 20 click 1");
		expect(ran).toContain("xdotool key --clearmodifiers -- ctrl+s");
		expect(ran).toContain("wmctrl -lpG");
		expect(ran.some((line) => line.startsWith("swaymsg") || line.startsWith("grim") || line.startsWith("wtype"))).toBe(false);
	});
});

describe.skipIf(!available && process.env.PIM_REQUIRE_DESKTOP !== "1")("Pim's desktop driver on a real display", () => {
	let dir: string;
	let displayd: ChildProcess;
	let displaydLogs = "";
	let client: DisplayClient;
	let url: string;
	const thread = "desktop-test";
	const text = (result: { content: readonly unknown[] }) => (result.content as { type: string; text?: string }[]).filter((c) => c.type === "text").map((c) => c.text).join("\n");
	const readLogs = async () => {
		const parts = [`displayd: ${displaydLogs.trim().slice(-1500) || "(empty)"}`];
		const contexts = await fs.readdir(path.join(dir, "displays")).catch(() => [] as string[]);
		for (const ctx of contexts) {
			const ctxDir = path.join(dir, "displays", ctx);
			const files = (await fs.readdir(ctxDir).catch(() => [] as string[])).filter((f) => f.endsWith(".log")).sort();
			for (const file of files) {
				const content = (await fs.readFile(path.join(ctxDir, file), "utf8").catch(() => "")).trim();
				if (content) parts.push(`${ctx}/${file}: ${content.slice(-800)}`);
			}
		}
		return parts.join("\n");
	};
	const call = async (tool: string, args: Record<string, unknown> = {}) => {
		try {
			const result = await client.call(thread, tool, args);
			return { ...result, text: text(result) };
		} catch (error) {
			const logs = await readLogs();
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`${message}\n--- display diagnostics ---\n${logs}`, { cause: error });
		}
	};
	const until = async <T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> => {
		const deadline = Date.now() + 30_000;
		for (;;) {
			const value = await read();
			if (ok(value) || Date.now() > deadline) return value;
			await new Promise((resolve) => setTimeout(resolve, 300));
		}
	};

	const dumpLogs = async () => {
		console.error(await readLogs());
	};

	beforeAll(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-driver-"));
		await fs.mkdir(path.join(dir, "bin"));
		await fs.writeFile(path.join(dir, "bin", "pim-test-app"), APP, { mode: 0o755 });
		await fs.writeFile(path.join(dir, "token"), "secret\n");
		await fs.mkdir("/tmp/.X11-unix", { recursive: true, mode: 0o1777 }).catch(() => {});
		const port = await freePort();
		displaydLogs = "";
		displayd = spawn(process.execPath, [path.join(ROOT, "services/displayd/src/main.js")], {
			env: {
				PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
				HOME: dir,
				DISPLAYD_TOKEN_FILE: path.join(dir, "token"),
				DISPLAYD_STATE_DIR: path.join(dir, "state"),
				DISPLAYD_CONTEXT_DIR: path.join(dir, "displays"),
				DISPLAYD_PORT: String(port),
				DISPLAYD_DRIVER_BIN: path.join(ROOT, "services/computer/desktop-driver.ts"),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		const record = (chunk: Buffer) => {
			if (displaydLogs.length < 16_000) displaydLogs += chunk.toString("utf8");
		};
		displayd.stdout?.on("data", record);
		displayd.stderr?.on("data", record);
		url = `http://127.0.0.1:${port}`;
		client = new DisplayClient({ url, tokenFile: path.join(dir, "token") });
		await until(() => client.leases(), (leases) => leases !== undefined);
	}, 60_000);

	afterEach(async (ctx) => {
		if (ctx.task.result?.state === "fail") await dumpLogs();
	});

	afterAll(async () => {
		// The display outlives displayd, as it does on a computer: release it first, which ends its processes.
		await fetch(`${url}/release`, { method: "POST", headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: JSON.stringify({ threadId: thread }) }).catch(() => undefined);
		await until(async () => (await client.leases())?.some((one) => one.threadId === thread && one.state !== "gone"), (held) => !held);
		if (displayd && displayd.exitCode === null) {
			const exited = new Promise<void>((resolve) => displayd.once("exit", () => resolve()));
			displayd.kill("SIGTERM");
			await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 3_000))]);
		}
		await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
	});

	it("opens an app, sees and reads it, and uses it with the pointer, the keys and its accessibility tree", async () => {
		const opened = await until(() => call("launch_app", { name: "pim-test-app" }), (r) => !/display_(starting|queued)/.test(r.text));
		expect(opened.isError, opened.text).toBeFalsy();
		const pid = Number(/pid (\d+)/.exec(opened.text)?.[1]);

		const look = await until(() => call("get_desktop_state"), (r) => r.text.includes("Pim desktop test"));
		expect(look.text).toMatch(new RegExp(`window_id \\d+, pid ${pid}: "Pim desktop test"`));
		const shot = look.content.find((c) => (c as { type: string }).type === "image") as { data: string; mimeType: string };
		expect(shot.mimeType).toBe("image/jpeg");
		expect(Buffer.from(shot.data, "base64").subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));

		const apps = await until(() => call("list_apps"), (r) => r.text.includes(`pid ${pid}`));
		expect(apps.text).toContain(`pid ${pid}: "Pim desktop test"`);

		const read = await call("get_window_state", { pid });
		const token = (role: string, name: string) => {
			const line = read.text.split("\n").find((l) => l.includes(`] ${role} ${JSON.stringify(name)}`));
			const snapshot = /Snapshot (s\d+)/.exec(read.text)![1];
			return `${snapshot}:${/^\[(\d+)\]/.exec(line ?? "")?.[1]}`;
		};
		expect(read.text).toMatch(/\] push button "Count"|\] button "Count"/);
		const button = read.text.includes('] push button "Count"') ? token("push button", "Count") : token("button", "Count");
		const field = token("text", "");

		// A click is a real pointer click at the element's middle.
		expect((await call("click", { element_token: button })).text).toMatch(/^Clicked .*"Count" at \(\d+, \d+\)/);
		expect((await call("double_click", { element_token: button })).isError).toBeFalsy();
		const counted = await until(() => call("get_window_state", { pid, query: "presses" }), (r) => r.text.includes("presses: 3"));
		expect(counted.text).toContain('label "presses: 3"');

		// set_value replaces a field's text through the accessibility tree; type_text types after it, and press_key and hotkey reach the field.
		expect((await call("set_value", { element_token: field, value: "héllo" })).isError).toBeFalsy();
		await call("type_text", { element_token: field, text: " there" });
		const typed = await until(() => call("get_window_state", { pid, query: "text" }), (r) => r.text.includes("héllo there"));
		expect(typed.text).toContain('= "héllo there"');
		await call("hotkey", { pid, keys: ["ctrl", "a"] });
		await call("press_key", { pid, key: "backspace" });
		const cleared = await until(() => call("get_window_state", { pid, query: "text" }), (r) => !r.text.includes("héllo"));
		expect(cleared.text).not.toContain("héllo");

		// A token of an element that is gone, or of no read, asks for a new read; kill_app quits only an app of this desktop.
		expect((await call("click", { element_token: "s999:1" })).text).toMatch(/read the window again/);
		expect((await call("kill_app", { pid: process.pid })).text).toMatch(/not an app on this desktop/);
		expect((await call("kill_app", { pid })).text).toBe(`Force-quit ${pid}.`);
		const after = await until(() => call("get_desktop_state"), (r) => !r.text.includes("Pim desktop test"));
		expect(after.text).not.toContain("Pim desktop test");
	});

	it("answers the screen stream's methods that it doesn't stream", async () => {
		const screen = await client.screenOf(thread);
		await expect(screen.open(() => {}, () => {})).rejects.toThrow(/doesn't stream the display/);
	});
});
