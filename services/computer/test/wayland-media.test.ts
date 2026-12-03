import { mkdtempSync, rmSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AnnexBSplitter,
	type Chord,
	type Child,
	chordOf,
	decodePacket,
	encodePacket,
	type InputEvent,
	type Injector,
	type InputRequest,
	askInputHelper,
	inputHelper,
	inputInjector,
	MAX_INFLIGHT,
	outputSize,
	type VideoFrame,
	VIDEO_URL,
	WaylandBridge,
	type WaylandHost,
	wfRecorderArgs,
} from "../wayland-media";

// ---- H.264 made of the NAL units a stream has ----

const START4 = [0, 0, 0, 1];
const START3 = [0, 0, 1];
/** A NAL unit: its start code, a header byte of this type, and the body. */
const nal = (type: number, body: number[] = [], start = START4) => new Uint8Array([...start, 0x60 | type, ...body]);
/** A slice that starts a picture (macroblock 0: the first bit of the body is 1) or one that continues it. */
const slice = (type: 1 | 5, first = true, start = START4) => nal(type, [first ? 0x88 : 0x44, 7, 7], start);
const sps = nal(7, [66, 192, 31]);
const pps = nal(8, [206, 60]);
const join = (...parts: Uint8Array[]) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
};
const types = (data: Uint8Array) => {
	const found: number[] = [];
	for (let i = 0; i + 3 < data.length; i++) if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) found.push(data[i + 3]! & 31);
	return found;
};

describe("the stream's framing", () => {
	it("is two big-endian lengths, the JSON header and the payload", () => {
		const frame: VideoFrame = { session_id: "s", sequence: 3, codec_epoch: 2, width_px: 1280, height_px: 800, capture_timestamp_us: 123456, codec: "h264", keyframe: true };
		const packet = encodePacket(frame, new Uint8Array([9, 8, 7]));
		const view = new DataView(packet.buffer);
		const header = new TextDecoder().decode(packet.subarray(8, 8 + view.getUint32(0)));
		expect(JSON.parse(header)).toEqual({ direction: "video", message: frame });
		expect(view.getUint32(4)).toBe(3);
		expect([...packet.subarray(packet.length - 3)]).toEqual([9, 8, 7]);
		expect(packet.length).toBe(8 + view.getUint32(0) + 3);
		expect(decodePacket(packet)).toEqual({ frame, payload: new Uint8Array([9, 8, 7]) });
		// A packet cut short, or with bytes after it, isn't one.
		expect(decodePacket(packet.subarray(0, packet.length - 1))).toBeNull();
		expect(decodePacket(join(packet, new Uint8Array([0])))).toBeNull();
	});
});

describe("cutting H.264 into pictures", () => {
	const stream = join(sps, pps, slice(5), slice(1), slice(1), slice(1, false), nal(6, [1]), slice(1), sps, pps, slice(5, true, START3));

	it("makes one access unit of a picture's slices, and says which are keyframes", () => {
		const splitter = new AnnexBSplitter();
		const out = [...splitter.push(stream), ...splitter.flushIdle()];
		expect(out.map((unit) => types(unit.data))).toEqual([[7, 8, 5], [1], [1, 1], [6, 1], [7, 8, 5]]);
		expect(out.map((unit) => unit.keyframe)).toEqual([true, false, false, false, true]);
	});

	it("gives the same pictures however the bytes arrive", () => {
		const whole = new AnnexBSplitter();
		const expected = [...whole.push(stream), ...whole.flushIdle()].map((unit) => [...unit.data]);
		for (const size of [1, 2, 3, 5, 7]) {
			const splitter = new AnnexBSplitter();
			const out = [];
			for (let at = 0; at < stream.length; at += size) out.push(...splitter.push(stream.subarray(at, at + size)));
			out.push(...splitter.flushIdle());
			expect(out.map((unit) => [...unit.data])).toEqual(expected);
		}
	});

	it("holds back the last picture until something follows it, or the stream goes quiet", () => {
		const splitter = new AnnexBSplitter();
		expect(splitter.push(join(sps, pps, slice(5)))).toEqual([]);
		const flushed = splitter.flushIdle();
		expect(flushed).toHaveLength(1);
		expect(flushed[0]?.keyframe).toBe(true);
		// What comes after starts a picture of its own.
		expect(splitter.push(slice(1))).toEqual([]);
		expect(splitter.flushIdle().map((unit) => unit.keyframe)).toEqual([false]);
	});

	it("puts back the parameter sets a keyframe lacks, and leaves a keyframe that has them alone", () => {
		const splitter = new AnnexBSplitter();
		const out = [...splitter.push(join(sps, pps, slice(5), slice(1), slice(5), slice(1))), ...splitter.flushIdle()];
		expect(out.map((unit) => types(unit.data))).toEqual([[7, 8, 5], [1], [7, 8, 5], [1]]);
	});
});

// ---- Keys ----

