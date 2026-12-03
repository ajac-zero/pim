// Runs against a real Wayland display: displayd (../../displayd) starts a headless labwc with Xfce's panel and desktop and its input helper, and this test drives it the two ways Pim does, on a real GTK app:
// the agents' desktop tools (../desktop-driver.ts) and the person's stream (../wayland-media.ts), whose video is decoded by ffmpeg. It needs labwc, wlr-randr, wtype, grim, wf-recorder, wl-clipboard,
// the accessibility bus and GTK for Python (deploy/pimos-wayland.packages lists them); without them it is skipped, or fails where PIM_REQUIRE_WAYLAND=1.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error displayd is plain JavaScript, without declarations.
import { RealRunner } from "../../displayd/src/runner.js";
// @ts-expect-error displayd is plain JavaScript, without declarations.
import { waylandEnv } from "../../displayd/src/wayland.js";
import { desktopDriver, realHost } from "../desktop-driver";
import { askInputHelper, decodePacket, waylandScreen } from "../wayland-media";

/** The part of displayd's runner this uses. */
type Runner = { contextDir(id: string): string; start(spec: object): Promise<{ pgid: number }>; probe(spec: object, pgid: number): Promise<boolean>; kill(pgid: number, spec: object): Promise<void> };

const available = (() => {
	try {
		for (const program of ["labwc", "wlr-randr", "wtype", "grim", "wf-recorder", "wl-copy", "wl-paste", "dbus-daemon", "ffmpeg", "python3"]) execFileSync("sh", ["-c", `command -v ${program}`]);
		execFileSync("python3", ["-c", "import gi, ctypes.util; gi.require_version('Atspi', '2.0'); gi.require_version('Gtk', '3.0'); assert ctypes.util.find_library('xkbcommon')"]);
		return true;
	} catch {
		return false;
	}
})();

