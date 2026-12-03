// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ComputerScreen,
  contained,
  h264Codec,
  keyEvent,
  LOCKED_KEYS,
  normalized,
  readPacket,
  screenPath,
} from "~/lib/computer-screen";

/** A packet as cua-spacesd sends one: two big-endian lengths, a JSON header and the payload. */
function packet(header: unknown, payload: number[]): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify(header));
  const bytes = new Uint8Array(8 + json.length + payload.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, json.length);
  view.setUint32(4, payload.length);
  bytes.set(json, 8);
  bytes.set(payload, 8 + json.length);
  return bytes.buffer;
}

const keys = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };

describe("the computer's screen", () => {
  it("reads video packets, and leaves out audio and packets cut short", () => {
    const frame = { sequence: 4, keyframe: true, width_px: 1280 };
    const read = readPacket(
      packet({ direction: "video", message: frame }, [9, 8, 7]),
    );
    expect(read?.frame).toEqual(frame);
    expect([...(read?.payload ?? [])]).toEqual([9, 8, 7]);
    expect(
      readPacket(packet({ direction: "audio", message: {} }, [1])),
    ).toBeNull();
    expect(
      readPacket(
        packet({ direction: "video", message: frame }, [9, 8, 7]).slice(0, -1),
      ),
    ).toBeNull();
  });

  it("names the H.264 codec from the sequence parameter set, after whatever comes before it", () => {
    // An access unit delimiter with a four-byte start code, then the SPS (High, level 3.1) with a three-byte one.
    expect(
      h264Codec(new Uint8Array([0, 0, 0, 1, 9, 240, 0, 0, 1, 103, 100, 0, 31])),
    ).toBe("avc1.64001F");
    // Constrained baseline, level 4.2, with a four-byte start code.
    expect(h264Codec(new Uint8Array([0, 0, 0, 1, 39, 66, 192, 42, 1]))).toBe(
      "avc1.42C02A",
    );
    // A picture without one.
    expect(
      h264Codec(new Uint8Array([0, 0, 0, 1, 101, 136, 132, 0])),
    ).toBeNull();
  });

  it("types characters as text, and sends shortcuts and named keys as keys", () => {
    expect(keyEvent({ ...keys, key: "é" }, "down")).toEqual({
      kind: "text_commit",
      text: "é",
    });
    // Shift only changes the character, so it's still text, and text has no key going up.
    expect(keyEvent({ ...keys, shiftKey: true, key: "A" }, "down")).toEqual({
      kind: "text_commit",
      text: "A",
    });
    expect(keyEvent({ ...keys, key: "a" }, "up")).toBeNull();
    expect(keyEvent({ ...keys, ctrlKey: true, key: "C" }, "down")).toEqual({
      kind: "key",
      key: "c",
      state: "down",
      modifiers: ["control"],
      repeat: false,
    });
    expect(
      keyEvent({ ...keys, metaKey: true, key: " ", repeat: true }, "up"),
    ).toEqual({
      kind: "key",
      key: "space",
      state: "up",
      modifiers: ["command"],
      repeat: false,
    });
    expect(keyEvent({ ...keys, key: "Enter" }, "down")).toMatchObject({
      kind: "key",
      key: "enter",
    });
  });

  it("maps a pointer across the picture, not the bars around it", () => {
    // A 1600×800 desktop in a 1000×1000 box: 1000×500, centred with 250px bars.
    const box = contained(
      { left: 10, top: 20, width: 1000, height: 1000 },
      1600,
      800,
    );
    expect(box).toEqual({ left: 10, top: 270, width: 1000, height: 500 });
    expect(normalized({ clientX: 510, clientY: 520 }, box)).toEqual({
      x_normalized: 0.5,
      y_normalized: 0.5,
    });
    expect(normalized({ clientX: 10, clientY: 30 }, box).y_normalized).toBe(0);
  });
});

describe("a chat's display on the computer's screen", () => {
  it("is asked for by the chat's id, and the primary desktop by none", () => {
    expect(screenPath()).toBe("/api/computer/screen");
    expect(screenPath(null)).toBe("/api/computer/screen");
    expect(screenPath("a b/c")).toBe("/api/computer/screen?display=a%20b%2Fc");
  });
});