describe("keys as the desktop takes them", () => {
	const down = (key: string, modifiers: string[] = [], code?: string) => chordOf({ key, code, state: "down", modifiers });

	it("goes by the physical key when there is one, so a shortcut is the same on any layout", () => {
		expect(down("c", ["control"], "KeyC")).toEqual({ keysym: "c", modifiers: ["ctrl"] });
		// A Cyrillic layout's Ctrl+С is still the C key.
		expect(down("с", ["control"], "KeyC")).toEqual({ keysym: "c", modifiers: ["ctrl"] });
		// The digit row, with the logo key.
		expect(down("1", ["command"], "Digit1")).toEqual({ keysym: "1", modifiers: ["logo"] });
		expect(down("Enter", ["option"], "Enter")).toEqual({ keysym: "Return", modifiers: ["alt"] });
		expect(down("f", ["shift", "control", "option", "command"], "KeyF")).toEqual({ keysym: "f", modifiers: ["shift", "ctrl", "alt", "logo"] });
		expect(down("5", [], "Numpad5")).toEqual({ keysym: "KP_5", modifiers: [] });
		expect(down("F5", [], "F5")).toEqual({ keysym: "F5", modifiers: [] });
	});

	it("falls back to the key's name, as the app lowercases it, and its modifiers", () => {
		expect(down("arrowup")).toEqual({ keysym: "Up", modifiers: [] });
		expect(down("enter")).toEqual({ keysym: "Return", modifiers: [] });
		expect(down("pagedown", ["control"])).toEqual({ keysym: "Next", modifiers: ["ctrl"] });
		expect(down("space", ["command"])).toEqual({ keysym: "space", modifiers: ["logo"] });
		expect(down("f11")).toEqual({ keysym: "F11", modifiers: [] });
		expect(down("+", ["control"])).toEqual({ keysym: "plus", modifiers: ["ctrl"] });
		expect(down("é", ["control"])).toEqual({ keysym: "U00e9", modifiers: ["ctrl"] });
		expect(down("C", ["control", "shift"])).toEqual({ keysym: "c", modifiers: ["shift", "ctrl"] });
	});

	it("sends Shift+Tab as the key toolkits know it by", () => {
		expect(down("tab", ["shift"], "Tab")).toEqual({ keysym: "ISO_Left_Tab", modifiers: ["shift"] });
		expect(down("tab", [], "Tab")).toEqual({ keysym: "Tab", modifiers: [] });
	});

	it("takes only a key going down, and not a modifier alone", () => {
		expect(chordOf({ key: "c", code: "KeyC", state: "up", modifiers: ["control"] })).toBeNull();
		expect(down("meta", [], "MetaLeft")).toBeNull();
		expect(down("control", ["control"], "ControlLeft")).toBeNull();
		expect(down("alt", ["option"], "AltRight")).toBeNull();
		expect(down("shift", ["shift"])).toBeNull();
		expect(down("dead")).toBeNull();
	});
});

describe("the injector", () => {
	const run = (code = 0, output = "") => {
		const calls: [string, string[]][] = [];
		return { calls, host: { run: async (command: string, args: string[]) => (calls.push([command, args]), { code, output }) } };
	};

	it("waits for the keymap of wtype's keyboard to be read before pressing keys, which are lost otherwise", async () => {
		const { calls, host } = run();
		await inputInjector(host).text("a");
		expect(calls[0]?.[1].slice(0, 2)).toEqual(["-s", "30"]);
	});

	it("holds a chord's modifiers around its key, and lets go in the other order", async () => {
		const { calls, host } = run();
		await inputInjector(host).key({ keysym: "t", modifiers: ["shift", "ctrl"] });
		expect(calls).toEqual([["wtype", ["-s", "30", "-M", "shift", "-M", "ctrl", "-k", "t", "-m", "ctrl", "-m", "shift"]]]);
	});

	it("types text after `--`, in pieces, so text that starts with a dash is text", async () => {
		const { calls, host } = run();
		await inputInjector(host).text(`-n ${"x".repeat(1500)}`);
		expect(calls.map(([command, args]) => [command, args[2], args[3]?.length])).toEqual([["wtype", "--", 1000], ["wtype", "--", 503]]);
	});

	it("moves the pointer to a whole pixel, and presses or lets go of a button there, in one request", async () => {
		const asked: InputRequest[] = [];
		const injector = inputInjector({ ...run().host, input: async (request) => (asked.push(request), true) });
		await injector.pointer(10, 20);
		await injector.pointer(11.4, 21.6, { button: "right", state: "down" });
		await injector.pointer(11, 22, { button: "left", state: "up" });
		expect(asked).toEqual([
			{ op: "pointer", x: 10, y: 20 },
			{ op: "pointer", x: 11, y: 22, button: "right", state: "down" },
			{ op: "pointer", x: 11, y: 22, button: "left", state: "up" },
		]);
	});

	it("turns the wheel in notches, down and right positive, at a place or where the pointer is", async () => {
		const asked: InputRequest[] = [];
		const injector = inputInjector({ ...run().host, input: async (request) => (asked.push(request), true) });
		await injector.wheel({ x: 3.2, y: 4 }, { x: 0, y: 2 });
		await injector.wheel(null, { x: -1, y: -1 });
		expect(asked).toEqual([
			{ op: "wheel", dx: 0, dy: 2, x: 3, y: 4 },
			{ op: "wheel", dx: -1, dy: -1 },
		]);
	});

	it("says so when the pointer has no input helper to move it, and does not fall back to a program that can't", async () => {
		const { calls, host } = run();
		await expect(inputInjector(host).pointer(1, 2)).rejects.toThrow("input helper");
		await expect(inputInjector({ ...host, input: async () => false }).wheel(null, { x: 0, y: 1 })).rejects.toThrow("input helper");
		expect(calls).toEqual([]);
	});

	it("has the display's input helper press keys and type, and wtype where it can't", async () => {
		const asked: InputRequest[] = [];
		const { calls, host } = run();
		const helped = inputInjector({ ...host, input: async (request) => (asked.push(request), true) });
		await helped.key({ keysym: "a", modifiers: ["ctrl"] });
		await helped.text("héllo");
		expect(asked).toEqual([{ op: "key", keysym: "a", modifiers: ["ctrl"] }, { op: "text", text: "héllo" }]);
		expect(calls).toEqual([]);
		const unhelped = inputInjector({ ...host, input: async () => false });
		await unhelped.key({ keysym: "a", modifiers: [] });
		await unhelped.text("x");
		expect(calls.map(([command, args]) => [command, args.slice(2).join(" ")])).toEqual([["wtype", "-k a"], ["wtype", "-- x"]]);
	});

	it("says what failed, to whoever asked", async () => {
		const { host } = run(1, "Unable to connect\nto socket");
		await expect(inputInjector(host).key({ keysym: "a", modifiers: [] })).rejects.toThrow("wtype failed: to socket");
	});
});

