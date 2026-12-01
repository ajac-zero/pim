// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BrowserDialog } from "~/components/chat/browser-dialog";

vi.mock("~/components/i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

class Socket extends EventTarget {
  static OPEN = 1;
  static current: Socket;
  readyState = 1;
  sent: unknown[] = [];
  constructor() {
    super();
    Socket.current = this;
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
  message(data: unknown) {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) }),
    );
  }
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("watches without input, takes over explicitly, hands back, and closes the live connection", async () => {
  vi.stubGlobal("WebSocket", Socket);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BrowserDialog session="chat" open onOpenChange={() => {}} />
    </QueryClientProvider>,
  );
  const socket = Socket.current;
  await act(async () => {
    socket.message({ type: "control", userControlled: false });
    socket.message({ type: "frame", data: "jpeg", width: 800, height: 600 });
  });
  const image = screen.getByRole("img");
  fireEvent.pointerDown(image, { button: 0, clientX: 1, clientY: 1 });
  expect(socket.sent).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "computerTakeOver" }));
  expect(socket.sent).toEqual([{ type: "control", mode: "user" }]);
  await act(async () => {
    socket.message({ type: "control", userControlled: true });
  });
  fireEvent.keyDown(screen.getByRole("textbox", { name: "browserKeyboard" }), {
    key: "a",
    code: "KeyA",
  });
  expect(socket.sent).toContainEqual(
    expect.objectContaining({ type: "key", text: "a" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "computerHandBack" }));
  expect(socket.sent.at(-1)).toEqual({ type: "control", mode: "agent" });
  await act(async () => {
    socket.message({ type: "control", userControlled: false });
  });
  expect(
    screen.getByRole("button", { name: "computerTakeOver" }),
  ).toBeDefined();
  cleanup();
  expect(socket.readyState).toBe(3);
});

it.each(["ctrlKey", "metaKey"])(
  "copies remote selections with %s and preserves paste",
  async (modifier) => {
    vi.stubGlobal("WebSocket", Socket);
    const writeText = vi.fn().mockResolvedValue(undefined);
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <BrowserDialog session="chat" open onOpenChange={() => {}} />
        </QueryClientProvider>,
      );
      const socket = Socket.current;
      await act(async () => {
        socket.message({
          type: "frame",
          data: "jpeg",
          width: 800,
          height: 600,
        });
        socket.message({ type: "control", userControlled: true });
      });
      const image = screen.getByRole("img");
      const capture = vi.fn();
      Object.defineProperty(image, "setPointerCapture", {
        configurable: true,
        value: capture,
      });
      fireEvent.pointerDown(image, { button: 0, pointerId: 1 });
      fireEvent.pointerMove(image, { buttons: 1, clientX: 20, clientY: 20 });
      fireEvent.pointerUp(image, { button: 0 });
      expect(capture).toHaveBeenCalled();
      expect(socket.sent).toContainEqual(
        expect.objectContaining({ type: "mouse", event: "mousePressed" }),
      );
      expect(socket.sent).toContainEqual(
        expect.objectContaining({
          type: "mouse",
          event: "mouseMoved",
          button: "left",
        }),
      );
      expect(socket.sent).toContainEqual(
        expect.objectContaining({ type: "mouse", event: "mouseReleased" }),
      );
      socket.sent = [];
      const keyboard = screen.getByRole("textbox", { name: "browserKeyboard" });
      fireEvent.keyDown(keyboard, { key: "c", [modifier]: true });
      fireEvent.keyUp(keyboard, { key: "c", [modifier]: true });
      expect(socket.sent).toEqual([{ type: "copy" }]);
      await act(async () =>
        socket.message({ type: "clipboard", text: "remote text" }),
      );
      expect(writeText).toHaveBeenCalledWith("remote text");
      fireEvent.keyDown(keyboard, { key: "c", [modifier]: true });
      await act(async () => socket.message({ type: "clipboard", text: "" }));
      expect(writeText).toHaveBeenCalledTimes(1);
      writeText.mockRejectedValueOnce(new Error("denied"));
      fireEvent.keyDown(keyboard, { key: "c", [modifier]: true });
      await act(async () =>
        socket.message({ type: "clipboard", text: "denied" }),
      );
      expect(screen.getByText(/Check clipboard permissions/)).toBeDefined();
      expect(fireEvent.keyDown(keyboard, { key: "v", [modifier]: true })).toBe(
        true,
      );
      fireEvent.paste(keyboard, {
        clipboardData: { getData: () => "local text" },
      });
      expect(socket.sent.at(-1)).toEqual({ type: "text", text: "local text" });
      fireEvent.keyDown(keyboard, { key: "a", code: "KeyA", [modifier]: true });
      expect(socket.sent.at(-1)).toMatchObject({ type: "key", key: "a" });
      fireEvent.keyDown(keyboard, { key: "c", [modifier]: true });
      await act(async () => {
        socket.message({ type: "control", userControlled: false });
        socket.message({ type: "clipboard", text: "stale" });
      });
      expect(writeText).toHaveBeenCalledTimes(2);
      const count = socket.sent.length;
      fireEvent.keyDown(keyboard, { key: "c", [modifier]: true });
      expect(socket.sent).toHaveLength(count);
    } finally {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  },
);
