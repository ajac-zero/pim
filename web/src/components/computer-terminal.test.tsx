// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ComputerTerminal } from "./computer-terminal";

const f = vi.hoisted(() => ({
  input: undefined as undefined | ((data: string) => void),
  write: vi.fn((_bytes: Uint8Array, done: () => void) => done()),
  dispose: vi.fn(),
  resize: undefined as undefined | (() => void),
  open: vi.fn(async () => ({ id: "guest-pty" })),
  read: vi.fn(),
  send: vi.fn(async () => ({})),
  close: vi.fn(async () => ({})),
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    loadAddon() {}
    open() {}
    focus() {}
    write = f.write;
    dispose = f.dispose;
    onData(fn: (data: string) => void) {
      f.input = fn;
      return { dispose() {} };
    }
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock("~/lib/pim-api", () => ({
  pim: {
    openComputerTerminal: f.open,
    readComputerTerminal: f.read,
    inputComputerTerminal: f.send,
    closeComputerTerminal: f.close,
  },
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
function mount() {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(fn: () => void) {
        f.resize = fn;
      }
      observe() {}
      disconnect() {}
    },
  );
  render(<ComputerTerminal />);
}
it("streams bytes into xterm, sends keys/control sequences and resize, and hangs up on unmount", async () => {
  f.read.mockImplementation(() => new Promise(() => {}));
  f.read.mockResolvedValueOnce({
    data: btoa("\x1b[31mguest\r\n"),
    offset: 12,
    ended: false,
  });
  mount();
  await screen.findByText("Connected · managed computer");
  await waitFor(() => expect(f.write).toHaveBeenCalled());
  expect(f.write.mock.calls[0]?.[0]).toEqual(
    Uint8Array.from("\x1b[31mguest\r\n", (c) => c.charCodeAt(0)),
  );
  f.input?.("\x03\x1b[A");
  f.resize?.();
  await waitFor(() => expect(f.send).toHaveBeenCalledTimes(3));
  expect(f.send.mock.calls).toEqual([
    ["guest-pty", 1, "", 80, 24],
    ["guest-pty", 2, "\x03\x1b[A", 80, 24],
    ["guest-pty", 3, "", 80, 24],
  ]);
  cleanup();
  expect(f.close).toHaveBeenCalledWith("guest-pty");
  expect(f.dispose).toHaveBeenCalledOnce();
});
it("offers an explicit new shell when the guest shell exits", async () => {
  f.read.mockResolvedValue({ data: "", offset: 0, ended: true });
  mount();
  await screen.findByText("Shell ended");
  fireEvent.click(screen.getByRole("button", { name: "New shell" }));
  await waitFor(() => expect(f.open).toHaveBeenCalledTimes(2));
});

it("resumes a temporary output failure from the last delivered byte without reopening the shell", async () => {
  f.read.mockImplementation(() => new Promise(() => {}));
  f.read
    .mockResolvedValueOnce({ data: btoa("one"), offset: 3, ended: false })
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValueOnce({ data: btoa("two"), offset: 6, ended: false });
  mount();
  await screen.findByText("Reconnecting…");
  await waitFor(() => expect(f.write).toHaveBeenCalledTimes(2), {
    timeout: 2500,
  });
  expect(f.read.mock.calls.map((args) => args.slice(0, 2))).toEqual([
    ["guest-pty", 0],
    ["guest-pty", 3],
    ["guest-pty", 3],
    ["guest-pty", 6],
  ]);
  expect(f.open).toHaveBeenCalledOnce();
});
it("closes a PTY whose open response arrives after the view unmounts", async () => {
  let opened!: (value: { id: string }) => void;
  f.open.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        opened = resolve;
      }),
  );
  mount();
  await waitFor(() => expect(f.open).toHaveBeenCalledOnce());
  cleanup();
  opened({ id: "late-pty" });
  await waitFor(() => expect(f.close).toHaveBeenCalledWith("late-pty"));
});