describe("the input helper's socket", () => {
	let dir: string;
	let server: net.Server | undefined;
	beforeEach(() => void (dir = mkdtempSync(pathJoin(tmpdir(), "wm-"))));
	afterEach(() => {
		server?.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const serve = (answer: string, requests: string[] = []) =>
		new Promise<string>((resolve) => {
			const socket = pathJoin(dir, "input.sock");
			server = net.createServer((connection) => {
				connection.once("data", (chunk) => {
					requests.push(chunk.toString("utf8"));
					connection.end(answer);
				});
			});
			server.listen(socket, () => resolve(socket));
		});

	it("takes a request on a line and answers true for an ok", async () => {
		const requests: string[] = [];
		const ask = inputHelper(await serve('{"ok": true}\n', requests));
		expect(await ask({ op: "key", keysym: "BackSpace", modifiers: [] })).toBe(true);
		expect(requests).toEqual(['{"op":"key","keysym":"BackSpace","modifiers":[]}\n']);
	});

	it("gives the whole answer where the request has one, as the windows' list", async () => {
		const answer = { ok: true, output: { width: 1280, height: 800 }, windows: [{ id: 1, title: "Terminal", app_id: "xfce4-terminal", states: ["activated"] }] };
		expect(await askInputHelper(await serve(`${JSON.stringify(answer)}\n`), { op: "windows" })).toEqual(answer);
		expect(await askInputHelper(undefined, { op: "windows" })).toBeUndefined();
	});

	it("answers false for an error, for no socket, for one nobody listens on, and for nonsense", async () => {
		const request: InputRequest = { op: "text", text: "a" };
		expect(await inputHelper(await serve('{"error": "no key for x"}\n'))(request)).toBe(false);
		server?.close();
		expect(await inputHelper(undefined)(request)).toBe(false);
		expect(await inputHelper(pathJoin(dir, "missing.sock"))(request)).toBe(false);
		expect(await inputHelper(await serve("not json"))(request)).toBe(false);
	});
});

describe("the output's size", () => {
	it("is even, and within what an encoder and a browser take", () => {
		expect(outputSize(1001, 601)).toEqual({ width: 1000, height: 600 });
		expect(outputSize(1279.6, 800)).toEqual({ width: 1280, height: 800 });
		expect(outputSize(10, 20)).toEqual({ width: 320, height: 320 });
		expect(outputSize(99999, 99999)).toEqual({ width: 3840, height: 3840 });
		expect(outputSize(Number.NaN, 800)).toBeNull();
	});
});

// ---- The bridge, with no compositor ----

class FakeChild implements Child {
	data: ((chunk: Uint8Array) => void)[] = [];
	exits: ((code: number | null) => void)[] = [];
	written: string[] = [];
	killed = false;
	ended = false;
	onData(listener: (chunk: Uint8Array) => void) {
		this.data.push(listener);
	}
	onExit(listener: (code: number | null) => void) {
		this.exits.push(listener);
	}
	write(chunk: Uint8Array | string) {
		this.written.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
	}
	end() {
		this.ended = true;
	}
	kill() {
		this.killed = true;
	}
	emit(bytes: Uint8Array) {
		for (const listener of this.data) listener(bytes);
	}
	exit(code: number | null) {
		for (const listener of this.exits) listener(code);
	}
}

type Rig = ReturnType<typeof rig>;

function rig(options: { programs?: string[]; outputs?: string; injector?: Partial<Injector> } = {}) {
	const inputs: InputRequest[] = [];
	const programs = new Set(options.programs ?? ["wf-recorder", "grim", "ffmpeg"]);
	const spawned: { command: string; args: string[]; child: FakeChild }[] = [];
	const runs: { command: string; args: string[] }[] = [];
	const warnings: string[] = [];
	const clipboard = { text: "" };
	const host: WaylandHost = {
		has: async (command) => programs.has(command),
		input: async (request) => (inputs.push(request), true),
		run: async (command, args) => {
			runs.push({ command, args });
			if (command === "wlr-randr" && args.includes("--json")) return { code: 0, output: options.outputs ?? JSON.stringify([{ name: "HEADLESS-2", modes: [{ width: 800, height: 600, current: false }, { width: 1920, height: 1080, current: true }] }]) };
			if (command === "wl-paste") return { code: clipboard.text ? 0 : 1, output: clipboard.text };
			return { code: 0, output: "" };
		},
		spawn: (command, args) => {
			const child = new FakeChild();
			spawned.push({ command, args, child });
			return child;
		},
		spawnStreaming: (command, args) => {
			const child = new FakeChild();
			spawned.push({ command, args, child });
			return child;
		},
		warn: (message) => warnings.push(message),
	};
	const injected: string[] = [];
	const injector: Injector = {
		key: async (chord: Chord) => void injected.push(`key ${[...chord.modifiers, chord.keysym].join("+")}`),
		text: async (text) => void injected.push(`text ${text}`),
		pointer: async (x, y, button) => void injected.push(`pointer ${x},${y}${button ? ` ${button.button} ${button.state}` : ""}`),
		wheel: async (at, notches) => void injected.push(`wheel ${at ? `${at.x},${at.y}` : "-"} ${notches.x},${notches.y}`),
	};
	let clock = 1_000_000;
	const bridge = new WaylandBridge(host, { injector: { ...injector, ...options.injector }, now: () => (clock += 33_000) });
	return { bridge, spawned, runs, inputs, warnings, injected, clipboard, encoders: () => spawned.filter((s) => s.command === "wf-recorder" || s.command === "ffmpeg") };
}

/** What a viewer was sent: text messages parsed, and video packets decoded. */
async function watch(r: Rig) {
	const heard: ({ type: string; payload: Record<string, any> } | { video: { frame: VideoFrame; payload: Uint8Array } })[] = [];
	let closed = false;
	const channel = await r.bridge.open(
		(data) => {
			if (typeof data === "string") heard.push(JSON.parse(data));
			else heard.push({ video: decodePacket(data)! });
		},
		() => {
			closed = true;
		},
	);
	await vi.advanceTimersByTimeAsync(0);
	const send = (type: string, payload: unknown) => channel.send(JSON.stringify({ type, payload }));
	const frames = () => heard.flatMap((one) => ("video" in one ? [one.video.frame] : []));
	const texts = () => heard.flatMap((one) => ("type" in one ? [one] : []));
	return { channel, heard, send, frames, texts, isClosed: () => closed, session: () => String(texts().find((m) => m.type === "session_opened")?.payload.session_id) };
}

const keyframe = join(sps, pps, slice(5));
const delta = slice(1);

describe("the Wayland bridge", () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	/** The encoder says something, and the stream goes quiet long enough for it to count as a whole picture. */
	const encode = (r: Rig, ...pictures: Uint8Array[]) => {
		for (const picture of pictures) {
			r.encoders().at(-1)!.child.emit(picture);
			vi.advanceTimersByTime(20);
		}
	};

	it("takes a stream with hello, then the session and the output's size, and costs nothing until then", async () => {
		const r = rig();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(r.spawned).toEqual([]);
		const viewer = await watch(r);
		expect(viewer.texts().map((m) => m.type)).toEqual(["hello", "session_opened"]);
		expect(viewer.texts()[0]?.payload).toEqual({ capabilities: ["frame_ack.v1", "resize.v1", "resize_scale.v1"] });
		expect(viewer.texts()[1]?.payload).toMatchObject({ geometry: { width_px: 1920, height_px: 1080 } });
		expect(viewer.texts()[1]?.payload.session_id).toMatch(/^[0-9a-f-]{36}$/);
		// wf-recorder records the output sway has, to the standard output, as H.264 that lets a viewer begin.
		expect(r.encoders()).toHaveLength(1);
		expect(r.encoders()[0]?.command).toBe("wf-recorder");
		expect(r.encoders()[0]?.args).toEqual(wfRecorderArgs("HEADLESS-2"));
		expect(r.encoders()[0]?.args.join(" ")).toContain("-c libx264 -m h264 -F format=yuv420p");
		// No `fps` filter: it holds each frame until the next one arrives, and a recorder that sends frames as the screen changes sends it only when the screen changes again.
		expect(r.encoders()[0]?.args.join(" ")).not.toContain("fps=30,");
		// wf-recorder 0.3 lets -F override -x (4:4:4, which baseline refuses) and has no -y.
		expect(r.encoders()[0]?.args).not.toContain("-x");
		expect(r.encoders()[0]?.args).not.toContain("-y");
		// Its video goes where the host says, which is a socket and not the buffered standard output.
		expect(r.encoders()[0]?.args.slice(-2)).toEqual(["-f", VIDEO_URL]);
		expect(r.encoders()[0]?.args.join(" ")).toContain("-p preset=ultrafast -p tune=zerolatency -p profile=baseline -p g=300 -p crf=18");
		// Bursts are capped, and the frame rate is told to libx264 (wf-recorder tells it none, which would starve every frame of the budget).
		expect(r.encoders()[0]?.args.join(" ")).toContain("-p maxrate=10M -p bufsize=2M -p x264-params=fps=30/1");
		expect(r.bridge.viewers).toBe(1);
	});

	it("says nothing until open has returned, so the app has its answer to screen_open first, and nothing to a viewer that left meanwhile", async () => {
		const r = rig();
		const heard: string[] = [];
		const channel = await r.bridge.open((data) => void heard.push(String(data)), () => {});
		expect(heard).toEqual([]);
		await vi.advanceTimersByTimeAsync(0);
		expect(heard.map((m) => JSON.parse(m).type)).toEqual(["hello", "session_opened"]);
		const gone: string[] = [];
		const left = await r.bridge.open((data) => void gone.push(String(data)), () => {});
		left.close();
		await vi.advanceTimersByTimeAsync(0);
		expect(gone).toEqual([]);
		channel.close();
	});

	it("nudges the pointer when a quiet desktop's encoder has written nothing, and not when it has", async () => {
		const nudges = (r: Rig) => r.inputs.filter((request) => request.op === "move");
		const quiet = rig();
		await watch(quiet);
		await vi.advanceTimersByTimeAsync(140);
		expect(nudges(quiet)).toEqual([]);
		await vi.advanceTimersByTimeAsync(20);
		expect(nudges(quiet)).toEqual([{ op: "move", dx: 1, dy: 0 }, { op: "move", dx: -1, dy: 0 }]);
		const busy = rig();
		await watch(busy);
		encode(busy, keyframe);
		await vi.advanceTimersByTimeAsync(500);
		expect(nudges(busy)).toEqual([]);
	});

	it("stops the encoder when the last viewer goes, and starts it again for the next", async () => {
		const r = rig();
		const a = await watch(r);
		const b = await watch(r);
		expect(r.encoders()).toHaveLength(1);
		a.channel.close();
		expect(r.encoders()[0]?.child.killed).toBe(false);
		expect(r.bridge.encoding).toBe(true);
		b.channel.close();
		expect(r.encoders()[0]?.child.killed).toBe(true);
		expect(r.bridge.encoding).toBe(false);
		// What the stopped encoder says now is nobody's.
		encode(r, keyframe);
		expect(a.frames()).toEqual([]);
		await watch(r);
		expect(r.encoders()).toHaveLength(2);
		// The clipboard's watch stopped with it.
		expect(r.spawned.filter((s) => s.command === "wl-paste").map((s) => s.child.killed)).toEqual([true, false]);
	});

	it("sends each picture as a packet, from the first keyframe, with the stream's numbering", async () => {
		const r = rig();
		const viewer = await watch(r);
		encode(r, delta, keyframe, delta, delta);
		const frames = viewer.frames();
		// The delta before the keyframe is no use to the decoder.
		expect(frames.map((f) => [f.sequence, f.keyframe])).toEqual([[1, true], [2, false], [3, false]]);
		expect(frames.every((f) => f.session_id === viewer.session() && f.codec === "h264" && f.codec_epoch === 1 && f.width_px === 1920 && f.height_px === 1080)).toBe(true);
		const stamps = frames.map((f) => f.capture_timestamp_us);
		expect(new Set(stamps).size).toBe(3);
		expect([...stamps].sort((a, b) => a - b)).toEqual(stamps);
		const first = viewer.heard.find((one) => "video" in one) as { video: { payload: Uint8Array } };
		expect(types(first.video.payload)).toEqual([7, 8, 5]);
	});

	it("leaves a viewer that falls behind out of the stream until a keyframe, and the acknowledgements catch it up", async () => {
		const r = rig();
		const viewer = await watch(r);
		encode(r, keyframe);
		for (let i = 0; i < MAX_INFLIGHT + 5; i++) encode(r, delta);
		// 1 keyframe and MAX_INFLIGHT deltas are in flight, none acknowledged; the rest are left out.
		expect(viewer.frames()).toHaveLength(MAX_INFLIGHT + 1);
		encode(r, delta);
		expect(viewer.frames()).toHaveLength(MAX_INFLIGHT + 1);
		// Acknowledging doesn't bring back what was left out: the next keyframe does.
		viewer.send("frame_ack", { session_id: viewer.session(), sequence: MAX_INFLIGHT + 1, decode_us: 1000, decode_queue: 0 });
		encode(r, delta);
		expect(viewer.frames()).toHaveLength(MAX_INFLIGHT + 1);
		encode(r, keyframe, delta);
		expect(viewer.frames().slice(MAX_INFLIGHT + 1).map((f) => f.keyframe)).toEqual([true, false]);
		// An acknowledgement of another session counts for nothing.
		const before = viewer.frames().length;
		viewer.send("frame_ack", { session_id: "someone else", sequence: 9999 });
		for (let i = 0; i < MAX_INFLIGHT + 2; i++) encode(r, delta);
		expect(viewer.frames().length - before).toBe(MAX_INFLIGHT - 1);
	});

	it("shows a new viewer the picture at once from the frames since the last keyframe, without starting the encoder again", async () => {
		const r = rig();
		const first = await watch(r);
		encode(r, keyframe, delta, delta);
		const second = await watch(r);
		expect(r.encoders()).toHaveLength(1);
		expect(second.frames().map((f) => f.keyframe)).toEqual([true, false, false]);
		expect(second.frames().map((f) => f.sequence)).toEqual([1, 2, 3]);
		// Both go on with what comes next.
		encode(r, delta);
		expect(first.frames()).toHaveLength(4);
		expect(second.frames()).toHaveLength(4);
	});

	it("starts the encoder again, for a keyframe, when a viewer would be sent more frames than it can keep up with", async () => {
		const r = rig();
		const first = await watch(r);
		encode(r, keyframe);
		for (let i = 0; i < 10; i++) encode(r, delta);
		vi.setSystemTime(Date.now() + 5_000);
		const second = await watch(r);
		expect(r.encoders()).toHaveLength(2);
		expect(r.encoders()[0]?.child.killed).toBe(true);
		expect(second.frames()).toEqual([]);
		encode(r, keyframe, delta);
		expect(second.frames().map((f) => [f.codec_epoch, f.keyframe])).toEqual([[2, true], [2, false]]);
		// The first viewer gets the new keyframe too, in the new epoch, and its numbers go on.
		expect(first.frames().at(-2)).toMatchObject({ codec_epoch: 2, keyframe: true, sequence: 12 });
	});

	it("answers request_keyframe from its own session, at most once a second, without starting the encoder when the desktop hasn't changed", async () => {
		const r = rig();
		const viewer = await watch(r);
		encode(r, keyframe, delta);
		viewer.send("request_keyframe", { session_id: "someone else" });
		expect(viewer.frames()).toHaveLength(2);
		viewer.send("request_keyframe", { session_id: viewer.session() });
		expect(viewer.frames().map((f) => f.keyframe)).toEqual([true, false, true, false]);
		expect(r.encoders()).toHaveLength(1);
		// Many frames later, it is the encoder that gives the keyframe.
		for (let i = 0; i < 10; i++) encode(r, delta);
		vi.setSystemTime(Date.now() + 5_000);
		viewer.send("request_keyframe", { session_id: viewer.session() });
		expect(r.encoders()).toHaveLength(2);
		// Asked again within a second, it doesn't start over once more.
		encode(r, keyframe);
		for (let i = 0; i < 10; i++) encode(r, delta);
		viewer.send("request_keyframe", { session_id: viewer.session() });
		expect(r.encoders()).toHaveLength(2);
	});

	it("turns the app's keys, text, pointer and wheel into input, one after the other", async () => {
		const r = rig();
		const viewer = await watch(r);
		const events: InputEvent[] = [
			{ kind: "key", key: "c", code: "KeyC", state: "down", modifiers: ["control"] },
			{ kind: "key", key: "c", code: "KeyC", state: "up", modifiers: ["control"] },
			{ kind: "text_commit", text: "héllo" },
			{ kind: "pointer", phase: "move", button: null, x_normalized: 0.5, y_normalized: 0.5 },
			{ kind: "pointer", phase: "down", button: "right", x_normalized: 1, y_normalized: 0 },
			{ kind: "pointer", phase: "up", button: "right", x_normalized: 1.5, y_normalized: -3 },
			{ kind: "scroll", x_normalized: 0.25, y_normalized: 0.75, delta_x: 0, delta_y: 100 },
			{ kind: "scroll", x_normalized: 0.25, y_normalized: 0.75, delta_x: 0, delta_y: 20 },
			{ kind: "scroll", x_normalized: 0, y_normalized: 0, delta_x: -90, delta_y: 0 },
		];
		viewer.send("interactive_input", { session_id: viewer.session(), first_sequence: 1, events });
		await vi.advanceTimersByTimeAsync(10);
		expect(r.injected).toEqual([
			"key ctrl+c",
			"text héllo",
			// 1920×1080: the middle is 959.5 and 539.5, which round up; the edges are the last pixels.
			"pointer 960,540",
			"pointer 1919,0 right down",
			"pointer 1919,0 right up",
			// 100 pixels are two notches, with 20 left over; 20 more make a third.
			"wheel 480,809 0,2",
			"wheel 480,809 0,1",
			"wheel 0,0 -2,0",
		]);
		// Input that isn't for this session is not done.
		viewer.send("interactive_input", { session_id: "someone else", first_sequence: 1, events });
		await vi.advanceTimersByTimeAsync(10);
		expect(r.injected).toHaveLength(8);
		expect(r.warnings).toEqual([]);
	});

	it("leaves out a pointer move that the next one overtakes while input is being done", async () => {
		let release: () => void = () => {};
		const r = rig({
			injector: {
				pointer: async (x) => {
					if (r.injected.length === 0) await new Promise<void>((resolve) => (release = resolve));
					r.injected.push(`at ${x}`);
				},
			},
		});
		const viewer = await watch(r);
		const move = (x: number): InputEvent => ({ kind: "pointer", phase: "move", button: null, x_normalized: x, y_normalized: 0 });
		const input = (...events: InputEvent[]) => viewer.send("interactive_input", { session_id: viewer.session(), first_sequence: 1, events });
		input(move(0));
		await vi.advanceTimersByTimeAsync(1);
		// The first is being done; two more arrive and wait, and the second of them is all that is left.
		input(move(0.1));
		input(move(0.2));
		release();
		await vi.advanceTimersByTimeAsync(10);
		expect(r.injected).toEqual(["at 0", "at 384"]);
	});

	it("says when input fails, and goes on with the input after it", async () => {
		const r = rig({
			injector: {
				key: async () => {
					throw new Error("wtype failed: no virtual keyboard");
				},
			},
		});
		const viewer = await watch(r);
		viewer.send("interactive_input", {
			session_id: viewer.session(),
			first_sequence: 1,
			events: [
				{ kind: "key", key: "a", code: "KeyA", state: "down", modifiers: ["control"] },
				{ kind: "text_commit", text: "after" },
			],
		});
		await vi.advanceTimersByTimeAsync(10);
		expect(r.injected).toEqual(["text after"]);
		expect(r.warnings).toEqual(["input failed: wtype failed: no virtual keyboard"]);
	});

	it("resizes the output and starts the encoder again at the new size", async () => {
		const r = rig();
		const viewer = await watch(r);
		encode(r, keyframe);
		viewer.send("resize", { width_px: 1001, height_px: 601 });
		await vi.advanceTimersByTimeAsync(10);
		expect(r.runs.at(-1)).toEqual({ command: "wlr-randr", args: ["--output", "HEADLESS-2", "--on", "--custom-mode", "1000x600@30Hz", "--scale", "1"] });
		expect(r.encoders()).toHaveLength(2);
		expect(r.encoders()[0]?.child.killed).toBe(true);
		encode(r, keyframe, delta);
		expect(viewer.frames().at(-1)).toMatchObject({ width_px: 1000, height_px: 600, codec_epoch: 2 });
		// The pointer is mapped onto the new size.
		viewer.send("interactive_input", { session_id: viewer.session(), first_sequence: 1, events: [{ kind: "pointer", phase: "move", button: null, x_normalized: 1, y_normalized: 1 }] });
		await vi.advanceTimersByTimeAsync(10);
		expect(r.injected).toEqual(["pointer 999,599"]);
		// The same size again, or nonsense, does nothing.
		const encoders = r.encoders().length;
		viewer.send("resize", { width_px: 1000, height_px: 600 });
		viewer.send("resize", { width_px: "wide", height_px: 600 });
		await vi.advanceTimersByTimeAsync(10);
		expect(r.encoders()).toHaveLength(encoders);
		expect(r.runs.filter((run) => run.command === "wlr-randr" && run.args.includes("--custom-mode"))).toHaveLength(1);
	});

	it("sets the output's scale with its size, and again for a new scale at the same size; only 1 and 2 are scales", async () => {
		const r = rig();
		const viewer = await watch(r);
		encode(r, keyframe);
		const modes = () => r.runs.filter((run) => run.command === "wlr-randr" && run.args.includes("--custom-mode")).map((run) => run.args.slice(3).join(" "));
		viewer.send("resize", { width_px: 2252, height_px: 1408, scale: 2 });
		await vi.advanceTimersByTimeAsync(10);
		expect(modes()).toEqual(["--custom-mode 2252x1408@30Hz --scale 2"]);
		encode(r, keyframe, delta);
		expect(viewer.frames().at(-1)).toMatchObject({ width_px: 2252, height_px: 1408 });
		// The pointer is a fraction of the output's pixels, whatever its scale: the last pixel is the corner.
		viewer.send("interactive_input", { session_id: viewer.session(), first_sequence: 1, events: [{ kind: "pointer", phase: "move", button: null, x_normalized: 1, y_normalized: 0.5 }] });
		await vi.advanceTimersByTimeAsync(10);
		expect(r.injected).toEqual(["pointer 2251,704"]);
		// The same size and scale does nothing; the same size at another scale is a resize; a scale that is neither 1 nor 2 is 1 (a fraction would blur GTK 3).
		for (const resize of [
			{ width_px: 2252, height_px: 1408, scale: 2 },
			{ width_px: 2252, height_px: 1408, scale: 1 },
			{ width_px: 1000, height_px: 600, scale: 1.25 },
			{ width_px: 1000, height_px: 600, scale: "2" },
		]) {
			viewer.send("resize", resize);
			await vi.advanceTimersByTimeAsync(10);
		}
		expect(modes()).toEqual(["--custom-mode 2252x1408@30Hz --scale 2", "--custom-mode 2252x1408@30Hz --scale 1", "--custom-mode 1000x600@30Hz --scale 1"]);
	});

	it("starts from the scale the output already has, so a resize that changes only that is not skipped", async () => {
		const r = rig({ outputs: JSON.stringify([{ name: "HEADLESS-2", scale: 2, modes: [{ width: 1000, height: 600, current: true }] }]) });
		const viewer = await watch(r);
		viewer.send("resize", { width_px: 1000, height_px: 600, scale: 2 });
		viewer.send("resize", { width_px: 1000, height_px: 600, scale: 1 });
		await vi.advanceTimersByTimeAsync(10);
		expect(r.runs.filter((run) => run.args.includes("--custom-mode")).map((run) => run.args.at(-1))).toEqual(["1"]);
	});

	it("puts what the viewer copies on the desktop's clipboard", async () => {
		const r = rig();
		const viewer = await watch(r);
		viewer.send("clipboard_set", { text: "from the browser" });
		const copy = r.spawned.find((s) => s.command === "wl-copy")!;
		expect(copy.args).toEqual(["--type", "text/plain"]);
		expect(copy.child.written).toEqual(["from the browser"]);
		expect(copy.child.ended).toBe(true);
	});

	it("tells viewers what is copied on the desktop, but not what was there before, nor what they put there", async () => {
		const r = rig();
		r.clipboard.text = "old";
		const viewer = await watch(r);
		await vi.advanceTimersByTimeAsync(1);
		const watcher = r.spawned.find((s) => s.command === "wl-paste")!;
		expect(watcher.args).toEqual(["--type", "text", "--watch", "sh", "-c", "base64 -w0; echo"]);
		const line = (text: string) => `${Buffer.from(text).toString("base64")}\n`;
		const say = (text: string) => watcher.child.emit(new TextEncoder().encode(text));
		// The clipboard as it was, which the watch reports when it starts.
		say(line("old"));
		expect(viewer.texts().filter((m) => m.type === "pim_clipboard_text")).toEqual([]);
		// A line may arrive in pieces.
		const copied = line("copied\nwith ünïcode");
		say(copied.slice(0, 7));
		say(copied.slice(7));
		expect(viewer.texts().filter((m) => m.type === "pim_clipboard_text").map((m) => m.payload)).toEqual([{ text: "copied\nwith ünïcode" }]);
		// What the viewer set comes back round, and isn't sent to it again, nor is the same text twice.
		viewer.send("clipboard_set", { text: "from the browser" });
		say(line("from the browser"));
		say(line("copied\nwith ünïcode"));
		say("\n");
		expect(viewer.texts().filter((m) => m.type === "pim_clipboard_text")).toHaveLength(1);
		say(line("something else"));
		expect(viewer.texts().filter((m) => m.type === "pim_clipboard_text")).toHaveLength(2);
	});

	it("reads the clipboard for the app's copy button, and an empty one is not an error", async () => {
		const r = rig();
		r.clipboard.text = "on the desktop";
		expect(await r.bridge.clipboard()).toBe("on the desktop");
		expect(r.runs.at(-1)).toEqual({ command: "wl-paste", args: ["--no-newline", "--type", "text"] });
		r.clipboard.text = "";
		expect(await r.bridge.clipboard()).toBe("");
	});

	it("falls back to grim's frames, fed to ffmpeg, where wf-recorder isn't installed", async () => {
		const r = rig({ programs: ["grim", "ffmpeg"] });
		const viewer = await watch(r);
		const ffmpeg = r.spawned.find((s) => s.command === "ffmpeg")!;
		expect(r.spawned.some((s) => s.command === "wf-recorder")).toBe(false);
		expect(ffmpeg.args.join(" ")).toContain("-c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline");
		const grim = r.spawned.find((s) => s.command === "grim")!;
		expect(grim.args).toEqual(["-t", "ppm", "-o", "HEADLESS-2", "-"]);
		grim.child.emit(new Uint8Array([1, 2, 3]));
		expect(ffmpeg.child.written).toEqual(["\u0001\u0002\u0003"]);
		// Each frame is grabbed after the last, while anyone watches.
		grim.child.exit(0);
		await vi.advanceTimersByTimeAsync(40);
		expect(r.spawned.filter((s) => s.command === "grim")).toHaveLength(2);
		ffmpeg.child.emit(keyframe);
		await vi.advanceTimersByTimeAsync(20);
		expect(viewer.frames().map((f) => f.keyframe)).toEqual([true]);
		viewer.channel.close();
		expect(ffmpeg.child.ended).toBe(true);
		grim.child.exit(0);
		const last = r.spawned.filter((s) => s.command === "grim").at(-1)!;
		last.child.exit(0);
		await vi.advanceTimersByTimeAsync(200);
		expect(r.spawned.filter((s) => s.command === "grim")).toHaveLength(2);
	});

	it("refuses a stream where there is nothing to capture with", async () => {
		const r = rig({ programs: ["grim"] });
		await expect(watch(r)).rejects.toThrow(/wf-recorder, or grim and ffmpeg/);
		expect(r.spawned).toEqual([]);
	});

	it("starts an encoder that has written nothing again", async () => {
		const r = rig();
		await watch(r);
		await vi.advanceTimersByTimeAsync(3_100);
		expect(r.encoders()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(600);
		expect(r.encoders()).toHaveLength(2);
		expect(r.encoders()[0]?.child.killed).toBe(true);
		expect(r.warnings).toEqual(["the encoder sent nothing in 3000 ms"]);
		// One that has written something is left alone, however quiet the desktop is.
		encode(r, keyframe);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(r.encoders()).toHaveLength(2);
	});

	it("starts an encoder that ended again, and gives up on one that keeps ending", async () => {
		const r = rig();
		const viewer = await watch(r);
		r.encoders()[0]!.child.exit(1);
		await vi.advanceTimersByTimeAsync(600);
		expect(r.encoders()).toHaveLength(2);
		for (let i = 0; i < 3; i++) {
			r.encoders().at(-1)!.child.exit(1);
			await vi.advanceTimersByTimeAsync(600);
		}
		expect(viewer.isClosed()).toBe(true);
		expect(r.bridge.viewers).toBe(0);
		expect(r.encoders()).toHaveLength(4);
	});
});
