// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ConflictBanner, FileView } from "~/components/file-view";
import { type FileClient, FileSession } from "~/lib/file-session";
import { MAX_EDITABLE_BYTES, MAX_VIEWABLE_BYTES } from "~/lib/file-text";
import { FileConflictError } from "~/lib/pim-api";
import { computerQuery, filesQuery } from "~/lib/queries";
import { useFileSession } from "~/lib/use-file-session";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: React.ReactNode }) => (
    <a href="/">{children}</a>
  ),
}));
// A plain textarea stands in for CodeMirror, which needs a real layout engine.
vi.mock("~/components/file-editor", () => ({
  default: ({ session }: { session: FileSession }) => (
    <textarea
      aria-label="source"
      defaultValue={session.text}
      onChange={(event) => session.edit(event.target.value)}
    />
  ),
}));

const read = vi.fn();
vi.mock("~/lib/pim-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/pim-api")>()),
  readFile: (...args: unknown[]) => read(...args),
}));

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  read.mockReset();
  vi.unstubAllGlobals();
});

const bytes = (size: number, fill = 65) => new Uint8Array(size).fill(fill);

/** The hooks that open a file read the query client, as the app provides it. */
const withQueries = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    {children}
  </QueryClientProvider>
);

it("opens up to 1 MiB for editing, up to 5 MiB read-only, and refuses larger or binary files", async () => {
  const phases: Record<string, string> = {};
  for (const [label, file] of [
    ["editable", bytes(MAX_EDITABLE_BYTES)],
    ["readonly", bytes(MAX_EDITABLE_BYTES + 1)],
    ["edge", bytes(MAX_VIEWABLE_BYTES)],
    ["huge", bytes(MAX_VIEWABLE_BYTES + 1)],
    ["binary", new Uint8Array([1, 0, 2])],
  ] as const) {
    read.mockResolvedValueOnce({ bytes: file, sha256: "h" });
    const { result, unmount } = renderHook(
      () => useFileSession("/workspace/x", true),
      { wrapper: withQueries },
    );
    await waitFor(() => expect(result.current.load.phase).not.toBe("loading"));
    phases[label] =
      result.current.load.phase === "ready"
        ? result.current.state.status
        : result.current.load.phase;
    unmount();
  }
  expect(phases).toEqual({
    editable: "clean",
    readonly: "readonly",
    edge: "readonly",
    huge: "refused",
    binary: "refused",
  });
});

it("leaves no timers running after the tab unmounts, and saves what is pending", async () => {
  vi.useFakeTimers();
  read.mockResolvedValueOnce({ bytes: bytes(3), sha256: "h" });
  const { result, unmount } = renderHook(
    () => useFileSession("/workspace/x", true),
    { wrapper: withQueries },
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  const load = result.current.load;
  if (load.phase !== "ready") throw new Error("not ready");
  const put = vi.fn(() => new Promise<never>(() => {}));
  vi.stubGlobal("fetch", put);
  load.session.edit("changed");
  unmount();
  expect(vi.getTimerCount()).toBe(0);
  expect(put).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("resolves a conflict through its two buttons with the right requests", async () => {
  const conflict = new FileConflictError("hash_mismatch", "d", 1, 1);
  const client: FileClient = {
    readFile: vi.fn(async () => ({
      bytes: new TextEncoder().encode("disk"),
      sha256: "d",
    })),
    writeFile: vi
      .fn()
      .mockRejectedValueOnce(conflict)
      .mockResolvedValue({ path: "p", sha256: "n", size: 1, mtime: 1 }),
  };
  const session = new FileSession("/workspace/a.txt", client);
  session.open({ bytes: new TextEncoder().encode("one"), sha256: "h0" }, false);
  session.edit("mine");
  await session.flush();
  render(<ConflictBanner session={session} />);
  fireEvent.click(screen.getByRole("button", { name: "Overwrite with mine" }));
  await waitFor(() => expect(session.getState().status).toBe("saved"));
  expect(client.writeFile).toHaveBeenLastCalledWith(
    "/workspace/a.txt",
    "mine",
    { ifMatch: "d" },
  );

  const again = new FileSession("/workspace/a.txt", client);
  again.open({ bytes: new TextEncoder().encode("one"), sha256: "h0" }, false);
  (client.writeFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
    conflict,
  );
  again.edit("mine");
  await again.flush();
  cleanup();
  render(<ConflictBanner session={again} />);
  fireEvent.click(
    screen.getByRole("button", { name: "Reload from disk (discard my edits)" }),
  );
  await waitFor(() => expect(again.getState().status).toBe("clean"));
  expect(again.text).toBe("disk");
  void act;
});

it("opens markdown rendered, and keeps the unsaved buffer when toggling to the editor and back", async () => {
  // The edit autosaves; answer the PUT instead of reaching for a real server.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        path: "/workspace/n.md",
        sha256: "n",
        size: 10,
        mtime: 1,
      }),
    ),
  );
  read.mockResolvedValue({
    bytes: new TextEncoder().encode("# Title\n"),
    sha256: "h",
  });
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  client.setQueryData(filesQuery("/workspace").queryKey, {
    path: "/workspace",
    entries: [
      {
        name: "n.md",
        path: "/workspace/n.md",
        type: "file",
        size: 8,
        updatedAt: "",
      },
    ],
  });
  render(
    <QueryClientProvider client={client}>
      <FileView path="/workspace/n.md" />
    </QueryClientProvider>,
  );
  expect((await screen.findByRole("heading", { name: "Title" })).tagName).toBe(
    "H1",
  );
  expect(screen.queryByLabelText("source")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  const source = await screen.findByLabelText("source");
  fireEvent.change(source, { target: { value: "# Changed\n" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  expect(
    (await screen.findByRole("heading", { name: "Changed" })).tagName,
  ).toBe("H1");
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  expect(
    ((await screen.findByLabelText("source")) as HTMLTextAreaElement).value,
  ).toBe("# Changed\n");
});

it("shows why a save failed when the status is hovered", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json(
        { error: "If-Match must be one file hash" },
        { status: 400 },
      ),
    ),
  );
  read.mockResolvedValue({ bytes: new TextEncoder().encode("x"), sha256: "h" });
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  client.setQueryData(filesQuery("/workspace").queryKey, {
    path: "/workspace",
    entries: [
      {
        name: "a.cu",
        path: "/workspace/a.cu",
        type: "file",
        size: 1,
        updatedAt: "",
      },
    ],
  });
  render(
    <QueryClientProvider client={client}>
      <FileView path="/workspace/a.cu" />
    </QueryClientProvider>,
  );
  fireEvent.change(await screen.findByLabelText("source"), {
    target: { value: "y" },
  });
  const status = await screen.findByText(
    "Couldn't save",
    {},
    { timeout: 5000 },
  );
  expect(status.getAttribute("title")).toBeTruthy();
  expect(status.getAttribute("title")).toContain("If-Match");
});

