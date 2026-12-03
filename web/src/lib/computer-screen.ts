/**
 * Your computer's desktop, live: a client of Cua's media plane (rcdp wire
 * v2, `libs/cua/proto/MEDIA.md` in github.com/trycua/cua), which the space
 * passes through from cua-spacesd on the computer unread, or from a Wayland
 * display's own stream (`services/computer/wayland-media.ts`), which speaks
 * it too and also takes `resize` (its `hello` says `resize.v1`). The server
 * speaks first: `hello`, then `session_opened`. Then H.264 of the whole display
 * comes as binary packets, which WebCodecs decodes onto a canvas, and what
 * the person does on the canvas goes back as `interactive_input` batches.
 * Each frame decoded is acknowledged (`frame_ack`), which paces the stream to
 * what this browser and its connection keep up with.
 */

/** Where the app shows the desktop: a socket of the stream (`src/computer.ts`'s `COMPUTER_SCREEN_PATH`). */
export const COMPUTER_SCREEN_PATH = "/api/computer/screen";

/** The address of a stream: the primary desktop, or the display a chat holds (`display`, the chat's id). */
export function screenPath(display?: string | null): string {
  return display
    ? `${COMPUTER_SCREEN_PATH}?display=${encodeURIComponent(display)}`
    : COMPUTER_SCREEN_PATH;
}

/** A video packet's header, as the media plane describes each frame. */
export type VideoFrame = {
  session_id: string;
  sequence: number;
  codec_epoch: number;
  width_px: number;
  height_px: number;
  capture_timestamp_us: number;
  codec: string;
  keyframe: boolean;
};

/**
 * A binary packet: two big-endian lengths, a JSON header that long, and
 * the payload. Only video is read; anything else (audio, which isn't asked
 * for) is null.
 */
export function readPacket(
  packet: ArrayBuffer,
): { frame: VideoFrame; payload: Uint8Array } | null {
  if (packet.byteLength < 8) return null;
  const view = new DataView(packet);
  const headerLength = view.getUint32(0);
  const payloadLength = view.getUint32(4);
  if (8 + headerLength + payloadLength > packet.byteLength) return null;
  let header: { direction?: unknown; message?: unknown };
  try {
    header = JSON.parse(
      new TextDecoder().decode(new Uint8Array(packet, 8, headerLength)),
    );
  } catch {
    return null;
  }
  if (header.direction !== "video") return null;
  return {
    frame: header.message as VideoFrame,
    payload: new Uint8Array(packet, 8 + headerLength, payloadLength),
  };
}

/** The WebCodecs codec of an H.264 keyframe, from its sequence parameter set: `avc1.` with its profile, constraints and level. */
export function h264Codec(annexB: Uint8Array): string | null {
  for (let at = 0; at + 4 < annexB.length; at++) {
    const start =
      annexB[at] === 0 &&
      annexB[at + 1] === 0 &&
      (annexB[at + 2] === 1 || (annexB[at + 2] === 0 && annexB[at + 3] === 1));
    if (!start) continue;
    const nal = at + (annexB[at + 2] === 1 ? 3 : 4);
    if (((annexB[nal] ?? 0) & 31) === 7 && nal + 3 < annexB.length) {
      return `avc1.${[...annexB.subarray(nal + 1, nal + 4)]
        .map((byte) => byte.toString(16).padStart(2, "0").toUpperCase())
        .join("")}`;
    }
    at = nal;
  }
  return null;
}

/** One input event, as the media plane takes it; coordinates are 0–1 across the desktop. */
export type InputEvent =
  | { kind: "text_commit"; text: string }
  | {
      kind: "key";
      key: string;
      /** The physical key (`KeyboardEvent.code`, such as `KeyC` or `Digit1`), so a shortcut is the same key whatever layout this keyboard has. */
      code?: string;
      state: "down" | "up";
      modifiers: Modifier[];
      repeat: boolean;
    }
  | {
      kind: "pointer";
      phase: "move" | "down" | "up";
      button: "left" | "middle" | "right" | null;
      x_normalized: number;
      y_normalized: number;
      modifiers: Modifier[];
    }
  | {
      kind: "scroll";
      x_normalized: number;
      y_normalized: number;
      delta_x: number;
      delta_y: number;
      phase: "none";
      momentum_phase: "none";
      precise: boolean;
    };

