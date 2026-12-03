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
  osc: undefined as undefined | [number, (data: string) => boolean],
  oscDispose: vi.fn(),
  open: vi.fn(async (..._args: unknown[]) => ({ id: "guest-pty" })),
  sessions: vi.fn(async () => ({
    persistent: false,
    sessions: [] as string[],
  })),
  kill: vi.fn(async (_session: string) => ({ killed: true })),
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
    parser = {
      registerOscHandler(ident: number, fn: (data: string) => boolean) {
        f.osc = [ident, fn];
        return { dispose: f.oscDispose };
      },
    };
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
    computerTerminalSessions: f.sessions,
    killComputerTerminalSession: f.kill,
    readComputerTerminal: f.read,
    inputComputerTerminal: f.send,
    closeComputerTerminal: f.close,
  },
}));
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.clearAllMocks();
  f.sessions.mockResolvedValue({ persistent: false, sessions: [] });
  f.kill.mockResolvedValue({ killed: true });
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
  // The session tabs are shown in the header of the dialog that holds the terminal.
  const header = document.body.appendChild(document.createElement("header"));
  render(<ComputerTerminal tabsHost={header} />);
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
it("copies what tmux sends as OSC 52 to the clipboard, and ignores clipboard queries and a refused write", async () => {
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  f.read.mockImplementation(() => new Promise(() => {}));
  mount();
  await screen.findByText("Connected · managed computer");
  const [ident, handle] = f.osc ?? [0, () => false];
  expect(ident).toBe(52);
  expect(handle(`c;${btoa("copied")}`)).toBe(true);
  expect(handle("c;?")).toBe(true);
  expect(writeText.mock.calls).toEqual([["copied"]]);
  writeText.mockRejectedValueOnce(new Error("denied"));
  expect(handle(`c;${btoa("again")}`)).toBe(true);
  cleanup();
  expect(f.oscDispose).toHaveBeenCalledOnce();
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

it("keeps the plain shell, with no switcher, where sessions are not kept or cannot be asked for", async () => {
  f.read.mockImplementation(() => new Promise(() => {}));
  mount();
  await screen.findByText("Connected · managed computer");
  expect(f.open).toHaveBeenCalledExactlyOnceWith(80, 24);
  expect(screen.queryByRole("tablist")).toBeNull();
  cleanup();
  f.sessions.mockRejectedValue(
    new Error("This computer doesn't know the call"),
  );
  mount();
  await waitFor(() => expect(f.open).toHaveBeenCalledTimes(2));
  expect(f.open).toHaveBeenLastCalledWith(80, 24);
  expect(screen.queryByRole("tablist")).toBeNull();
});

const typedKeys = () =>
  (f.send.mock.calls as unknown as unknown[][]).map((call) => call[2]);

function persistentMount(sessions: string[]) {
  f.read.mockImplementation(() => new Promise(() => {}));
  f.sessions.mockResolvedValue({ persistent: true, sessions });
  mount();
}
const tabs = () =>
  screen
    .getAllByRole("tab")
    .map((tab) => [tab.textContent, tab.getAttribute("aria-selected")]);

it("opens main and lists the sessions that are kept, ", async () => {
  persistentMount(["shell-2", "main"]);
  await screen.findByRole("tablist", { name: "Terminal sessions" });
  expect(f.open).toHaveBeenCalledExactlyOnceWith(80, 24, "main");
  expect(tabs()).toEqual([
    ["main", "true"],
    ["shell-2", "false"],
  ]);
  // Only the chosen session or one that is not main can be ended.
  expect(screen.getByRole("button", { name: "End session main" })).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "End session shell-2" }),
  ).toBeTruthy();
});