it("opens a Pim file where no computer is connected, and asks for no computer", async () => {
  read.mockResolvedValue({
    bytes: new TextEncoder().encode("# Title\n"),
    sha256: "h",
  });
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  // No computer at all: the file view does not look at one, so there is nothing to gate on.
  client.setQueryData(computerQuery().queryKey, {
    state: "none",
    managed: false,
    pairedAt: null,
    computer: null,
    error: null,
  });
  client.setQueryData(filesQuery("/workspace/demos").queryKey, {
    path: "/workspace/demos",
    entries: [
      {
        name: "openui-demo.openui",
        path: "/workspace/demos/openui-demo.openui",
        type: "file",
        size: 8,
        updatedAt: "",
      },
    ],
  });
  render(
    <QueryClientProvider client={client}>
      <FileView path="/workspace/demos/openui-demo.openui" />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("button", { name: "Preview" })).toBeTruthy();
  expect(screen.queryByText("This file isn't there anymore.")).toBeNull();
  expect(screen.queryByRole("link", { name: "Connect a computer" })).toBeNull();
});

it("a file Pim does not have is missing, and a listing that fails says why instead of calling it missing", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  client.setQueryData(filesQuery("/workspace").queryKey, {
    path: "/workspace",
    entries: [],
  });
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <FileView path="/workspace/n.md" />
    </QueryClientProvider>,
  );
  expect(
    await screen.findByText("This file isn't there anymore."),
  ).toBeTruthy();
  expect(read).not.toHaveBeenCalled();
  unmount();

  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json(
        { error: "scandir exploded somewhere else" },
        { status: 500 },
      ),
    ),
  );
  const failing = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={failing}>
      <FileView path="/workspace/n.md" />
    </QueryClientProvider>,
  );
  expect(
    await screen.findByText("scandir exploded somewhere else"),
  ).toBeTruthy();
  expect(screen.queryByText("This file isn't there anymore.")).toBeNull();
});

it("zooms the code editor from the header, remembers it, and shows the controls for markdown only while editing", async () => {
  const items = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  });
  read.mockResolvedValue({ bytes: new TextEncoder().encode("x"), sha256: "h" });
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  const file = (name: string) => ({
    name,
    path: `/workspace/${name}`,
    type: "file" as const,
    size: 1,
    updatedAt: "",
  });
  client.setQueryData(filesQuery("/workspace").queryKey, {
    path: "/workspace",
    entries: [file("a.cu"), file("n.md")],
  });
  const view = (path: string) => (
    <QueryClientProvider client={client}>
      <FileView path={path} />
    </QueryClientProvider>
  );
  const { unmount } = render(view("/workspace/a.cu"));
  await screen.findByLabelText("source");
  expect(screen.getByText("13px")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  expect(localStorage.getItem("pim-editor-font-size")).toBe("14");
  fireEvent.click(screen.getByText("14px"));
  expect(screen.getByText("13px")).toBeTruthy();
  expect(localStorage.getItem("pim-editor-font-size")).toBeNull();
  for (let i = 0; i < 5; i++) {
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
  }
  expect(screen.getByText("10px")).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: "Zoom out" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  for (let i = 0; i < 20; i++) {
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  }
  expect(screen.getByText("24px")).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: "Zoom in" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  unmount();

  render(view("/workspace/n.md"));
  await screen.findByText("x");
  expect(screen.queryByRole("button", { name: "Zoom in" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  await screen.findByLabelText("source");
  expect(screen.getByText("24px")).toBeTruthy();
});