type Modifier = "shift" | "control" | "option" | "command";

type Keys = {
  key: string;
  code?: string;
  repeat?: boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
};

export function modifiers(event: Omit<Keys, "key">): Modifier[] {
  const held: Modifier[] = [];
  if (event.shiftKey) held.push("shift");
  if (event.ctrlKey) held.push("control");
  if (event.altKey) held.push("option");
  if (event.metaKey) held.push("command");
  return held;
}

/** The shortcuts a Mac's ⌘ makes that are Ctrl's on a Linux desktop: copy, paste, cut, undo, select all, find, location, new tab, close, reload, save, print, search. */
const CMD_SHORTCUTS = new Set([
  "c",
  "v",
  "x",
  "z",
  "a",
  "f",
  "l",
  "t",
  "w",
  "r",
  "s",
  "p",
  "k",
]);

/** Whether a key is one of `CMD_SHORTCUTS`: by its physical key where it is known (`KeyC`), so another layout's ⌘+C is still copy. */
function isCmdShortcut(event: Pick<Keys, "key" | "code">): boolean {
  const letter = /^Key([A-Z])$/.exec(event.code ?? "")?.[1] ?? event.key;
  return CMD_SHORTCUTS.has(letter.toLowerCase());
}

/**
 * A key, as the desktop takes it: a character typed without a shortcut
 * modifier is text, committed once as the key goes down; anything else,
 * such as Enter, an arrow or Ctrl+C, is the key itself going down and up,
 * by its name in lowercase and its physical `code`.
 *
 * `macCmdToCtrl` makes the shortcuts a Mac makes with ⌘ (`CMD_SHORTCUTS`)
 * Ctrl's, which are the ones a Linux desktop's apps know; a Ctrl pressed
 * on its own, such as Ctrl+C or Ctrl+D in a terminal, stays Ctrl's.
 */
export function keyEvent(
  event: Keys,
  state: "down" | "up",
  macCmdToCtrl = false,
): InputEvent | null {
  if (event.key === "Unidentified" || event.key === "Process") return null;
  const shortcut = event.ctrlKey || event.metaKey || event.altKey;
  if (event.key.length === 1 && !shortcut) {
    return state === "down" ? { kind: "text_commit", text: event.key } : null;
  }
  const swap =
    macCmdToCtrl && event.metaKey && !event.ctrlKey && isCmdShortcut(event);
  return {
    kind: "key",
    key: event.key === " " ? "space" : event.key.toLowerCase(),
    ...(event.code ? { code: event.code } : {}),
    state,
    modifiers: modifiers(
      swap ? { ...event, metaKey: false, ctrlKey: true } : event,
    ),
    repeat: state === "down" && event.repeat === true,
  };
}

const BUTTONS = ["left", "middle", "right"] as const;

/** The part of `box` a `width`×`height` picture covers when fitted inside it whole, as `object-fit: contain` does. */
export function contained(
  box: { left: number; top: number; width: number; height: number },
  width: number,
  height: number,
): { left: number; top: number; width: number; height: number } {
  const scale = Math.min(box.width / width, box.height / height);
  if (!Number.isFinite(scale) || scale <= 0) return box;
  const fitted = { width: width * scale, height: height * scale };
  return {
    ...fitted,
    left: box.left + (box.width - fitted.width) / 2,
    top: box.top + (box.height - fitted.height) / 2,
  };
}

