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
  size: { cols: 80, rows: 24 },
  fit: vi.fn(),
  terminalResize: vi.fn(),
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
    get cols() {
      return f.size.cols;
    }
    get rows() {
      return f.size.rows;
    }
    resize(cols: number, rows: number) {
      f.size = { cols, rows };
      f.terminalResize(cols, rows);
    }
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
    fit = f.fit;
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
  f.fit.mockReset();
  f.size = { cols: 80, rows: 24 };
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

it.each([
  { fitted: { cols: 1, rows: 1 }, expected: { cols: 2, rows: 2 } },
  { fitted: { cols: 700, rows: 900 }, expected: { cols: 500, rows: 500 } },
])(
  "keeps open, resize and xterm dimensions within relay bounds for $fitted",
  async ({ fitted, expected }) => {
    f.read.mockImplementation(() => new Promise(() => {}));
    f.fit.mockImplementation(() => {
      f.size = fitted;
    });
    mount();
    await screen.findByText("Connected · managed computer");
    expect(f.open).toHaveBeenCalledWith(expected.cols, expected.rows);
    expect(f.terminalResize).toHaveBeenCalledWith(expected.cols, expected.rows);
    await waitFor(() =>
      expect(f.send).toHaveBeenCalledWith(
        "guest-pty",
        1,
        "",
        expected.cols,
        expected.rows,
      ),
    );
    const resized =
      fitted.cols === 1 ? { cols: 800, rows: 800 } : { cols: 1, rows: 1 };
    const clamped = fitted.cols === 1 ? 500 : 2;
    f.fit.mockImplementation(() => {
      f.size = resized;
    });
    f.resize?.();
    await waitFor(() =>
      expect(f.send).toHaveBeenCalledWith("guest-pty", 2, "", clamped, clamped),
    );
    expect(f.size).toEqual({ cols: clamped, rows: clamped });
  },
);

it("renders the final bytes before hanging up a drained shell", async () => {
  let rendered!: () => void;
  f.write.mockImplementationOnce((_bytes, done) => {
    rendered = done;
  });
  f.read.mockResolvedValueOnce({
    data: btoa("last output"),
    offset: 11,
    ended: true,
  });
  mount();
  await waitFor(() => expect(f.write).toHaveBeenCalledOnce());
  expect(f.write.mock.calls[0]?.[0]).toEqual(
    new TextEncoder().encode("last output"),
  );
  expect(f.close).not.toHaveBeenCalled();
  expect(screen.queryByText("Shell ended")).toBeNull();
  rendered();
  await screen.findByText("Shell ended");
  expect(f.close).toHaveBeenCalledWith("guest-pty");
});
