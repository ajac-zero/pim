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