/** Where a pointer is on the desktop shown in `box`, as fractions of it, kept inside it. */
export function normalized(
  event: { clientX: number; clientY: number },
  box: { left: number; top: number; width: number; height: number },
): { x_normalized: number; y_normalized: number } {
  const clamp = (value: number) =>
    Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  return {
    x_normalized: clamp((event.clientX - box.left) / box.width),
    y_normalized: clamp((event.clientY - box.top) / box.height),
  };
}

/** Frames waiting in the decoder past which it's behind: it skips to the next keyframe. */
const MAX_DECODE_QUEUE = 4;
/** How long the stream may send no video before it's asked for a keyframe, in case it's waiting for one. */
const SILENT_MS = 3_000;
/**
 * How far behind the picture may fall before the stream counts as having
 * waited on this browser, and how soon it's asked for a keyframe when it
 * then goes quiet. cua-spacesd lets about two seconds of frames go
 * unacknowledged; past that it leaves frames out and waits for a keyframe
 * without asking its encoder for one, so the picture would stay as it was
 * until `SILENT_MS` had passed.
 */
const BEHIND_MS = 1_000;
const STALLED_MS = 500;

/**
 * The keys the browser would keep for itself (tabs, windows, the address bar, reload, Alt+Tab) that Keyboard Lock hands to the desktop while it has
 * the keys; where the browser has no Keyboard Lock, they are the browser's.
 */
export const LOCKED_KEYS = [
  "Escape",
  "Tab",
  "AltLeft",
  "AltRight",
  "MetaLeft",
  "MetaRight",
  "ControlLeft",
  "ControlRight",
  "KeyW",
  "KeyT",
  "KeyN",
  "KeyL",
  "KeyR",
  "KeyQ",
  "F5",
  "F11",
  "F12",
];

/** The least time between two requests for another size of the desktop, as its container is dragged to one. */
const RESIZE_MS = 300;
/** The most pixels asked of a desktop's picture, which software H.264 encodes live: a larger space is asked for at this size in its shape. */
const MAX_DESKTOP_PX = { width: 2560, height: 1600 };

/** The parts of the browser's Keyboard Lock API that this uses; not every browser has it. */
type KeyboardLock = { lock?(keys?: string[]): Promise<void>; unlock?(): void };
const keyboardLock = (): KeyboardLock | undefined =>
  (navigator as Navigator & { keyboard?: KeyboardLock }).keyboard;

/** How often the app times its round trips to the computer. */
const PING_MS = 2_000;

/**
 * The round trips, in milliseconds, of a message from this browser to the
 * space and on to the computer, the path the person's input and the video
 * take: `total` is the whole of it, and `computer` the part between the
 * space and the computer (null when the computer didn't answer).
 */
export type ScreenLatency = { total: number; computer: number | null };

export type ScreenState =
  | { status: "connecting" }
  | { status: "live"; width: number; height: number }
  | { status: "closed"; code: number; reason: string };

/**
 * Plays the desktop on `canvas` and sends what the person does there: it
 * takes the canvas's pointer, wheel, keyboard and paste. Whoever `observe`s
 * it hears when it's live, at what size, and when the stream closed, and
 * its round trips every couple of seconds, which the space answers itself
 * (`pim_ping`, which the stream never sees).
 */
