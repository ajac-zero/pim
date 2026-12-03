/**
 * A Wayland desktop as a stream the person's app plays: the media plane the app speaks (rcdp wire v2, which `web/src/lib/computer-screen.ts` is the client of),
 * served here for a display that displayd runs under `DISPLAYD_BACKEND=wayland` (services/displayd/src/wayland.js), so a computer without Cua's cua-spacesd
 * streams its desktop too. pim-computer opens it for a display whose environment has a `WAYLAND_DISPLAY` (`DisplayClient.screenOf`).
 *
 * The wire, as the app reads it:
 *   - text messages `{type, payload}`. This side sends `hello` (`capabilities: ["frame_ack.v1", "resize.v1", "resize_scale.v1"]`: the second says `resize` is taken, which is how the app knows to send it, and the third that it takes `scale` with it) and `session_opened` (`session_id`, `geometry`) first; and
 *     `pim_clipboard_text` when the desktop's clipboard changes. The app sends `interactive_input` (`session_id`, `first_sequence`, `events`), `frame_ack`,
 *     `request_keyframe`, `resize` (`width_px` and `height_px`, in the output's pixels, and `scale`, 1 or 2) and `clipboard_set` (`text`).
 *   - binary packets, which are video: two big-endian lengths (of the header and of the payload), the JSON header `{direction: "video", message: VideoFrame}`,
 *     and one H.264 access unit in Annex B form.
 *
 * Capturing costs nothing while nobody watches: the encoder (`wf-recorder`, or `grim` frames fed to `ffmpeg` where it is not installed) starts when the first
 * viewer opens a stream and stops when the last one closes. A viewer that joins, or asks for a keyframe, is sent the frames since the last keyframe when there
 * are few of them (a desktop that has not changed since sends none, so its picture is there at once), and otherwise the encoder starts again, which begins with one.
 * A viewer that falls behind (more than `MAX_INFLIGHT` frames not acknowledged) is sent no more frames until its next keyframe.
 *
 * Input goes in through the display's input helper (services/displayd/src/wayland-input.py: a virtual pointer, and a virtual keyboard with a keymap that
 * stays the same, which GTK's key bindings need); where a display has no helper, keys and text go through `wtype`. `Injector` is how tests do without them.
 * The output is looked at and resized with `wlr-randr`, which labwc, like any wlroots compositor, answers.
 */
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { ScreenChannel, ScreenHost } from "./pim-computer.ts";

// ---- The wire ----

/** A video packet's header, as the media plane describes each frame. */
export type VideoFrame = {
	session_id: string;
	sequence: number;
	codec_epoch: number;
	width_px: number;
	height_px: number;
	capture_timestamp_us: number;
	codec: "h264";
	keyframe: boolean;
};

/** A binary packet: the header's length and the payload's, each in four big-endian bytes, the JSON header, and the payload. */
export function encodePacket(frame: VideoFrame, payload: Uint8Array): Uint8Array {
	const header = new TextEncoder().encode(JSON.stringify({ direction: "video", message: frame }));
	const packet = new Uint8Array(8 + header.length + payload.length);
	const view = new DataView(packet.buffer);
	view.setUint32(0, header.length);
	view.setUint32(4, payload.length);
	packet.set(header, 8);
	packet.set(payload, 8 + header.length);
	return packet;
}

/** The inverse of `encodePacket`, for whoever reads the stream here (the tests); null for a packet that isn't whole video. */
export function decodePacket(packet: Uint8Array): { frame: VideoFrame; payload: Uint8Array } | null {
	if (packet.length < 8) return null;
	const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
	const headerLength = view.getUint32(0);
	const payloadLength = view.getUint32(4);
	if (8 + headerLength + payloadLength !== packet.length) return null;
	try {
		const header = JSON.parse(new TextDecoder().decode(packet.subarray(8, 8 + headerLength))) as { direction?: string; message?: VideoFrame };
		if (header.direction !== "video" || !header.message) return null;
		return { frame: header.message, payload: packet.subarray(8 + headerLength) };
	} catch {
		return null;
	}
}

// ---- H.264 access units ----

/** The offsets of the start codes in `bytes`, each at its first zero byte (a four-byte start code begins one before `00 00 01`). */
function startCodes(bytes: Uint8Array): number[] {
	const found: number[] = [];
	for (let at = 0; at + 2 < bytes.length; at++) {
		if (bytes[at] === 0 && bytes[at + 1] === 0 && bytes[at + 2] === 1) {
			found.push(at > 0 && bytes[at - 1] === 0 && (found.length === 0 || found[found.length - 1]! < at - 1) ? at - 1 : at);
			at += 2;
		}
	}
	return found;
}

/** The NAL unit types that matter here (H.264 table 7-1). */
const NAL_SLICE = 1;
const NAL_IDR = 5;
const NAL_SEI = 6;
const NAL_SPS = 7;
const NAL_PPS = 8;
const NAL_AUD = 9;

export type AccessUnit = { data: Uint8Array; keyframe: boolean };

/**
 * Cuts an Annex B stream into access units, one picture each. A NAL unit is whole once the next start code is seen, and a picture's end is
 * known by the start of the next one (an access unit delimiter, a parameter set or a first slice after slices), so the last of what has been read
 * waits for what follows; `flushIdle` gives it when nothing does, which is how a picture is shown at once rather than a frame late.
 * A keyframe always carries its parameter sets, which a decoder needs to start: any the encoder left out are put back from the last it saw.
 */
export class AnnexBSplitter {
	/** What has been read and isn't a whole NAL unit yet: it begins with a start code, or is the last bytes before the first one. */
	#pending = new Uint8Array(0);
	#current: Uint8Array[] = [];
	#hasSlice = false;
	#keyframe = false;
	#hasParameters = false;
	#sps: Uint8Array | null = null;
	#pps: Uint8Array | null = null;