it("opens the session a link names, selecting its pane with tmux's prefix, and uses the link up", async () => {
  window.history.replaceState(
    null,
    "",
    "/?dialog=computer&terminal=1&session=build&pane=%253",
  );
  persistentMount(["main", "build"]);
  await screen.findByRole("tablist");
  expect(f.open).toHaveBeenCalledExactlyOnceWith(80, 24, "build");
  expect(tabs()).toEqual([
    ["main", "false"],
    ["build", "true"],
  ]);
  await waitFor(() =>
    expect(typedKeys()).toContain("\u0002:select-pane -t %3\r"),
  );
  // Choosing main afterwards is not sent back to the link's session.
  fireEvent.click(screen.getByRole("tab", { name: "main" }));
  await waitFor(() => expect(f.open).toHaveBeenLastCalledWith(80, 24, "main"));
  window.history.replaceState(null, "", "/");
});

it("types tmux's attach into the plain shell when the computer keeps no sessions", async () => {
  window.history.replaceState(
    null,
    "",
    "/?dialog=computer&terminal=1&session=build",
  );
  f.read.mockImplementation(() => new Promise(() => {}));
  mount();
  await screen.findByText("Connected · managed computer");
  expect(f.open).toHaveBeenCalledExactlyOnceWith(80, 24);
  await waitFor(() =>
    expect(typedKeys()).toContain("tmux -L pimos attach -t build\r"),
  );
  window.history.replaceState(null, "", "/");
});

it("detaches the view and attaches another when a session is chosen, and does not end the one left", async () => {
  persistentMount(["main", "build"]);
  await screen.findByRole("tablist");
  fireEvent.click(screen.getByRole("tab", { name: "build" }));
  await waitFor(() => expect(f.open).toHaveBeenLastCalledWith(80, 24, "build"));
  expect(f.close).toHaveBeenCalledWith("guest-pty");
  expect(f.kill).not.toHaveBeenCalled();
  expect(tabs()).toEqual([
    ["main", "false"],
    ["build", "true"],
  ]);
  expect(screen.queryByRole("button", { name: "End session main" })).toBeNull();
});

it("opens a new session under the first free name", async () => {
  persistentMount(["main", "shell-2"]);
  await screen.findByRole("tablist");
  fireEvent.click(screen.getByRole("button", { name: "New session" }));
  await waitFor(() =>
    expect(f.open).toHaveBeenLastCalledWith(80, 24, "shell-3"),
  );
  expect(tabs().map(([name]) => name)).toEqual(["main", "shell-2", "shell-3"]);
});

it("ends a session on request, returning to main when it was the one open", async () => {
  persistentMount(["main", "build"]);
  await screen.findByRole("tablist");
  // What the computer lists from then on.
  f.kill.mockImplementation(async () => {
    f.sessions.mockResolvedValue({ persistent: true, sessions: ["main"] });
    return { killed: true };
  });
  fireEvent.click(screen.getByRole("button", { name: "End session build" }));
  await waitFor(() => expect(f.kill).toHaveBeenCalledExactlyOnceWith("build"));
  expect(tabs()).toEqual([["main", "true"]]);
  expect(f.open).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("tab", { name: "main" }));
  fireEvent.click(screen.getByRole("button", { name: "New session" }));
  await waitFor(() =>
    expect(f.open).toHaveBeenLastCalledWith(80, 24, "shell-2"),
  );
  fireEvent.click(screen.getByRole("button", { name: "End session shell-2" }));
  await waitFor(() => expect(f.kill).toHaveBeenLastCalledWith("shell-2"));
  await waitFor(() => expect(f.open).toHaveBeenLastCalledWith(80, 24, "main"));
  expect(tabs()).toEqual([["main", "true"]]);
});

it("keeps the session and says why when it cannot be ended", async () => {
  persistentMount(["main", "build"]);
  await screen.findByRole("tablist");
  f.kill.mockRejectedValueOnce(new Error("tmux is busy"));
  fireEvent.click(screen.getByRole("button", { name: "End session build" }));
  await screen.findByText("tmux is busy");
  expect(tabs().map(([name]) => name)).toEqual(["main", "build"]);
});