export class ComputerScreen {
  readonly canvas: HTMLCanvasElement;
  #state: ScreenState = { status: "connecting" };
  #latency: ScreenLatency | null = null;
  #onState: (state: ScreenState) => void = () => {};
  #onLatency: (latency: ScreenLatency | null) => void = () => {};
  readonly #socket: WebSocket;
  /** Whether what the person does goes to the desktop: always on the primary one, and on a chat's display once taken over. */
  #input: boolean;
  readonly display: string | null;
  #session = "";
  #decoder: VideoDecoder | null = null;
  #epoch = -1;
  #sequence = 1;
  #pending: InputEvent[] = [];
  #flush = 0;
  /**
   * Whether the stream takes `frame_ack`, and the frames being decoded, by
   * their timestamps: each one decoded is acknowledged, so the stream sends
   * no more than this browser keeps up with (it leaves frames out, and
   * lowers its bitrate, for a slow connection or device).
   */
  #acks = false;
  readonly #decoding = new Map<number, { sequence: number; at: number }>();
  /**
   * Waiting for a keyframe to decode from, after frames were left out; when
   * one was last asked for, and when video last came. The stream stops
   * sending, waiting for a keyframe, when this browser fell too far behind,
   * and sends none of itself while the desktop changes: a stream silent for
   * `SILENT_MS` is asked for one, once until video comes again (sooner,
   * `STALLED_MS`, when the last frame came `BEHIND_MS` late).
   */
  #awaitingKeyframe = false;
  #askedAt = 0;
  #videoAt = performance.now();
  #askedSinceVideo = false;
  /**
   * The least time between a frame's capture and its arrival, which is the
   * two clocks' difference plus the quickest trip, and how much longer the
   * last frame took: how far behind the picture is.
   */
  #offset = Number.POSITIVE_INFINITY;
  #behind = 0;
  readonly #watch = setInterval(() => {
    const silent = this.#behind > BEHIND_MS ? STALLED_MS : SILENT_MS;
    if (this.#askedSinceVideo || performance.now() - this.#videoAt < silent)
      return;
    this.#askedSinceVideo = true;
    this.#askKeyframe();
  }, 250);
  readonly #ping = setInterval(() => this.#timeRoundTrip(), PING_MS);
  readonly #listeners: [string, EventListener][] = [];
  /** Keys pressed on the desktop and not yet let go, which go up when it loses the keyboard. */
  readonly #held = new Map<string, Extract<InputEvent, { kind: "key" }>>();
  /** Whether a Mac's ⌘ shortcuts are Ctrl's on the desktop (`keyEvent`). */
  #cmdToCtrl = false;
  /** Whether the person asked for the browser's own shortcuts to go to the desktop, and whether Keyboard Lock is on for them now. */
  #capture = false;
  #locked = false;
  /** Whether the stream takes `resize` (it says so in its `hello`), the size last asked for and last sent, and when. */
  #resizable = false;
  /** Whether it takes `scale` too (`resize_scale.v1`): one that doesn't would make a display twice the size at scale 1, with everything on it half as large. */
  #scalable = false;
  /** The size asked for, in CSS pixels: what it is in device pixels depends on the stream's capabilities and the device pixel ratio, which are known only when it is sent. */
  #wanted: { width: number; height: number } | null = null;
  #sentSize: { width: number; height: number; scale: 1 | 2 } | null = null;
  #resizedAt = Number.NEGATIVE_INFINITY;
  #resizeTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #onFullscreen = () => this.#syncKeyboardLock();

  constructor(canvas: HTMLCanvasElement, display: string | null = null) {
    this.canvas = canvas;
    this.display = display;
    this.#input = display === null;
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    this.#socket = new WebSocket(
      `${scheme}://${location.host}${screenPath(display)}`,
    );
    this.#socket.binaryType = "arraybuffer";
    this.#socket.addEventListener("open", () => this.#timeRoundTrip());
    this.#socket.addEventListener("message", (event) => this.#heard(event));
    this.#socket.addEventListener("close", (event) => {
      this.#decoder?.close();
      this.#decoder = null;
      this.#setState({
        status: "closed",
        code: event.code,
        reason: event.reason,
      });
    });
    this.#listen();
    document.addEventListener("fullscreenchange", this.#onFullscreen);
  }

  get state(): ScreenState {
    return this.#state;
  }

  /** Who hears of the stream from now on, told at once where it is, as when the dialog shows a stream it kept. */
  observe(
    onState: (state: ScreenState) => void,
    onLatency: (latency: ScreenLatency | null) => void,
  ): void {
    this.#onState = onState;
    this.#onLatency = onLatency;
    onState(this.#state);
    onLatency(this.#latency);
  }

  #setState(state: ScreenState): void {
    this.#state = state;
    this.#onState(state);
  }

  /** Lets what the person does go to the desktop, or keeps it to watching. */
  setInput(on: boolean): void {
    if (!on) this.releaseKeys();
    this.#input = on;
    this.#syncKeyboardLock();
  }

  /** Makes a Mac's ⌘ shortcuts (copy, paste, find, new tab...) Ctrl's on the desktop; a Ctrl pressed itself stays Ctrl's. */
  setMacCmdToCtrl(on: boolean): void {
    this.#cmdToCtrl = on;
  }

  /**
   * Keeps the browser's own shortcuts (Ctrl/⌘+W and T, Alt+Tab, Ctrl+L, Escape) for the desktop while it has the keyboard, with Keyboard Lock: when
   * the person asks for it, and always in full screen. It is let go when the desktop loses the keyboard, when this stops, and where the browser has
   * no Keyboard Lock there is nothing to do.
   */
  setKeyboardCapture(on: boolean): void {
    this.#capture = on;
    this.#syncKeyboardLock();
  }

  #syncKeyboardLock(): void {
    const fullscreen =
      document.fullscreenElement?.contains(this.canvas) === true;
    const want =
      this.#input &&
      (this.#capture || fullscreen) &&
      document.activeElement === this.canvas;
    if (want === this.#locked) return;
    this.#locked = want;
    const keyboard = keyboardLock();
    if (want) void keyboard?.lock?.(LOCKED_KEYS)?.catch(() => {});
    else keyboard?.unlock?.();
  }

  /**
   * Asks for the desktop to fill this size, in CSS pixels, which a stream that can (its `hello` says `resize.v1`) does by making its display that size; at
   * most one request in `RESIZE_MS`, the last of those made in it, so dragging the container's edge is not a request for every pixel. On a HiDPI screen
   * (a device pixel ratio of 1.5 or more) and a stream that takes `scale` (`resize_scale.v1`) the display is asked for in device pixels, at scale 2: a whole number, since apps scale by whole numbers, and
   * the picture is sharp rather than a smaller one stretched.
   */
  sendResize(width: number, height: number): void {
    if (!(width > 0 && height > 0)) return;
    this.#wanted = { width, height };
    this.#flushResize();
  }

  #flushResize(): void {
    const wanted = this.#wanted;
    if (
      !wanted ||
      !this.#resizable ||
      this.#socket.readyState !== WebSocket.OPEN
    )
      return;
    const scale: 1 | 2 =
      this.#scalable && window.devicePixelRatio >= 1.5 ? 2 : 1;
    const fit = Math.min(
      1,
      MAX_DESKTOP_PX.width / (wanted.width * scale),
      MAX_DESKTOP_PX.height / (wanted.height * scale),
    );
    const size = {
      width: Math.round(wanted.width * scale * fit),
      height: Math.round(wanted.height * scale * fit),
      scale,
    };
    if (
      this.#sentSize?.width === size.width &&
      this.#sentSize.height === size.height &&
      this.#sentSize.scale === size.scale
    )
      return;
    const wait = RESIZE_MS - (performance.now() - this.#resizedAt);
    if (wait > 0) {
      this.#resizeTimer ??= setTimeout(() => {
        this.#resizeTimer = undefined;
        this.#flushResize();
      }, wait);
      return;
    }
    this.#resizedAt = performance.now();
    this.#sentSize = size;
    this.#control("resize", {
      width_px: size.width,
      height_px: size.height,
      scale: size.scale,
    });
  }

  /** Lets go of the keys still held on the desktop, as when it loses the keyboard before they're released. */
  releaseKeys(): void {
    for (const input of this.#held.values())
      this.#send({ ...input, state: "up", repeat: false });
    this.#held.clear();
  }

  /** Stops playing, and lets the canvas go. */
  close(): void {
    for (const [type, listener] of this.#listeners)
      this.canvas.removeEventListener(type, listener);
    cancelAnimationFrame(this.#flush);
    clearInterval(this.#watch);
    clearInterval(this.#ping);
    clearTimeout(this.#resizeTimer);
    document.removeEventListener("fullscreenchange", this.#onFullscreen);
    this.#capture = false;
    this.#input = false;
    this.#syncKeyboardLock();
    this.#socket.close(1000);
    if (this.#decoder?.state !== "closed") this.#decoder?.close();
  }

  #control(type: string, payload: unknown): void {
    if (this.#socket.readyState === WebSocket.OPEN)
      this.#socket.send(JSON.stringify({ type, payload }));
  }

  #timeRoundTrip(): void {
    this.#control("pim_ping", { sent: performance.now() });
  }

  #heard(event: MessageEvent): void {
    if (typeof event.data !== "string") {
      this.#play(event.data as ArrayBuffer);
      return;
    }
    const message = JSON.parse(event.data) as {
      type: string;
      payload?: Record<string, unknown>;
    };
    const payload = message.payload ?? {};
    if (message.type === "pim_pong") {
      this.#latency = {
        total: Math.round(performance.now() - Number(payload.sent)),
        computer:
          typeof payload.computer_ms === "number" ? payload.computer_ms : null,
      };
      this.#onLatency(this.#latency);
    } else if (message.type === "pim_clipboard_text") {
      if (typeof payload.text === "string" && payload.text)
        void navigator.clipboard
          ?.writeText(payload.text)
          .catch((error) => console.warn("Copying from the computer:", error));
      else if (payload.error)
        console.warn("Copying from the computer:", payload.error);
    } else if (message.type === "hello") {
      const capabilities = Array.isArray(payload.capabilities)
        ? payload.capabilities
        : [];
      this.#acks = capabilities.includes("frame_ack.v1");
      this.#resizable = capabilities.includes("resize.v1");
      this.#scalable = capabilities.includes("resize_scale.v1");
      this.#sentSize = null;
      this.#flushResize();
    } else if (message.type === "session_opened") {
      this.#session = String(payload.session_id);
      const geometry = payload.geometry as
        | { width_px: number; height_px: number }
        | undefined;
      if (geometry) this.#resize(geometry.width_px, geometry.height_px);
    } else if (
      message.type === "error" &&
      typeof payload.expected_sequence === "number"
    ) {
      // Input it lost count of: it says where to go on from.
      this.#sequence = payload.expected_sequence;
    }
  }

  #resize(width: number, height: number): void {
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    if (
      this.#state.status !== "live" ||
      this.#state.width !== width ||
      this.#state.height !== height
    )
      this.#setState({ status: "live", width, height });
  }

  #play(packet: ArrayBuffer): void {
    const read = readPacket(packet);
    if (read?.frame.codec !== "h264") return;
    const { frame, payload } = read;
    const now = performance.now();
    const offset = now - frame.capture_timestamp_us / 1_000;
    // The least difference creeps up a millisecond a second, so the clocks drifting apart isn't taken for the picture falling behind.
    this.#offset = Math.min(
      offset,
      this.#offset + (now - this.#videoAt) / 1_000,
    );
    this.#behind = offset - this.#offset;
    this.#videoAt = now;
    this.#askedSinceVideo = false;
    // A new encoder starts with a keyframe, which says how to decode what follows.
    const decoder =
      frame.codec_epoch === this.#epoch && this.#decoder
        ? this.#decoder
        : frame.keyframe
          ? this.#configure(
              h264Codec(payload) ?? "avc1.42E01F",
              frame.codec_epoch,
            )
          : null;
    if (!decoder) return;
    // A decoder that can't keep up (or a frame lost before) goes on from the next keyframe, without what's in between.
    if (
      !frame.keyframe &&
      (this.#awaitingKeyframe || decoder.decodeQueueSize > MAX_DECODE_QUEUE)
    ) {
      this.#awaitingKeyframe = true;
      this.#askKeyframe();
      return;
    }
    this.#awaitingKeyframe = false;
    this.#decoding.set(frame.capture_timestamp_us, {
      sequence: frame.sequence,
      at: performance.now(),
    });
    try {
      decoder.decode(
        new EncodedVideoChunk({
          type: frame.keyframe ? "key" : "delta",
          timestamp: frame.capture_timestamp_us,
          data: payload,
        }),
      );
    } catch {
      this.#lost();
    }
  }

  #configure(codec: string, epoch: number): VideoDecoder {
    if (this.#decoder?.state !== "closed") this.#decoder?.close();
    const context = this.canvas.getContext("2d");
    const decoder = new VideoDecoder({
      output: (picture) => {
        this.#resize(picture.displayWidth, picture.displayHeight);
        context?.drawImage(picture, 0, 0);
        this.#decoded(picture.timestamp, decoder.decodeQueueSize);
        picture.close();
      },
      error: () => this.#lost(),
    });
    decoder.configure({ codec, optimizeForLatency: true });
    this.#decoder = decoder;
    this.#epoch = epoch;
    return decoder;
  }

  /** A frame was decoded and drawn: the stream hears of it, with how long it took and how many wait. */
  #decoded(timestamp: number, waiting: number): void {
    const decoding = this.#decoding.get(timestamp);
    // Frames the decoder skipped are done with too.
    for (const at of this.#decoding.keys())
      if (at <= timestamp) this.#decoding.delete(at);
    if (!decoding || !this.#acks) return;
    this.#control("frame_ack", {
      session_id: this.#session,
      sequence: decoding.sequence,
      decode_us: Math.round((performance.now() - decoding.at) * 1000),
      decode_queue: waiting,
    });
  }

  /** Decoding failed: it starts again from the next keyframe, which it asks for. */
  #lost(): void {
    if (this.#decoder?.state !== "closed") this.#decoder?.close();
    this.#decoder = null;
    this.#decoding.clear();
    this.#epoch = -1;
    this.#askKeyframe();
  }

  /** Asks the stream for a keyframe, at most once a second. */
  #askKeyframe(): void {
    const now = performance.now();
    if (!this.#session || now - this.#askedAt < 1_000) return;
    this.#askedAt = now;
    this.#control("request_keyframe", { session_id: this.#session });
  }

  /** Sends what the person did, a batch per animation frame, so pointer moves between frames don't pile up. */
  #send(event: InputEvent): void {
    if (!this.#input) return;
    const last = this.#pending.at(-1);
    if (
      event.kind === "pointer" &&
      event.phase === "move" &&
      last?.kind === "pointer" &&
      last.phase === "move"
    )
      this.#pending[this.#pending.length - 1] = event;
    else this.#pending.push(event);
    this.#flush ||= requestAnimationFrame(() => {
      this.#flush = 0;
      const events = this.#pending.splice(0);
      if (!events.length || !this.#session) return;
      this.#control("interactive_input", {
        session_id: this.#session,
        first_sequence: this.#sequence,
        events,
      });
      this.#sequence += events.length;
    });
  }

  #on<K extends keyof HTMLElementEventMap>(
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void,
    options?: AddEventListenerOptions,
  ): void {
    this.canvas.addEventListener(type, listener, options);
    this.#listeners.push([type, listener as EventListener]);
  }

  #listen(): void {
    const canvas = this.canvas;
    const at = (event: { clientX: number; clientY: number }) =>
      normalized(
        event,
        contained(canvas.getBoundingClientRect(), canvas.width, canvas.height),
      );
    this.#on("pointerdown", (event) => {
      event.preventDefault();
      canvas.focus({ preventScroll: true });
      canvas.setPointerCapture(event.pointerId);
      this.#send({
        kind: "pointer",
        phase: "down",
        button: BUTTONS[event.button] ?? "left",
        ...at(event),
        modifiers: modifiers(event),
      });
    });
    this.#on("pointermove", (event) => {
      this.#send({
        kind: "pointer",
        phase: "move",
        button: null,
        ...at(event),
        modifiers: modifiers(event),
      });
    });
    this.#on("pointerup", (event) => {
      this.#send({
        kind: "pointer",
        phase: "up",
        button: BUTTONS[event.button] ?? "left",
        ...at(event),
        modifiers: modifiers(event),
      });
    });
    this.#on("contextmenu", (event) => event.preventDefault());
    this.#on(
      "wheel",
      (event) => {
        event.preventDefault();
        // Lines and pages as pixels, as the desktop scrolls by pixels.
        const scale =
          event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 400 : 1;
        this.#send({
          kind: "scroll",
          ...at(event),
          delta_x: event.deltaX * scale,
          delta_y: event.deltaY * scale,
          phase: "none",
          momentum_phase: "none",
          precise: event.deltaMode === 0,
        });
      },
      { passive: false },
    );
    for (const state of ["down", "up"] as const) {
      this.#on(state === "down" ? "keydown" : "keyup", (event) => {
        // Pasting brings this device's clipboard over, as typed text (below), rather than pasting the computer's own.
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v")
          return;
        // Copying and cutting happen on the computer; what they copied is brought here a moment later.
        if (
          state === "down" &&
          (event.ctrlKey || event.metaKey) &&
          ["c", "x"].includes(event.key.toLowerCase())
        )
          setTimeout(() => this.#control("pim_clipboard", {}), 250);
        const input = keyEvent(event, state, this.#cmdToCtrl);
        if (!input) return;
        // The computer's keys aren't the app's shortcuts too.
        event.preventDefault();
        event.stopPropagation();
        if (input.kind === "key") {
          if (state === "down") this.#held.set(input.key, input);
          else this.#held.delete(input.key);
        }
        this.#send(input);
      });
    }
    this.#on("blur", () => {
      this.releaseKeys();
      this.#syncKeyboardLock();
    });
    this.#on("focus", () => this.#syncKeyboardLock());
    this.#on("paste", (event) => {
      const text = event.clipboardData?.getData("text");
      event.preventDefault();
      if (text) this.#send({ kind: "text_commit", text });
    });
  }
}