	/** Reads more of the stream; the access units it completed. */
	push(chunk: Uint8Array): AccessUnit[] {
		const joined = new Uint8Array(this.#pending.length + chunk.length);
		joined.set(this.#pending);
		joined.set(chunk, this.#pending.length);
		const starts = startCodes(joined);
		const out: AccessUnit[] = [];
		if (starts.length === 0) {
			// Not a NAL unit yet; its start code may be cut in two.
			this.#pending = joined.slice(Math.max(0, joined.length - 3));
			return out;
		}
		for (let i = 0; i + 1 < starts.length; i++) this.#add(joined.subarray(starts[i]!, starts[i + 1]!), out);
		this.#pending = joined.slice(starts[starts.length - 1]!);
		return out;
	}

	/** Nothing more is coming for now: the NAL unit being read is taken as whole, and the picture it is in is done. */
	flushIdle(): AccessUnit[] {
		const out: AccessUnit[] = [];
		if (startCodes(this.#pending)[0] === 0) this.#add(this.#pending, out);
		this.#pending = new Uint8Array(0);
		this.#finish(out);
		return out;
	}

	#add(nal: Uint8Array, out: AccessUnit[]): void {
		const length = nal[0] === 0 && nal[1] === 0 && nal[2] === 1 ? 3 : 4;
		const header = nal[length];
		if (header === undefined) return;
		const type = header & 31;
		// A slice is the first of its picture when it starts at macroblock 0: ue(0) is the single bit 1.
		const firstSlice = (type === NAL_SLICE || type === NAL_IDR) && ((nal[length + 1] ?? 0) & 0x80) !== 0;
		const starts = type === NAL_AUD ? this.#current.length > 0 : type === NAL_SEI || type === NAL_SPS || type === NAL_PPS ? this.#hasSlice : firstSlice && this.#hasSlice;
		if (starts) this.#finish(out);
		if (type === NAL_SPS) this.#sps = nal;
		if (type === NAL_PPS) this.#pps = nal;
		if (type === NAL_SPS || type === NAL_PPS) this.#hasParameters = true;
		if (type === NAL_SLICE || type === NAL_IDR) this.#hasSlice = true;
		if (type === NAL_IDR) this.#keyframe = true;
		this.#current.push(nal);
	}

	#finish(out: AccessUnit[]): void {
		if (this.#current.length > 0 && this.#hasSlice) {
			const nals = this.#keyframe && !this.#hasParameters && this.#sps && this.#pps ? [this.#sps, this.#pps, ...this.#current] : this.#current;
			const data = new Uint8Array(nals.reduce((sum, nal) => sum + nal.length, 0));
			let at = 0;
			for (const nal of nals) {
				data.set(nal, at);
				at += nal.length;
			}
			out.push({ data, keyframe: this.#keyframe });
		}
		this.#current = [];
		this.#hasSlice = false;
		this.#keyframe = false;
		this.#hasParameters = false;
	}
}

// ---- Keys ----

/** A modifier as wtype names it. */
export type Modifier = "shift" | "ctrl" | "alt" | "logo";

/** What a key press is to the desktop: the keysym (as `xkb_keysym_from_name` spells it) pressed with these modifiers held. */
export type Chord = { keysym: string; modifiers: Modifier[] };

const MODIFIERS: Record<string, Modifier> = { shift: "shift", control: "ctrl", ctrl: "ctrl", option: "alt", alt: "alt", command: "logo", meta: "logo", super: "logo", win: "logo" };
const MODIFIER_ORDER: Modifier[] = ["shift", "ctrl", "alt", "logo"];

/** Physical keys (`KeyboardEvent.code`), as keysyms, whatever layout the person's own keyboard has. */
const CODES: Record<string, string> = {
	Minus: "minus", Equal: "equal", BracketLeft: "bracketleft", BracketRight: "bracketright", Backslash: "backslash", Semicolon: "semicolon", Quote: "apostrophe",
	Backquote: "grave", Comma: "comma", Period: "period", Slash: "slash", IntlBackslash: "less", Space: "space",
	Enter: "Return", NumpadEnter: "KP_Enter", Escape: "Escape", Tab: "Tab", Backspace: "BackSpace", Delete: "Delete", Insert: "Insert", Home: "Home", End: "End",
	PageUp: "Prior", PageDown: "Next", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", ContextMenu: "Menu", PrintScreen: "Print",
	Pause: "Pause", ScrollLock: "Scroll_Lock", NumLock: "Num_Lock", CapsLock: "Caps_Lock",
	NumpadAdd: "KP_Add", NumpadSubtract: "KP_Subtract", NumpadMultiply: "KP_Multiply", NumpadDivide: "KP_Divide", NumpadDecimal: "KP_Decimal",
};

/** Keys the app names by `KeyboardEvent.key`, lowercased, where it has no `code` to go by. */
const NAMES: Record<string, string> = {
	enter: "Return", escape: "Escape", esc: "Escape", tab: "Tab", space: "space", backspace: "BackSpace", delete: "Delete", insert: "Insert", home: "Home", end: "End",
	pageup: "Prior", pagedown: "Next", arrowup: "Up", arrowdown: "Down", arrowleft: "Left", arrowright: "Right", contextmenu: "Menu", printscreen: "Print",
};

/** The keysym names of ASCII punctuation. */
const PUNCTUATION: Record<string, string> = {
	" ": "space", "!": "exclam", '"': "quotedbl", "#": "numbersign", $: "dollar", "%": "percent", "&": "ampersand", "'": "apostrophe", "(": "parenleft", ")": "parenright",
	"*": "asterisk", "+": "plus", ",": "comma", "-": "minus", ".": "period", "/": "slash", ":": "colon", ";": "semicolon", "<": "less", "=": "equal", ">": "greater",
	"?": "question", "@": "at", "[": "bracketleft", "\\": "backslash", "]": "bracketright", "^": "asciicircum", _: "underscore", "`": "grave", "{": "braceleft",
	"|": "bar", "}": "braceright", "~": "asciitilde",
};

/** Keys that are only a modifier going down, which the desktop gets as the modifier of the key that follows. */
const MODIFIER_KEYS = /^(Shift|Control|Alt|Meta|OS|AltGraph|Super)(Left|Right)?$/;

function keysymOf(code: string | undefined, key: string): string | null {
	if (code) {
		const letter = /^Key([A-Z])$/.exec(code);
		if (letter) return letter[1]!.toLowerCase();
		const digit = /^(?:Digit|Numpad)(\d)$/.exec(code);
		if (digit) return code.startsWith("Numpad") ? `KP_${digit[1]}` : digit[1]!;
		if (/^F\d{1,2}$/.test(code)) return code;
		const named = CODES[code];
		if (named) return named;
	}
	const lower = key.toLowerCase();
	if (NAMES[lower]) return NAMES[lower]!;
	if (/^f\d{1,2}$/.test(lower)) return lower.toUpperCase();
	const [character, ...rest] = [...key];
	if (character === undefined || rest.length > 0) return null;
	if (/^[a-z0-9]$/i.test(character)) return character.toLowerCase();
	return PUNCTUATION[character] ?? `U${character.codePointAt(0)!.toString(16).padStart(4, "0")}`;
}

/**
 * The key the app pressed, as a chord. Only a key going down is one: what the desktop does with it is press it and let go in one go
 * (a virtual keyboard that held a key until a later message would lose it if this program restarted), and the app repeats a held key itself.
 * The physical `code` decides the key where there is one, so a shortcut is the same key on any layout; the `key` and its modifiers otherwise.
 * Null for a key going up, and for a modifier alone.
 */
export function chordOf(event: { key: string; code?: string | undefined; state: "down" | "up"; modifiers: readonly string[] }): Chord | null {
	if (event.state !== "down") return null;
	if (MODIFIER_KEYS.test(event.code ?? "") || MODIFIER_KEYS.test(event.key)) return null;
	const modifiers = new Set<Modifier>();
	for (const name of event.modifiers) {
		const modifier = MODIFIERS[name.toLowerCase()];
		if (modifier) modifiers.add(modifier);
	}
	let keysym = keysymOf(event.code, event.key);
	if (!keysym) return null;
	// Shift+Tab is a key of its own to toolkits.
	if (keysym === "Tab" && modifiers.has("shift")) keysym = "ISO_Left_Tab";
	return { keysym, modifiers: MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier)) };
}

// ---- The host: what this program runs, and starts ----

export type Child = {
	onData(listener: (chunk: Uint8Array) => void): void;
	onExit(listener: (code: number | null) => void): void;
	write(chunk: Uint8Array | string): void;
	end(): void;
	/** Asks it to stop, and ends it if it doesn't. */
	kill(): void;
};

/** How the bridge reaches the display: programs it runs, and processes it keeps. Tests give their own. */
export type WaylandHost = {
	has(command: string): Promise<boolean>;
	run(command: string, args: string[], input?: string): Promise<{ code: number; output: string }>;
	/** Asks the display's input helper for keys, text, the pointer or the wheel; false where it can't (there is none, or it has no such key). */
	input?(request: InputRequest): Promise<boolean>;
	spawn(command: string, args: string[]): Child;
	/**
	 * Starts a program that writes its video to the place `VIDEO_URL` stands for in its arguments, and gives what it writes as the child's data.
	 * That place is a socket this program listens on: a program that writes to its standard output (wf-recorder through ffmpeg's I/O) keeps what it writes
	 * in a buffer until it is full, which holds a quiet desktop's frames back for as long as it stays quiet; a socket gets each frame as it is encoded.
	 */
	spawnStreaming(command: string, args: string[]): Child;
	warn(message: string): void;
};

/** Where `spawnStreaming`'s argument for the video's destination goes. */
export const VIDEO_URL = "{video}";

/**
 * What the input helper is asked: a key pressed with modifiers held, text typed, the pointer moved to a pixel of the output (and a button pressed or let go there)
 * or by pixels, the wheel turned, and the windows listed, focused, maximized or closed.
 */
export type InputRequest =
	| { op: "key"; keysym: string; modifiers: Modifier[] }
	| { op: "text"; text: string }
	| { op: "pointer"; x: number; y: number; button?: Button; state?: "down" | "up" }
	| { op: "move"; dx: number; dy: number }
	| { op: "wheel"; dx: number; dy: number; x?: number; y?: number }
	| { op: "windows" }
	| { op: "activate" | "maximize" | "close"; id: number };

/** A window as the input helper lists it (the toplevels of zwlr_foreign_toplevel_management_v1): `states` are `maximized`, `minimized`, `activated` and `fullscreen`. */
export type ToplevelWindow = { id: number; title: string; app_id: string; states: string[] };

/** What the input helper answers: `ok`, or an `error` that says why not, and for `windows` the list and the output's size and scale. */
export type InputAnswer = { ok?: boolean; error?: string; output?: (Geometry & { scale?: number }) | null; windows?: ToplevelWindow[] };

/** Asks the input helper of the display whose socket is `socketPath` (its `PIM_INPUT_SOCKET`): one request on a line, one answer; undefined where there is none. */
export function askInputHelper(socketPath: string | undefined, request: InputRequest): Promise<InputAnswer | undefined> {
	return new Promise((resolve) => {
		if (!socketPath) return resolve(undefined);
		const socket = net.connect(socketPath);
		let answer = "";
		socket.setTimeout(10_000, () => socket.destroy());
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("data", (chunk) => (answer += chunk.toString("utf8")));
		socket.on("error", () => resolve(undefined));
		socket.on("close", () => {
			try {
				resolve(JSON.parse(answer) as InputAnswer);
			} catch {
				resolve(undefined);
			}
		});
	});
}

/** The way to the input helper as the host's `input`: whether it did what it was asked. */
export function inputHelper(socketPath: string | undefined): (request: InputRequest) => Promise<boolean> {
	return async (request) => (await askInputHelper(socketPath, request))?.ok === true;
}

/** What every child has: how it exits, and how it is stopped (asked to end, and ended if it doesn't: wf-recorder, waiting for the screen to change, only notices at the next frame). */
function wrap(child: ReturnType<typeof spawn>): Pick<Child, "onExit" | "kill"> {
	let exited = false;
	const exit = new Promise<number | null>((resolve) => {
		child.on("error", () => resolve(null));
		child.on("close", (code) => {
			exited = true;
			resolve(code);
		});
	});
	return {
		onExit: (listener) => void exit.then(listener),
		kill: () => {
			child.kill("SIGTERM");
			setTimeout(() => !exited && child.kill("SIGKILL"), 300).unref();
		},
	};
}

/** The host for the display whose environment is `env` (its `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR` and `PIM_INPUT_SOCKET`). */
export function realHost(env: Record<string, string | undefined>): WaylandHost {
	const childEnv = { ...process.env, ...env } as NodeJS.ProcessEnv;
	const warned = new Set<string>();
	return {
		input: inputHelper(childEnv.PIM_INPUT_SOCKET),
		async has(command) {
			for (const dir of (childEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(":")) {
				if (dir && (await fs.access(path.join(dir, command), fs.constants.X_OK).then(() => true, () => false))) return true;
			}
			return false;
		},
		run: (command, args, input) =>
			new Promise((resolve) => {
				const child = spawn(command, args, { env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
				let output = "";
				child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
				child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
				child.on("error", (error) => resolve({ code: -1, output: error.message }));
				child.on("close", (code) => resolve({ code: code ?? -1, output }));
				child.stdin.on("error", () => {});
				child.stdin.end(input ?? "");
			}),
		spawn(command, args) {
			const child = spawn(command, args, { env: childEnv, stdio: ["pipe", "pipe", "ignore"] });
			child.stdin.on("error", () => {});
			return { ...wrap(child), onData: (listener) => child.stdout.on("data", (chunk: Buffer) => listener(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))), write: (chunk) => void child.stdin.write(chunk), end: () => void child.stdin.end() };
		},
		spawnStreaming(command, args) {
			// A socket in the display's own runtime directory, which only the display's user can open; a path too long for a socket goes in the temporary directory.
			const home = childEnv.XDG_RUNTIME_DIR ?? os.tmpdir();
			const socket = path.join(home.length > 60 ? os.tmpdir() : home, `media-${randomUUID().slice(0, 8)}.sock`);
			const listeners: ((chunk: Uint8Array) => void)[] = [];
			const server = net.createServer((connection) => {
				// Only the program started below is let in.
				server.close();
				connection.on("data", (chunk) => {
					for (const listener of listeners) listener(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
				});
				connection.on("error", () => {});
			});
			server.on("error", () => {});
			server.listen(socket);
			const child = spawn(command, args.map((arg) => (arg === VIDEO_URL ? `unix://${socket}` : arg)), { env: childEnv, stdio: ["ignore", "ignore", "ignore"] });
			const wrapped = wrap(child);
			const cleanup = () => {
				server.close();
				void fs.rm(socket, { force: true });
			};
			child.on("close", () => setTimeout(cleanup, 100).unref());
			return {
				...wrapped,
				// What the program wrote last is still on its way when it exits.
				onExit: (listener) => wrapped.onExit((code) => setTimeout(() => listener(code), 100).unref()),
				onData: (listener) => void listeners.push(listener),
				write: () => {},
				end: () => {},
			};
		},
		warn(message) {
			if (warned.has(message)) return;
			warned.add(message);
			console.warn(`wayland-media: ${message}`);
		},
	};
}

// ---- Input ----

export type Button = "left" | "middle" | "right";

/** What the desktop is done to: keys, text and a pointer. Each call returns when it has been done. */
export type Injector = {
	key(chord: Chord): Promise<void>;
	text(text: string): Promise<void>;
	/** Moves the pointer to a pixel of the output, and presses or lets go of a button there. */
	pointer(x: number, y: number, button?: { button: Button; state: "down" | "up" }): Promise<void>;
	/** Scrolls by wheel notches, at a pixel of the output or, with none, where the pointer is: down and right are positive. */
	wheel(at: { x: number; y: number } | null, notches: { x: number; y: number }): Promise<void>;
};

const MAX_TEXT = 1_000;
/**
 * wtype makes a keyboard of its own for each run and sends the compositor its keymap, which the app in focus reads: a key pressed in the same
 * instant is lost from time to time (3 in 20, with a GTK app), and never from 1 ms on.
 */
const KEYMAP_SETTLE_MS = 30;

/**
 * The injector for a display: the display's input helper for the keyboard (`wtype` where it has none), the pointer and the wheel. What a program says when
 * it fails is thrown, for whoever asked (the desktop driver's tools tell the agent; the stream's input is only logged).
 */
export function inputInjector(host: Pick<WaylandHost, "run" | "input">): Injector {
	const wtype = async (args: string[]) => {
		const done = await host.run("wtype", ["-s", String(KEYMAP_SETTLE_MS), ...args]);
		if (done.code !== 0) throw new Error(`wtype failed: ${done.output.trim().split("\n").slice(-1)[0] || `exit ${done.code}`}`);
	};
	const helped = async (request: InputRequest) => {
		if (!(await host.input?.(request))) throw new Error("the display's input helper did not do it: the pointer needs it to be running");
	};
	return {
		async key(chord) {
			if (await host.input?.({ op: "key", keysym: chord.keysym, modifiers: chord.modifiers })) return;
			await wtype([...chord.modifiers.flatMap((m) => ["-M", m]), "-k", chord.keysym, ...[...chord.modifiers].reverse().flatMap((m) => ["-m", m])]);
		},
		async text(text) {
			for (let from = 0; from < text.length; from += MAX_TEXT) {
				const piece = text.slice(from, from + MAX_TEXT);
				if (!(await host.input?.({ op: "text", text: piece }))) await wtype(["--", piece]);
			}
		},
		pointer: (x, y, button) => helped({ op: "pointer", x: Math.round(x), y: Math.round(y), ...(button ? { button: button.button, state: button.state } : {}) }),
		wheel: (position, notches) => helped({ op: "wheel", dx: notches.x, dy: notches.y, ...(position ? { x: Math.round(position.x), y: Math.round(position.y) } : {}) }),
	};
}

/** One notch of a wheel, in the pixels the app scrolls by: a mouse wheel's is about 100, a trackpad's events are a few. */
const NOTCH_PX = 40;
const MAX_NOTCHES = 20;

/** The input events the app sends. */
export type InputEvent =
	| { kind: "text_commit"; text: string }
	| { kind: "key"; key: string; code?: string; state: "down" | "up"; modifiers: string[]; repeat?: boolean }
	| { kind: "pointer"; phase: "move" | "down" | "up"; button: Button | null; x_normalized: number; y_normalized: number }
	| { kind: "scroll"; x_normalized: number; y_normalized: number; delta_x: number; delta_y: number };

// ---- The bridge ----

/** Frames sent and not yet acknowledged, past which a viewer is left out of the stream until its next keyframe (as cua-spacesd lets about two seconds go). */
export const MAX_INFLIGHT = 30;
/** The frames after a keyframe that are sent again to a viewer that asks for one: more than the app's decoder keeps up with starts the encoder again. */
export const MAX_REPLAY_DELTAS = 4;
const MAX_GOP_BYTES = 8 * 1024 * 1024;
/**
 * How soon after the last bytes of an encoder's output the picture they end is taken as whole. The pieces of one picture arrive within a tenth of a
 * millisecond of each other (measured with 500 KB keyframes under full CPU load), so this is only the wait for a picture's end that nothing follows.
 */
const IDLE_FLUSH_MS = 5;
/** The least time between two starts of the encoder for a keyframe, which the app asks for at most once a second. */
const RESTART_MS = 1_000;
/** How long a new encoder may take to write its first frame, which is a whole picture. */
const FIRST_FRAME_MS = 3_000;
/** How long wf-recorder is given to write its first frame before the pointer is nudged: 0.3 waits for the output to change, which a quiet desktop doesn't do. */
const NUDGE_AFTER_MS = 150;
const FRAMES_PER_SECOND = 30;
/** Frames between keyframes. Frames come as the screen changes, so a still desktop sends few, and a moving one at most `FRAMES_PER_SECOND` a second: this is 10 seconds of motion. */
const KEYFRAME_EVERY = 300;
const MIN_SIDE = 320;
const MAX_SIDE = 3_840;
const DEFAULT_OUTPUT = "HEADLESS-1";

export type Geometry = { width: number; height: number };

/** An output's integer scale: 2 on a HiDPI screen, where the app sends it, and otherwise 1 (a fraction blurs GTK 3, which scales by whole numbers). */
export function outputScale(scale: unknown): 1 | 2 {
	return typeof scale === "number" && scale >= 1.5 ? 2 : 1;
}

/** An output's size: even, as 4:2:0 video is, and within what an encoder and a browser take. */
export function outputSize(width: number, height: number): Geometry | null {
	if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
	const side = (value: number) => Math.min(MAX_SIDE, Math.max(MIN_SIDE, Math.round(value))) & ~1;
	return { width: side(width), height: side(height) };
}

/** The command of the encoder that writes Annex B H.264 of the output to `VIDEO_URL`, a frame at a time as the screen changes (it writes none while it doesn't). */
export function wfRecorderArgs(output: string): string[] {
	return [
		// One filter string sets the pixel format: wf-recorder 0.3 (Debian bookworm) lets `-F` override `-x`, and then gives libx264's baseline profile 4:4:4, which it refuses.
		// It has no `fps` filter, which holds each frame until the next one arrives to know how long it lasts, and a damage-driven recorder sends the next one only when the screen changes again.
		// The output's own refresh rate (30 Hz, set with `wlr-randr`) is the cap on the rate.
		"-o", output, "-c", "libx264", "-m", "h264", "-F", "format=yuv420p",
		"-p", "preset=ultrafast", "-p", "tune=zerolatency", "-p", "profile=baseline", "-p", `g=${KEYFRAME_EVERY}`, "-p", "crf=18",
		// A cap on the bursts of a moving screen, which constant quality alone lets a keyframe or a scroll spend at will. wf-recorder timestamps frames in microseconds and tells libx264 no
		// frame rate, so the buffer would drain by a frame's duration of a millionth of a second and starve every frame: the rate is set here, as libx264's own parameter.
		"-p", "maxrate=10M", "-p", "bufsize=2M", "-p", `x264-params=fps=${FRAMES_PER_SECOND}/1`,
		"-f", VIDEO_URL,
	];
}

/** Where `grim`'s frames, as PPM on its standard input, become Annex B H.264 on its standard output. */
export function ffmpegArgs(): string[] {
	return [
		"-hide_banner", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(FRAMES_PER_SECOND), "-c:v", "ppm", "-i", "-",
		"-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-g", String(KEYFRAME_EVERY), "-crf", "18",
		"-flush_packets", "1", "-f", "h264", "-",
	];
}

type Viewer = {
	readonly id: string;
	readonly send: (data: string | Uint8Array) => void;
	readonly close: () => void;
	/** The next video frame's sequence number, and the last acknowledged. */
	sequence: number;
	acked: number;
	/** Whether it waits for a keyframe, as before its first, or after frames were left out. */
	needKey: boolean;
};

class MediaError extends Error {
	readonly code = "ENOSYS";
}

/** One display's stream, shared by everyone watching it: they get the same encoder. */
export class WaylandBridge {
	readonly #host: WaylandHost;
	readonly #injector: Injector;
	readonly #now: () => number;
	readonly #viewers = new Set<Viewer>();
	#output = DEFAULT_OUTPUT;
	#geometry: Geometry = { width: 1280, height: 800 };
	#scale: 1 | 2 = 1;
	#encoder: "wf-recorder" | "grim" | null | undefined;
	#capture: { child: Child; stop(): void } | null = null;
	#generation = 0;
	/** Whether the encoder of this generation has written anything. */
	#hasFrames = false;
	#epoch = 0;
	#splitter = new AnnexBSplitter();
	#idle: ReturnType<typeof setTimeout> | undefined;
	/** The frames since the last keyframe, and their size. */
	#group: AccessUnit[] = [];
	#groupBytes = 0;
	#restartedAt = Number.NEGATIVE_INFINITY;
	#crashes: number[] = [];
	#lastTimestamp = 0;
	#clipboardWatch: Child | null = null;
	#clipboardLines = "";
	/** The text last put on the desktop's clipboard by a viewer, and the last pushed to them: neither is told back. */
	#clipboardSet: string | null = null;
	#clipboardPushed: string | null = null;
	#input: InputEvent[] = [];
	#injecting = false;
	readonly #wheel = { x: 0, y: 0 };

	constructor(host: WaylandHost, options: { injector?: Injector; now?: () => number } = {}) {
		this.#host = host;
		this.#injector = options.injector ?? inputInjector(host);
		this.#now = options.now ?? (() => Math.round(performance.now() * 1000));
	}

	/** How many streams are open; the encoder runs while it isn't zero. */
	get viewers(): number {
		return this.#viewers.size;
	}

	get encoding(): boolean {
		return this.#capture !== null;
	}

	get geometry(): Geometry {
		return this.#geometry;
	}

	/** The text on the desktop's clipboard, empty where there is none. */
	async clipboard(): Promise<string> {
		const read = await this.#host.run("wl-paste", ["--no-newline", "--type", "text"]);
		return read.code === 0 ? read.output : "";
	}

	/** Opens a stream: it says hello, and the picture follows. */
	async open(onMessage: (data: string | Uint8Array) => void, onClose: () => void): Promise<ScreenChannel> {
		if (this.#encoder === undefined) await this.#prepare();
		if (this.#encoder === null) throw new MediaError("This computer can't stream a Wayland desktop: it needs wf-recorder, or grim and ffmpeg.");
		const viewer: Viewer = { id: randomUUID(), send: onMessage, close: onClose, sequence: 1, acked: 0, needKey: true };
		this.#viewers.add(viewer);
		// Deferred past this call's return, so the app has the answer to screen_open (and its handler) before the first message, even from a relay that registers the stream late.
		setImmediate(() => {
			if (!this.#viewers.has(viewer)) return;
			this.#say(viewer, "hello", { capabilities: ["frame_ack.v1", "resize.v1", "resize_scale.v1"] });
			this.#say(viewer, "session_opened", { session_id: viewer.id, geometry: { width_px: this.#geometry.width, height_px: this.#geometry.height } });
			if (!this.#capture) {
				this.#startCapture();
				void this.#startClipboard();
			} else this.#catchUp(viewer);
		});
		return {
			send: (data) => this.#heard(viewer, data),
			close: () => this.#detach(viewer),
		};
	}

	/** What there is to stream with, and the output's size. */
	async #prepare(): Promise<void> {
		this.#encoder = (await this.#host.has("wf-recorder")) ? "wf-recorder" : (await this.#host.has("grim")) && (await this.#host.has("ffmpeg")) ? "grim" : null;
		const outputs = await this.#host.run("wlr-randr", ["--json"]);
		try {
			const first = (JSON.parse(outputs.output) as { name?: string; scale?: number; modes?: { width: number; height: number; current?: boolean }[] }[])[0];
			if (first?.name) this.#output = first.name;
			this.#scale = outputScale(first?.scale);
			const mode = first?.modes?.find((m) => m.current);
			const size = mode ? outputSize(mode.width, mode.height) : null;
			if (size) this.#geometry = size;
		} catch {
			// The defaults are those of a headless output.
		}
	}

	#say(viewer: Viewer, type: string, payload: unknown): void {
		viewer.send(JSON.stringify({ type, payload }));
	}

	/** A timestamp for a frame: later than the last, so the app can tell its frames apart by it. */
	#timestamp(): number {
		this.#lastTimestamp = Math.max(this.#lastTimestamp + 1, this.#now());
		return this.#lastTimestamp;
	}

	#startCapture(): void {
		const generation = ++this.#generation;
		this.#hasFrames = false;
		this.#epoch++;
		this.#group = [];
		this.#groupBytes = 0;
		this.#splitter = new AnnexBSplitter();
		const { width, height } = this.#geometry;
		let child: Child;
		let stop: () => void;
		if (this.#encoder === "wf-recorder") {
			child = this.#host.spawnStreaming("wf-recorder", wfRecorderArgs(this.#output));
			stop = () => child.kill();
			// A change of the screen makes wf-recorder write its first frame; moving the pointer one pixel and back is one that nobody sees.
			setTimeout(() => {
				if (generation !== this.#generation || this.#hasFrames) return;
				void (async () => {
					await this.#host.input?.({ op: "move", dx: 1, dy: 0 });
					await this.#host.input?.({ op: "move", dx: -1, dy: 0 });
				})();
			}, NUDGE_AFTER_MS).unref?.();
		} else {
			const encoder = this.#host.spawn("ffmpeg", ffmpegArgs());
			child = encoder;
			let running = true;
			// Frames are grabbed one after the other, as fast as the encoder's rate lets them.
			const grab = () => {
				if (!running) return;
				const started = Date.now();
				const grim = this.#host.spawn("grim", ["-t", "ppm", "-o", this.#output, "-"]);
				grim.onData((chunk) => running && encoder.write(chunk));
				grim.onExit(() => running && setTimeout(grab, Math.max(0, 1_000 / FRAMES_PER_SECOND - (Date.now() - started))));
			};
			grab();
			stop = () => {
				running = false;
				encoder.end();
				encoder.kill();
			};
		}
		this.#capture = { child, stop };
		// An encoder that has shown nothing after a while is not working (the output may not have been ready for it): it starts again.
		const watchdog = setTimeout(() => {
			if (generation !== this.#generation || this.#hasFrames) return;
			this.#host.warn(`the encoder sent nothing in ${FIRST_FRAME_MS} ms`);
			this.#ended(null, width, height);
		}, FIRST_FRAME_MS);
		watchdog.unref?.();
		child.onData((chunk) => {
			if (generation !== this.#generation) return;
			this.#hasFrames = true;
			for (const unit of this.#splitter.push(chunk)) this.#unit(unit);
			clearTimeout(this.#idle);
			this.#idle = setTimeout(() => {
				if (generation === this.#generation) for (const unit of this.#splitter.flushIdle()) this.#unit(unit);
			}, IDLE_FLUSH_MS);
		});
		child.onExit((code) => {
			if (generation === this.#generation) this.#ended(code, width, height);
		});
	}

	#stopCapture(): void {
		this.#generation++;
		clearTimeout(this.#idle);
		this.#capture?.stop();
		this.#capture = null;
		this.#group = [];
		this.#groupBytes = 0;
	}

	/** The encoder ended on its own (the compositor went away, or the output changed under it): it starts again, unless it keeps doing so. */
	#ended(code: number | null, width: number, height: number): void {
		// Whatever this encoder says from now on is nobody's.
		this.#generation++;
		clearTimeout(this.#idle);
		this.#capture?.stop();
		this.#capture = null;
		this.#group = [];
		this.#groupBytes = 0;
		const now = Date.now();
		this.#crashes = [...this.#crashes.filter((at) => now - at < 30_000), now];
		if (this.#viewers.size === 0) return;
		if (this.#crashes.length > 3) {
			this.#host.warn(`the encoder keeps ending (last exit ${code}, ${width}×${height})`);
			for (const viewer of [...this.#viewers]) {
				this.#viewers.delete(viewer);
				viewer.close();
			}
			this.#stopClipboard();
			return;
		}
		const generation = this.#generation;
		setTimeout(() => {
			if (generation === this.#generation && this.#viewers.size > 0 && !this.#capture) this.#startCapture();
		}, 500).unref?.();
	}

	/** A frame came from the encoder: it is kept if the next viewer needs it, and goes to those who are up to date. */
	#unit(unit: AccessUnit): void {
		if (unit.keyframe) {
			this.#group = [unit];
			this.#groupBytes = unit.data.length;
		} else if (this.#group.length > 0) {
			this.#group.push(unit);
			this.#groupBytes += unit.data.length;
			if (this.#groupBytes > MAX_GOP_BYTES) this.#group = [];
		}
		const timestamp = this.#timestamp();
		for (const viewer of this.#viewers) this.#sendFrame(viewer, unit, timestamp);
	}

	#sendFrame(viewer: Viewer, unit: AccessUnit, timestamp: number): void {
		if (viewer.needKey && !unit.keyframe) return;
		if (!unit.keyframe && viewer.sequence - 1 - viewer.acked > MAX_INFLIGHT) {
			viewer.needKey = true;
			return;
		}
		if (unit.keyframe) viewer.needKey = false;
		const frame: VideoFrame = {
			session_id: viewer.id,
			sequence: viewer.sequence++,
			codec_epoch: this.#epoch,
			width_px: this.#geometry.width,
			height_px: this.#geometry.height,
			capture_timestamp_us: timestamp,
			codec: "h264",
			keyframe: unit.keyframe,
		};
		viewer.send(encodePacket(frame, unit.data));
	}

	/**
	 * Gets a viewer to a keyframe: the frames since the last one are sent again where there are few, which is also all of a desktop that hasn't changed
	 * (the encoder sends none then); where there are many it would be sent more than its decoder keeps up with, so the encoder starts again, which is a keyframe for all.
	 */
	#catchUp(viewer: Viewer): void {
		if (!this.#capture) return;
		if (this.#group.length === 0) return; // The first keyframe is still to come, and goes to it.
		if (this.#group.length - 1 <= MAX_REPLAY_DELTAS) {
			viewer.needKey = true;
			for (const unit of this.#group) this.#sendFrame(viewer, unit, this.#timestamp());
			return;
		}
		viewer.needKey = true;
		const now = Date.now();
		if (now - this.#restartedAt < RESTART_MS) return;
		this.#restartedAt = now;
		this.#stopCapture();
		this.#startCapture();
	}

	#detach(viewer: Viewer): void {
		if (!this.#viewers.delete(viewer)) return;
		if (this.#viewers.size > 0) return;
		this.#stopCapture();
		this.#stopClipboard();
		this.#input = [];
	}

	#heard(viewer: Viewer, data: string): void {
		let message: { type?: unknown; payload?: Record<string, unknown> };
		try {
			message = JSON.parse(data);
		} catch {
			return;
		}
		const payload = message.payload ?? {};
		switch (message.type) {
			case "frame_ack":
				if (payload.session_id === viewer.id && typeof payload.sequence === "number") viewer.acked = Math.max(viewer.acked, payload.sequence);
				break;
			case "request_keyframe":
				if (payload.session_id === viewer.id) this.#catchUp(viewer);
				break;
			case "interactive_input":
				if (payload.session_id === viewer.id && Array.isArray(payload.events)) this.#enqueue(payload.events as InputEvent[]);
				break;
			case "resize":
				if (typeof payload.width_px === "number" && typeof payload.height_px === "number") void this.#resize(payload.width_px, payload.height_px, outputScale(payload.scale));
				break;
			case "clipboard_set":
				if (typeof payload.text === "string") void this.#setClipboard(payload.text);
				break;
		}
	}

	// ---- Resizing ----

	/** Makes the output `width`×`height` pixels at `scale`: the pixels are the picture's, and apps lay themselves out in `scale` times fewer. */
	async #resize(width: number, height: number, scale: 1 | 2): Promise<void> {
		const size = outputSize(width, height);
		if (!size || (size.width === this.#geometry.width && size.height === this.#geometry.height && scale === this.#scale)) return;
		const done = await this.#host.run("wlr-randr", ["--output", this.#output, "--on", "--custom-mode", `${size.width}x${size.height}@${FRAMES_PER_SECOND}Hz`, "--scale", String(scale)]);
		if (done.code !== 0) return this.#host.warn(`couldn't resize the output: ${done.output.trim()}`);
		this.#geometry = size;
		this.#scale = scale;
		// The encoder was told the old size: a new one starts, and its first keyframe has the new size.
		if (this.#capture) {
			this.#stopCapture();
			this.#restartedAt = Date.now();
			for (const viewer of this.#viewers) viewer.needKey = true;
			this.#startCapture();
		}
	}

	// ---- Input ----

	/** Input waits its turn, since the desktop has one pointer and one keyboard; a pointer move that is overtaken by the next one is left out. */
	#enqueue(events: InputEvent[]): void {
		for (const event of events) {
			const last = this.#input[this.#input.length - 1];
			if (event.kind === "pointer" && event.phase === "move" && last?.kind === "pointer" && last.phase === "move") this.#input[this.#input.length - 1] = event;
			else this.#input.push(event);
		}
		if (!this.#injecting) void this.#drain();
	}

	async #drain(): Promise<void> {
		this.#injecting = true;
		try {
			for (let event = this.#input.shift(); event; event = this.#input.shift()) {
				try {
					await this.#inject(event);
				} catch (error) {
					this.#host.warn(`input failed: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		} finally {
			this.#injecting = false;
		}
	}

	#pixel(event: { x_normalized: number; y_normalized: number }): { x: number; y: number } {
		const clamp = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);
		return { x: Math.round(clamp(event.x_normalized) * (this.#geometry.width - 1)), y: Math.round(clamp(event.y_normalized) * (this.#geometry.height - 1)) };
	}

	async #inject(event: InputEvent): Promise<void> {
		switch (event.kind) {
			case "text_commit":
				if (typeof event.text === "string" && event.text) await this.#injector.text(event.text);
				return;
			case "key": {
				const chord = chordOf({ key: String(event.key ?? ""), code: typeof event.code === "string" ? event.code : undefined, state: event.state, modifiers: Array.isArray(event.modifiers) ? event.modifiers : [] });
				if (chord) await this.#injector.key(chord);
				return;
			}
			case "pointer": {
				const { x, y } = this.#pixel(event);
				const button = event.button ?? "left";
				await this.#injector.pointer(x, y, event.phase === "move" ? undefined : { button, state: event.phase });
				return;
			}
			case "scroll": {
				const { x, y } = this.#pixel(event);
				// Pixels add up to notches, and what is less than one waits for the next event, as a trackpad's small ones do.
				this.#wheel.x += Number(event.delta_x) || 0;
				this.#wheel.y += Number(event.delta_y) || 0;
				const take = (axis: "x" | "y") => {
					const notches = Math.max(-MAX_NOTCHES, Math.min(MAX_NOTCHES, Math.trunc(this.#wheel[axis] / NOTCH_PX)));
					this.#wheel[axis] -= notches * NOTCH_PX;
					return notches;
				};
				const notches = { x: take("x"), y: take("y") };
				if (notches.x !== 0 || notches.y !== 0) await this.#injector.wheel({ x, y }, notches);
				return;
			}
		}
	}

	// ---- Clipboard ----

	async #setClipboard(text: string): Promise<void> {
		this.#clipboardSet = text;
		const copy = this.#host.spawn("wl-copy", ["--type", "text/plain"]);
		copy.write(text);
		copy.end();
	}

	/** Tells the viewers of what is copied on the desktop, as it is copied. */
	async #startClipboard(): Promise<void> {
		this.#clipboardLines = "";
		// What is on the clipboard when the first viewer arrives is not news to it.
		this.#clipboardPushed = await this.clipboard();
		if (this.#viewers.size === 0 || this.#clipboardWatch) return;
		// Each change of the selection runs the shell once, which prints it in one line of base64.
		const watch = this.#host.spawn("wl-paste", ["--type", "text", "--watch", "sh", "-c", "base64 -w0; echo"]);
		this.#clipboardWatch = watch;
		const decoder = new TextDecoder();
		watch.onData((chunk) => {
			this.#clipboardLines += decoder.decode(chunk, { stream: true });
			const lines = this.#clipboardLines.split("\n");
			this.#clipboardLines = lines.pop() ?? "";
			for (const line of lines) this.#copied(line.trim());
		});
		watch.onExit(() => {
			if (this.#clipboardWatch === watch) this.#clipboardWatch = null;
		});
	}

	#copied(encoded: string): void {
		const text = Buffer.from(encoded, "base64").toString("utf8");
		if (!text || text === this.#clipboardSet || text === this.#clipboardPushed) return;
		this.#clipboardPushed = text;
		for (const viewer of this.#viewers) this.#say(viewer, "pim_clipboard_text", { text });
	}

	#stopClipboard(): void {
		this.#clipboardWatch?.kill();
		this.#clipboardWatch = null;
		this.#clipboardSet = null;
		this.#clipboardPushed = null;
	}
}

/** The stream of the Wayland display whose environment is `env`, as a `ScreenHost` pim-computer serves. */
export function waylandScreen(env: Record<string, string | undefined>, host: WaylandHost = realHost(env)): ScreenHost {
	const bridge = new WaylandBridge(host);
	return { open: (onMessage, onClose) => bridge.open(onMessage, onClose), clipboard: () => bridge.clipboard() };
}