describe("keys by their physical code", () => {
  it("sends the key that was pressed along with its name, whatever the layout, and leaves it out where the browser gave none", () => {
    expect(
      keyEvent({ ...keys, ctrlKey: true, key: "с", code: "KeyC" }, "down"),
    ).toEqual({
      kind: "key",
      key: "с",
      code: "KeyC",
      state: "down",
      modifiers: ["control"],
      repeat: false,
    });
    expect(
      keyEvent({ ...keys, key: "ArrowUp", code: "ArrowUp" }, "up"),
    ).toMatchObject({
      key: "arrowup",
      code: "ArrowUp",
    });
    expect(keyEvent({ ...keys, key: "Enter" }, "down")).not.toHaveProperty(
      "code",
    );
    // Text is the characters typed, not keys.
    expect(keyEvent({ ...keys, key: "é", code: "KeyE" }, "down")).toEqual({
      kind: "text_commit",
      text: "é",
    });
  });
});

describe("a Mac's ⌘ as Ctrl", () => {
  const press = (
    key: string,
    code: string,
    held: Partial<typeof keys>,
    swap: boolean,
  ) => {
    const input = keyEvent({ ...keys, ...held, key, code }, "down", swap);
    return input?.kind === "key" ? input.modifiers : input;
  };

  it("makes ⌘ shortcuts Ctrl's when asked, and is the ⌘ key of the desktop (the logo key) when not", () => {
    for (const letter of "cvxzaflt" + "wrspk") {
      const key = letter;
      const code = `Key${letter.toUpperCase()}`;
      expect(press(key, code, { metaKey: true }, true), letter).toEqual([
        "control",
      ]);
      expect(press(key, code, { metaKey: true }, false), letter).toEqual([
        "command",
      ]);
    }
    // The other modifiers are kept.
    expect(press("z", "KeyZ", { metaKey: true, shiftKey: true }, true)).toEqual(
      ["shift", "control"],
    );
    expect(press("f", "KeyF", { metaKey: true, altKey: true }, true)).toEqual([
      "control",
      "option",
    ]);
  });

  it("goes by the physical key, so another layout's ⌘+C is still copy", () => {
    expect(press("с", "KeyC", { metaKey: true }, true)).toEqual(["control"]);
    // Dvorak: the key that types c is KeyJ, which is not one of the shortcuts.
    expect(press("c", "KeyJ", { metaKey: true }, true)).toEqual(["command"]);
  });

  it("leaves ⌘ alone for keys that are not those shortcuts, and a Ctrl pressed itself alone", () => {
    expect(press("Tab", "Tab", { metaKey: true }, true)).toEqual(["command"]);
    expect(press("1", "Digit1", { metaKey: true }, true)).toEqual(["command"]);
    expect(press("q", "KeyQ", { metaKey: true }, true)).toEqual(["command"]);
    for (const letter of "cdz") {
      expect(
        press(letter, `Key${letter.toUpperCase()}`, { ctrlKey: true }, true),
      ).toEqual(["control"]);
    }
    // Both held: the person means both.
    expect(press("c", "KeyC", { metaKey: true, ctrlKey: true }, true)).toEqual([
      "control",
      "command",
    ]);
  });
});