// An entry, a button and a label that counts the button's presses.
const APP = `#!/usr/bin/env python3
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk
window = Gtk.Window(title="Pim wayland test")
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

describe.skipIf(!available && process.env.PIM_REQUIRE_WAYLAND !== "1")("a real Wayland display", () => {
	let root: string;
	let home: string;
	let runner: Runner;
	let spec: { id: string; env: Record<string, string>; [key: string]: unknown };
	let pgid: number;
	let app: ChildProcess;
	let driver: ReturnType<typeof desktopDriver>;
	const env: Record<string, string> = {};
	const saved: Record<string, string | undefined> = {};
	const text = (result: { content: readonly unknown[] }) => (result.content as { type: string; text?: string }[]).filter((c) => c.type === "text").map((c) => c.text).join("\n");
	const until = async <T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> => {
		const deadline = Date.now() + 20_000;
		for (;;) {
			const value = await read();
			if (ok(value) || Date.now() > deadline) return value;
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
	};
	let pid = 0;
	/** What the app's elements say now, by role and name or value. */
	const read = async (query: string) => text(await driver.call("get_window_state", { pid, query }));

	beforeAll(async () => {
		// A short path: unix sockets have little room.
		root = mkdtempSync("/tmp/pw-");
		// The display's home is a new one, which displayd seeds with labwc's and Xfce's defaults.
		home = path.join(root, "home");
		runner = new RealRunner({ root: path.join(root, "d"), env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), DISPLAYD_BACKEND: "wayland", DISPLAYD_DRIVER_BIN: "/nonexistent" } });
		const dir = runner.contextDir("t");
		spec = { id: "t", display: 100, vncPort: 5910, cdpPort: 9320, driverPort: 3220, dir, geometry: "1280x800", env: waylandEnv(1, dir) };
		pgid = (await runner.start(spec)).pgid;
		await until(() => runner.probe(spec, pgid), Boolean);
		const log = (file: string) => { try { return readFileSync(path.join(dir, file), "utf8"); } catch { return ""; } };
		expect(await runner.probe(spec, pgid), `${log("supervisor.log")}${log("labwc.log")}${log("input.log")}`).toBe(true);
		for (const line of readFileSync(path.join(dir, "env"), "utf8").split("\n")) {
			const m = /^export (\w+)='(.*)'$/.exec(line);
			if (m) env[m[1]!] = m[2]!;
		}
		writeFileSync(path.join(root, "app.py"), APP);
		app = spawn("python3", [path.join(root, "app.py")], { env: { ...process.env, ...env }, stdio: "ignore" });
		pid = app.pid!;
		// The driver reads its display from the process environment.
		for (const [name, value] of Object.entries(env)) {
			saved[name] = process.env[name];
			process.env[name] = value;
		}
		driver = desktopDriver(realHost());
		await until(async () => text(await driver.call("list_apps", {})), (t) => t.includes("Pim wayland test"));
	}, 60_000);

	afterAll(async () => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		app?.kill("SIGKILL");
		if (pgid) await runner.kill(pgid, spec);
		rmSync(root, { recursive: true, force: true });
	});

	// Xfce's panel and desktop are the display's own, started by labwc's autostart from the home's seeded configuration; this runs where they are installed.
	const xfce = (() => {
		try {
			execFileSync("sh", ["-c", "command -v xfce4-panel xfdesktop xfsettingsd"], { stdio: "ignore" });
			return true;
		} catch {
			return false;
		}
	})();
	it.skipIf(!xfce)("seeds the home with labwc's and Xfce's configuration, and runs Xfce's panel and desktop natively on the display", async () => {
		expect(readdirSync(path.join(home, ".config"))).toEqual(expect.arrayContaining(["labwc", "xfce4"]));
		expect(existsSync(path.join(home, ".config/labwc/autostart"))).toBe(true);
		const apps = await until(async () => text(await driver.call("list_apps", {})), (t) => t.includes("xfce4-panel") && t.includes("xfdesktop"));
		expect(apps).toMatch(/- xfce4-panel, pid \d+/);
		expect(apps).toMatch(/- xfdesktop, pid \d+/);
		// A window of the desktop is listed with its app id, and has labwc's titlebar and no place that isn't known.
		expect(text(await driver.call("get_desktop_state", {}))).toMatch(/"Pim wayland test" \(\S+\)/);
	});

	// The desktop is painted by swaybg, over the black layer xfdesktop leaves (displayd/src/desktop.js); the pointer is the person's own, drawn by their browser.
	const grab = () => execFileSync("grim", ["-t", "ppm", "-"], { env: { ...process.env, ...env }, maxBuffer: 16 << 20 });
	const pixel = (ppm: Buffer, x: number, y: number) => {
		const header = /^P6\n(\d+) \d+\n255\n/.exec(ppm.toString("latin1", 0, 32))!;
		const at = header[0].length + (y * Number(header[1]) + x) * 3;
		return [ppm[at], ppm[at + 1], ppm[at + 2]];
	};
	const swaybg = (() => {
		try {
			execFileSync("sh", ["-c", "command -v swaybg"], { stdio: "ignore" });
			return true;
		} catch {
			return false;
		}
	})();
	it.skipIf(!xfce || !swaybg)("paints the seeded wallpaper under the desktop's icons, which xfdesktop leaves black", async () => {
		const corner = await until(async () => pixel(grab(), 1200, 700), (rgb) => rgb.some((channel) => channel !== 0));
		expect(corner.some((channel) => channel !== 0)).toBe(true);
		expect(existsSync(path.join(home, ".config/labwc/wallpaper.png"))).toBe(true);
	});

	it("draws no pointer into the output, so the stream and the screenshots carry only the person's own", async () => {
		const move = (x: number, y: number) => askInputHelper(env.PIM_INPUT_SOCKET, { op: "pointer", x, y });
		await move(1100, 650);
		const first = grab();
		await move(1180, 720);
		const second = grab();
		// The same pixels with the pointer in two places: a compositor that drew one would differ at both.
		expect(second.equals(first)).toBe(true);
	});

	it("clicks, types and presses shortcuts in a GTK app through the agents' tools: the keys that need a stable keymap too", async () => {
		const state = text(await driver.call("get_window_state", { pid }));
		const token = (role: string) => `s1:${state.split("\n").findIndex((line) => line.includes(`] ${role} `))}`;
		expect(state).toMatch(/button "Count" at \(\d+, \d+\)/);
		// A native Wayland toolkit says where an element is within its window, and labwc doesn't say where the window is: reading the window maximizes it, so the place is known.
		const windows = text(await driver.call("get_desktop_state", {}));
		expect(windows).toMatch(/"Pim wayland test" \(\S+\) at \((\d+), (\d+)\), (\d+)×(\d+), maximized/);
		const [, wx, wy] = /"Pim wayland test" \(\S+\) at \((\d+), (\d+)\)/.exec(windows)!;
		expect(state).toMatch(new RegExp(`frame "Pim wayland test".* at \\(${wx}, ${wy}\\)`));

		await driver.call("click", { element_token: token("button"), pid });
		await driver.call("double_click", { element_token: token("button"), pid });
		expect(await read("presses")).toContain('"presses: 3"');

		await driver.call("click", { element_token: token("text"), pid });
		await driver.call("type_text", { text: "Hello wörld" });
		expect(await read("text")).toContain('= "Hello wörld"');
		// Backspace, Ctrl+A and the arrows are GTK key bindings, which a keymap that changes with every key leaves unanswered.
		await driver.call("press_key", { key: "BackSpace" });
		await driver.call("press_key", { key: "Left" });
		await driver.call("type_text", { text: "!" });
		expect(await read("text")).toContain('= "Hello wör!l"');
		await driver.call("hotkey", { keys: ["ctrl", "a"] });
		await driver.call("press_key", { key: "BackSpace" });
		expect(await read("text")).toMatch(/text "" = ""|text ""/);
		expect(await read("text")).not.toContain("Hello");
	});

	it("streams the display as H.264 that decodes, takes the person's keys, pointer and clipboard, and resizes", async () => {
		const screen = waylandScreen({ ...env });
		const texts: { type: string; payload: Record<string, any> }[] = [];
		const video: { frame: ReturnType<typeof decodePacket> & object; at: number }[] = [];
		const channel = await screen.open(
			(data) => {
				if (typeof data === "string") texts.push(JSON.parse(data));
				else video.push({ frame: decodePacket(data)!, at: Date.now() });
			},
			() => {},
		);
		try {
			// The first messages follow the call's return.
			await until(async () => texts.length, (n) => n >= 2);
			expect(texts.map((m) => m.type)).toEqual(["hello", "session_opened"]);
			const session = texts[1]!.payload.session_id;
			const send = (type: string, payload: object) => channel.send(JSON.stringify({ type, payload }));
			await until(async () => video.length, (n) => n > 0);
			expect(video[0]?.frame.frame).toMatchObject({ keyframe: true, codec: "h264", width_px: 1280, height_px: 800, codec_epoch: 1 });

			// The pointer: the button's middle, as fractions of the display.
			const state = text(await driver.call("get_window_state", { pid, query: "Count" }));
			const [, bx, by, bw, bh] = /at \((\d+), (\d+)\) (\d+)×(\d+)/.exec(state)!.map(Number);
			const before = Number(/presses: (\d+)/.exec(await read("presses"))![1]);
			const at = { x_normalized: (bx! + bw! / 2) / 1280, y_normalized: (by! + bh! / 2) / 800 };
			send("interactive_input", {
				session_id: session,
				first_sequence: 1,
				events: [
					{ kind: "pointer", phase: "move", button: null, ...at },
					{ kind: "pointer", phase: "down", button: "left", ...at },
					{ kind: "pointer", phase: "up", button: "left", ...at },
				],
			});
			expect(await until(() => read("presses"), (t) => t.includes(`"presses: ${before + 1}"`))).toContain(`"presses: ${before + 1}"`);

			// Keys by their physical code, and Ctrl+A with Backspace to clear what was typed.
			const entry = text(await driver.call("get_window_state", { pid, query: "text" }));
			const [, ex, ey] = /at \((\d+), (\d+)\)/.exec(entry)!.map(Number);
			const key = (code: string, k: string, modifiers: string[] = []) => ({ kind: "key", key: k, code, state: "down", modifiers });
			send("interactive_input", {
				session_id: session,
				first_sequence: 4,
				events: [
					{ kind: "pointer", phase: "down", button: "left", x_normalized: (ex! + 20) / 1280, y_normalized: (ey! + 10) / 800 },
					{ kind: "pointer", phase: "up", button: "left", x_normalized: (ex! + 20) / 1280, y_normalized: (ey! + 10) / 800 },
					{ kind: "text_commit", text: "abc" },
					key("KeyA", "a", ["control"]),
					key("Backspace", "backspace"),
					{ kind: "text_commit", text: "ok" },
					key("ArrowLeft", "arrowleft"),
				],
			});
			expect(await until(() => read("text"), (t) => t.includes('= "ok"'))).toContain('= "ok"');

			// Clipboard both ways.
			send("clipboard_set", { text: "from the browser" });
			expect(await until(() => screen.clipboard(), (c) => c === "from the browser")).toBe("from the browser");
			execFileSync("wl-copy", ["copied on the desktop"], { env: { ...process.env, ...env }, stdio: "ignore" });
			await until(async () => texts.some((m) => m.type === "pim_clipboard_text"), Boolean);
			expect(texts.find((m) => m.type === "pim_clipboard_text")?.payload).toEqual({ text: "copied on the desktop" });

			// What is streamed is H.264 that a decoder takes: the first epoch's frames, in one file.
			const first = video.filter((v) => v.frame.frame.codec_epoch === 1);
			writeFileSync(path.join(root, "epoch1.h264"), Buffer.concat(first.map((v) => Buffer.from(v.frame.payload))));
			const probe = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v", "-count_frames", "-show_entries", "stream=codec_name,width,height,nb_read_frames", "-of", "csv=p=0", path.join(root, "epoch1.h264")], { encoding: "utf8" }).trim();
			expect(probe.startsWith("h264,1280,800,")).toBe(true);
			expect(Number(probe.split(",")[3])).toBe(first.length);

			// A resize makes the output that size, rounded to even, and the stream starts again at it.
			send("resize", { width_px: 1001, height_px: 601 });
			await until(async () => video.at(-1)?.frame.frame.codec_epoch, (epoch) => epoch === 2);
			expect(video.at(-1)?.frame.frame).toMatchObject({ width_px: 1000, height_px: 600, codec_epoch: 2 });
			expect(text(await driver.call("get_desktop_state", {}))).toContain("The desktop, 1000×600");
		} finally {
			channel.close();
		}
		// Nobody watching: nothing is capturing.
		await new Promise((resolve) => setTimeout(resolve, 700));
		expect(execFileSync("sh", ["-c", `pgrep -f 'wf-recorder.*${root.replace(/\//g, "\\/")}' || true`], { encoding: "utf8" }).trim()).toBe("");
	}, 60_000);
});