/** How long the desktop's stream stays open after the Computer dialog lets it go. */
const KEEP_MS = 5 * 60_000;
let kept: {
  screen: ComputerScreen;
  closing?: ReturnType<typeof setTimeout>;
} | null = null;

/**
 * The desktop's stream for the Computer dialog: the one it showed last, while
 * that's still open, or a new one from `open`. A stream the dialog lets go
 * (`releaseScreen`) stays open for `KEEP_MS`, so opening it again
 * shows the desktop at once rather than connecting again.
 */
export function holdScreen(
  display: string | null,
  open: () => ComputerScreen,
): ComputerScreen {
  // One stream is kept: another display's replaces it.
  if (
    kept?.screen.state.status === "closed" ||
    kept?.screen.display !== display
  )
    closeScreen();
  clearTimeout(kept?.closing);
  kept ??= { screen: open() };
  return kept.screen;
}

/** The Computer dialog lets its stream go: it closes in `KEEP_MS`, unless it holds it again. */
export function releaseScreen(screen: ComputerScreen): void {
  if (kept?.screen === screen) kept.closing = setTimeout(closeScreen, KEEP_MS);
  else screen.close();
}

/** Closes the stream the Computer dialog kept, as on signing out. */
export function closeScreen(): void {
  clearTimeout(kept?.closing);
  kept?.screen.close();
  kept = null;
}

/** Whether this browser can play the desktop: it decodes H.264 with WebCodecs. */
export function canPlayScreen(): boolean {
  return typeof VideoDecoder !== "undefined";
}