/** The socket the screen opens, which a test speaks for. */
class FakeSocket {
  static OPEN = 1;
  static sockets: FakeSocket[] = [];
  readyState = 1;
  binaryType = "";
  sent: { type: string; payload: Record<string, unknown> }[] = [];
  #listeners = new Map<string, ((event: unknown) => void)[]>();
  constructor(readonly url: string) {
    FakeSocket.sockets.push(this);
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {}
  say(type: string, payload: unknown) {
    for (const listener of this.#listeners.get("message") ?? [])
      listener({ data: JSON.stringify({ type, payload }) });
  }
  asked(type: string) {
    return this.sent.filter((message) => message.type === type);
  }
}

describe("the desktop's keyboard and size", () => {
  const lock = vi.fn(async (_keys?: string[]) => {});
  const unlock = vi.fn();
  let screen: ComputerScreen;
  let canvas: HTMLCanvasElement;
  let socket: FakeSocket;
  let fullscreen: Element | null = null;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "performance",
      ],
    });
    FakeSocket.sockets = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("navigator", { ...navigator, keyboard: { lock, unlock } });
    fullscreen = null;
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => fullscreen,
    });
    lock.mockClear();
    unlock.mockClear();
    canvas = document.createElement("canvas");
    canvas.tabIndex = 0;
    document.body.append(canvas);
    screen = new ComputerScreen(canvas);
    const opened = FakeSocket.sockets[0];
    if (!opened) throw new Error("the screen opened no socket");
    socket = opened;
  });
  afterEach(() => {
    screen.close();
    canvas.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, "fullscreenElement");
  });

  it("keeps the browser's shortcuts for the desktop only while it has the keyboard and was asked to, and lets them go as it loses it", () => {
    // Asked for, but the desktop doesn't have the keyboard yet.
    screen.setKeyboardCapture(true);
    expect(lock).not.toHaveBeenCalled();
    canvas.focus();
    expect(lock).toHaveBeenCalledTimes(1);
    expect(lock.mock.calls[0]?.[0]).toEqual(LOCKED_KEYS);
    // The keys that matter: window, tab and location shortcuts, Alt+Tab and Escape.
    for (const code of [
      "KeyW",
      "KeyT",
      "KeyL",
      "Tab",
      "Escape",
      "AltLeft",
      "MetaLeft",
    ])
      expect(LOCKED_KEYS).toContain(code);
    // Again, or focused again, is not another lock.
    screen.setKeyboardCapture(true);
    expect(lock).toHaveBeenCalledTimes(1);
    canvas.blur();
    expect(unlock).toHaveBeenCalledTimes(1);
    canvas.focus();
    expect(lock).toHaveBeenCalledTimes(2);
    screen.setKeyboardCapture(false);
    expect(unlock).toHaveBeenCalledTimes(2);
    canvas.blur();
    canvas.focus();
    expect(lock).toHaveBeenCalledTimes(2);
  });

  it("holds the keys in full screen without being asked, and lets go when it ends", () => {
    canvas.focus();
    expect(lock).not.toHaveBeenCalled();
    fullscreen = document.body;
    document.dispatchEvent(new Event("fullscreenchange"));
    expect(lock).toHaveBeenCalledTimes(1);
    fullscreen = null;
    document.dispatchEvent(new Event("fullscreenchange"));
    expect(unlock).toHaveBeenCalledTimes(1);
    // Another element's full screen isn't the desktop's.
    fullscreen = document.createElement("div");
    document.dispatchEvent(new Event("fullscreenchange"));
    expect(lock).toHaveBeenCalledTimes(1);
  });

  it("lets go when the desktop is only watched, and when it is closed", () => {
    canvas.focus();
    screen.setKeyboardCapture(true);
    expect(lock).toHaveBeenCalledTimes(1);
    screen.setInput(false);
    expect(unlock).toHaveBeenCalledTimes(1);
    screen.setInput(true);
    expect(lock).toHaveBeenCalledTimes(2);
    screen.close();
    expect(unlock).toHaveBeenCalledTimes(2);
    // Closed, it takes no more of the keyboard, even in full screen.
    fullscreen = document.body;
    document.dispatchEvent(new Event("fullscreenchange"));
    expect(lock).toHaveBeenCalledTimes(2);
  });

  it("does nothing, and fails nothing, in a browser without Keyboard Lock", () => {
    vi.stubGlobal("navigator", { ...navigator, keyboard: undefined });
    canvas.focus();
    screen.setKeyboardCapture(true);
    canvas.blur();
    vi.stubGlobal("navigator", { ...navigator, keyboard: {} });
    canvas.focus();
    screen.setKeyboardCapture(false);
    expect(lock).not.toHaveBeenCalled();
    // A refused lock is not an error either.
    lock.mockRejectedValueOnce(new Error("not allowed"));
    vi.stubGlobal("navigator", { ...navigator, keyboard: { lock, unlock } });
    screen.setKeyboardCapture(true);
    expect(lock).toHaveBeenCalledTimes(1);
  });

  it("sends the ⌘ shortcut as Ctrl's, with the physical key, once asked to", () => {
    socket.say("hello", { capabilities: ["frame_ack.v1"] });
    socket.say("session_opened", {
      session_id: "s1",
      geometry: { width_px: 1280, height_px: 800 },
    });
    const keydown = (init: KeyboardEventInit) =>
      canvas.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          ...init,
        }),
      );
    keydown({ key: "c", code: "KeyC", metaKey: true });
    screen.setMacCmdToCtrl(true);
    keydown({ key: "c", code: "KeyC", metaKey: true });
    keydown({ key: "d", code: "KeyD", ctrlKey: true });
    vi.advanceTimersByTime(50);
    const sent = socket
      .asked("interactive_input")
      .flatMap((m) => m.payload.events as Record<string, unknown>[]);
    expect(
      sent.map(({ key, code, modifiers }) => [key, code, modifiers]),
    ).toEqual([
      ["c", "KeyC", ["command"]],
      ["c", "KeyC", ["control"]],
      ["d", "KeyD", ["control"]],
    ]);
  });

  it("asks for the size of the space it is shown in, when its stream says it takes that, at most every so often", () => {
    // Before the stream says so, nothing is sent; what was wanted waits.
    screen.sendResize(1200.4, 750);
    expect(socket.asked("resize")).toEqual([]);
    socket.say("hello", { capabilities: ["frame_ack.v1", "resize.v1"] });
    expect(socket.asked("resize").map((m) => m.payload)).toEqual([
      { width_px: 1200, height_px: 750, scale: 1 },
    ]);
    // Dragging an edge: the requests in between collapse into the last, sent when the wait is over.
    screen.sendResize(1100, 700);
    screen.sendResize(1000, 650);
    screen.sendResize(900, 600);
    expect(socket.asked("resize")).toHaveLength(1);
    vi.advanceTimersByTime(299);
    expect(socket.asked("resize")).toHaveLength(1);
    vi.advanceTimersByTime(2);
    expect(
      socket
        .asked("resize")
        .map((m) => m.payload)
        .at(-1),
    ).toEqual({ width_px: 900, height_px: 600, scale: 1 });
    expect(socket.asked("resize")).toHaveLength(2);
    // The same size again, or nonsense, is not a request.
    screen.sendResize(900, 600);
    screen.sendResize(0, 600);
    screen.sendResize(Number.NaN, 600);
    vi.advanceTimersByTime(1_000);
    expect(socket.asked("resize")).toHaveLength(2);
  });

  describe("on a HiDPI screen", () => {
    const ratio = window.devicePixelRatio;
    afterEach(() => {
      vi.stubGlobal("devicePixelRatio", ratio);
    });
    const hidpi = (value: number) => vi.stubGlobal("devicePixelRatio", value);

    it("asks for device pixels at scale 2 where the stream takes a scale, in whole numbers however fractional the ratio", () => {
      hidpi(1.75);
      socket.say("hello", {
        capabilities: ["frame_ack.v1", "resize.v1", "resize_scale.v1"],
      });
      screen.sendResize(1126, 704);
      expect(socket.asked("resize").at(-1)?.payload).toEqual({
        width_px: 2252,
        height_px: 1408,
        scale: 2,
      });
      // Below 1.5 there is no sharpness to gain from a second pixel: it stays 1.
      hidpi(1.25);
      vi.advanceTimersByTime(300);
      screen.sendResize(1000, 600);
      expect(socket.asked("resize").at(-1)?.payload).toEqual({
        width_px: 1000,
        height_px: 600,
        scale: 1,
      });
    });

    it("asks at scale 2 for a size wanted before the stream's hello, which is when the dialog first measures its space", () => {
      hidpi(2);
      screen.sendResize(1126, 704);
      expect(socket.asked("resize")).toEqual([]);
      socket.say("hello", {
        capabilities: ["frame_ack.v1", "resize.v1", "resize_scale.v1"],
      });
      expect(socket.asked("resize").map((m) => m.payload)).toEqual([
        { width_px: 2252, height_px: 1408, scale: 2 },
      ]);
    });

    it("keeps the picture within what software H.264 encodes live, in the space's shape", () => {
      hidpi(2);
      socket.say("hello", {
        capabilities: ["frame_ack.v1", "resize.v1", "resize_scale.v1"],
      });
      // 1728×1117 CSS pixels would be 3456×2234: it is cut to 2475×1600 (the display makes it even), the shape of the space, at scale 2.
      screen.sendResize(1728, 1117);
      expect(socket.asked("resize").at(-1)?.payload).toEqual({
        width_px: 2475,
        height_px: 1600,
        scale: 2,
      });
    });

    it("asks in CSS pixels at scale 1 of a stream that takes no scale, which would make a display twice the size with everything on it half as large", () => {
      hidpi(2);
      socket.say("hello", { capabilities: ["frame_ack.v1", "resize.v1"] });
      screen.sendResize(1126, 704);
      expect(socket.asked("resize").at(-1)?.payload).toEqual({
        width_px: 1126,
        height_px: 704,
        scale: 1,
      });
    });
  });

  it("doesn't ask a stream that doesn't take it", () => {
    socket.say("hello", { capabilities: ["frame_ack.v1"] });
    screen.sendResize(1200, 750);
    vi.advanceTimersByTime(1_000);
    expect(socket.asked("resize")).toEqual([]);
  });
});
