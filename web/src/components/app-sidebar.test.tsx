// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppSidebar } from "~/components/app-sidebar";
import { pim, type Session } from "~/lib/pim-api";
import {
  accountQuery,
  agentsQuery,
  approvalsQuery,
  computerQuery,
  extensionsQuery,
  profileQuery,
  projectsQuery,
  sessionsQuery,
} from "~/lib/queries";

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const now = Date.now();
const ago = (minutes: number) => now - minutes * 60_000;

const chat = (id: string, overrides: Partial<Session> = {}): Session => ({
  id,
  title: id,
  createdAt: 1,
  updatedAt: now,
  busy: false,
  responseAt: null,
  unread: false,
  agent: { id: "majordomo", name: "Pim" },
  ...overrides,
});

const approval = (id: string, session: string) => ({
  id,
  status: "pending",
  session,
  summary: "Send an email",
});

function setup({
  sessions = [] as Session[],
  approvals = [] as unknown[],
  computer = { state: "offline", managed: false, computer: null } as unknown,
  at = "/",
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionsQuery().queryKey, sessions);
  client.setQueryData(approvalsQuery().queryKey, approvals as never);
  client.setQueryData(agentsQuery().queryKey, []);
  client.setQueryData(projectsQuery().queryKey, [
    { id: "p", name: "Research", parentId: null },
  ]);
  client.setQueryData(extensionsQuery().queryKey, {} as never);
  client.setQueryData(computerQuery().queryKey, computer as never);
  client.setQueryData(accountQuery().queryKey, {
    username: "ada",
    role: "admin",
    alone: false,
  } as never);
  client.setQueryData(profileQuery().queryKey, {
    username: "ada",
    displayName: "Ada",
    bio: null,
  });
  client.setQueryData(["coding", "threads"], []);
  const toggle = vi.fn();
  const root = createRootRoute({
    component: () => <AppSidebar onToggleCollapse={toggle} />,
  });
  const router = createRouter({
    routeTree: root.addChildren(
      ["/", "/chat/$sessionId"].map((path) =>
        createRoute({ getParentRoute: () => root, path }),
      ),
    ),
    history: createMemoryHistory({ initialEntries: [at] }),
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, toggle };
}

const chatLinks = () =>
  within(screen.getByRole("navigation", { name: "Chats" }))
    .getAllByRole("link")
    .map((link) => link.textContent);

it("is the only navigation column, with no icon rail and no Skills, Triggers or Apps", async () => {
  setup({ sessions: [chat("a")] });
  await screen.findByRole("button", { name: "Search chats" });
  expect(screen.queryByRole("navigation", { name: "Navigation" })).toBeNull();
  for (const name of ["Skills", "Triggers", "Apps", "Notifications panel"]) {
    expect(screen.queryByRole("link", { name })).toBeNull();
  }
  // Agents and Settings moved into the profile menu.
  expect(screen.queryByRole("link", { name: "Agents" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Settings" })).toBeNull();
});

it("has no search field or New chat row, only icons beside a Chats title", async () => {
  setup({ sessions: [chat("a")] });
  const title = await screen.findByRole("heading", { name: "Chats" });
  expect(screen.queryByRole("textbox", { name: "Search chats" })).toBeNull();
  expect(screen.queryByText("Conversations")).toBeNull();
  const header = title.parentElement as HTMLElement;
  expect(
    within(header)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label") ?? button.textContent),
  ).toEqual(["Chats", "New chat"]);
  // Search and Notifications sit in the top row, before the collapse control.
  const top = screen.getByRole("button", { name: "Search chats" })
    .parentElement as HTMLElement;
  expect(
    within(top)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label")),
  ).toEqual(["Search chats", "Notifications", "Hide or show the sidebar"]);
  // New chat is an icon: no button shows its name as text.
  expect(screen.queryByText("New chat")).toBeNull();
});

it("collapses the Chats list to its title, remembers it, and opens it again for a search", async () => {
  setup({ sessions: [chat("apples")] });
  const toggle = await screen.findByRole("button", { name: "Chats" });
  const nav = screen.getByRole("navigation", { name: "Chats", hidden: true });
  expect(toggle.getAttribute("aria-controls")).toBe(nav.id);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(nav.hidden).toBe(true);
  expect(screen.queryByRole("link", { name: "apples" })).toBeNull();
  expect(screen.getByRole("button", { name: "New chat" })).toBeTruthy();
  expect(localStorage.getItem("pim-sidebar-sections-collapsed")).toBe(
    '["chats"]',
  );
  // Searching shows the matches without forgetting the choice.
  fireEvent.click(screen.getByRole("button", { name: "Search chats" }));
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(nav.hidden).toBe(false);
  fireEvent.keyDown(await screen.findByRole("textbox"), { key: "Escape" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
});

it("starts with Chats collapsed when it was left that way, and shows what waits on its title", async () => {
  localStorage.setItem("pim-sidebar-sections-collapsed", '["chats"]');
  setup({
    sessions: [
      chat("quiet"),
      chat("unread", { unread: true }),
      // A folder's chat is the Folders title's to show, not Chats'.
      chat("filed", { projectId: "p", unread: true }),
    ],
  });
  const toggle = await screen.findByRole("button", { name: /^Chats/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(
    within(toggle).getByRole("img", { name: "Unread response" }),
  ).toBeTruthy();
  cleanup();
  setup({
    sessions: [chat("unread", { unread: true }), chat("ask")],
    approvals: [approval("1", "ask")],
  });
  expect(
    within(await screen.findByRole("button", { name: /^Chats/ })).getByRole(
      "img",
      { name: "Waiting for your approval" },
    ),
  ).toBeTruthy();
});

it("splits the height between Folders and Chats with a handle that keyboard and double click move, and drops it while either is collapsed", async () => {
  // 600px for the two lists, so a split has bounds to be kept within.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    height: 600,
    top: 0,
  } as DOMRect);
  localStorage.setItem("pim-sidebar-split", "0.4");
  setup({ sessions: [chat("apples")] });
  const handle = await screen.findByRole("separator", {
    name: "Resize Folders and Chats",
  });
  expect(handle.getAttribute("aria-orientation")).toBe("horizontal");
  expect(handle.getAttribute("aria-valuenow")).toBe("60");
  expect(handle.tabIndex).toBe(0);
  // The line moves up, so Chats gets more and Folders keeps the rest as a ratio.
  fireEvent.keyDown(handle, { key: "ArrowUp" });
  expect(localStorage.getItem("pim-sidebar-split")).toBe("0.36");
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  expect(localStorage.getItem("pim-sidebar-split")).toBe("0.44");
  // Neither list goes below its minimum height (72 of 600px).
  fireEvent.keyDown(handle, { key: "End" });
  expect(localStorage.getItem("pim-sidebar-split")).toBe("0.12");
  fireEvent.keyDown(handle, { key: "Home" });
  expect(localStorage.getItem("pim-sidebar-split")).toBe("0.88");
  fireEvent.doubleClick(handle);
  expect(localStorage.getItem("pim-sidebar-split")).toBeNull();

  for (const section of ["Chats", "Folders"]) {
    const toggle = screen.getByRole("button", { name: section });
    fireEvent.click(toggle);
    expect(screen.queryByRole("separator")).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByRole("separator")).toBeTruthy();
  }
});

it("New chat opens the New chat dialog", async () => {
  const { router } = setup();
  fireEvent.click(await screen.findByRole("button", { name: "New chat" }));
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ dialog: "new-chat" }),
  );
});

it("shows a task's chat with its temporary agent's neutral tile, though that agent is in no list", async () => {
  setup({
    sessions: [
      chat("prices", {
        agent: { id: "temporary", name: "Runner", temporary: true },
        startedBy: {
          session: "a",
          agent: { id: "temporary", name: "Scout", temporary: true },
          task: "Fetch the prices",
          state: "working",
        },
      }),
    ],
  });
  const link = await screen.findByRole("link", { name: /prices/ });
  const tiles = within(link).getAllByRole("img", { name: "Temporary agent" });
  expect(tiles[0]?.textContent).toBe("R");
  // The agent that started it marks the corner.
  expect(
    within(link).getByRole("img", { name: "Started by Scout" }),
  ).toBeTruthy();
});

it("expands an inline search that filters chats, and Escape closes and clears it", async () => {
  setup({ sessions: [chat("apples", { updatedAt: ago(5) }), chat("pears")] });
  await screen.findByText("apples");
  const toggle = screen.getByRole("button", { name: "Search chats" });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(toggle);
  const input = await screen.findByRole("textbox", { name: "Search chats" });
  expect(document.activeElement).toBe(input);
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  fireEvent.change(input, { target: { value: "pea" } });
  expect(chatLinks()).toEqual(["pears"]);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "Search chats" })).toBeNull();
  expect(chatLinks()).toEqual(["pears", "apples"]);
});

it("closes the search with its close button", async () => {
  setup({ sessions: [chat("apples"), chat("pears")] });
  fireEvent.click(await screen.findByRole("button", { name: "Search chats" }));
  fireEvent.change(await screen.findByRole("textbox"), {
    target: { value: "zzz" },
  });
  expect(screen.getByText("No chats match your search.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close search" }));
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(chatLinks()).toHaveLength(2);
});

it("filters chats to those needing you, approvals first and then unread, newest first", async () => {
  setup({
    sessions: [
      chat("plain", { updatedAt: ago(1) }),
      chat("unread new", { unread: true, updatedAt: ago(2) }),
      chat("unread old", { unread: true, updatedAt: ago(30) }),
      chat("approval old", { updatedAt: ago(60) }),
      chat("approval new", { unread: true, updatedAt: ago(10) }),
      chat("done unread", { unread: true, done: true }),
    ],
    approvals: [approval("1", "approval old"), approval("2", "approval new")],
  });
  const bell = await screen.findByRole("button", { name: /^Notifications/ });
  // Something waits: a dot, and the count for screen readers.
  expect(bell.getAttribute("aria-label")).toBe("Notifications (4)");
  expect(within(bell).getByTestId("dot")).toBeTruthy();
  expect(bell.getAttribute("aria-pressed")).toBe("false");
  expect(chatLinks()).toContain("plain");

  fireEvent.click(bell);
  await waitFor(() => expect(bell.getAttribute("aria-pressed")).toBe("true"));
  expect(chatLinks()).toEqual([
    "approval new",
    "approval old",
    "unread new",
    "unread old",
  ]);

  fireEvent.click(bell);
  await waitFor(() => expect(bell.getAttribute("aria-pressed")).toBe("false"));
  expect(chatLinks()).toContain("plain");
});

it("folds Done chats under a Done section that opens on request, and marks none of them unread", async () => {
  setup({
    sessions: [
      chat("active", { updatedAt: ago(1) }),
      chat("shelved", { done: true, unread: true, updatedAt: ago(2) }),
    ],
  });
  await screen.findByText("active");
  expect(chatLinks()).toEqual(["active"]);
  const section = screen.getByRole("region", { name: "Done" });
  const header = within(section).getByRole("button", { name: /Done/ });
  expect(header.getAttribute("aria-expanded")).toBe("false");
  expect(header.textContent).toContain("1");
  fireEvent.click(header);
  expect(chatLinks()).toEqual(["active", "shelved"]);
  // Done, so nothing about it needs you, however its reply was left.
  expect(within(section).queryByLabelText("Unread response")).toBeNull();
});

it("marks a chat Done from its menu, and a Done chat is reopened from its", async () => {
  const done = vi
    .spyOn(pim, "markSessionDone")
    .mockResolvedValue({} as Session);
  const reopen = vi
    .spyOn(pim, "reopenSession")
    .mockResolvedValue({} as Session);
  setup({
    sessions: [chat("active"), chat("shelved", { done: true })],
  });
  await screen.findByText("active");
  const menuOf = async (title: string) => {
    const row = screen.getByText(title).closest("li") as HTMLElement;
    fireEvent.pointerDown(
      within(row).getByRole("button", { name: "Chat options" }),
      { button: 0, ctrlKey: false },
    );
  };
  await menuOf("active");
  expect(screen.queryByRole("menuitem", { name: "Reopen" })).toBeNull();
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Mark as done" }),
  );
  await waitFor(() => expect(done).toHaveBeenCalledWith("active"));
  fireEvent.click(
    within(screen.getByRole("region", { name: "Done" })).getByRole("button", {
      name: /Done/,
    }),
  );
  await menuOf("shelved");
  expect(screen.queryByRole("menuitem", { name: "Mark as done" })).toBeNull();
  fireEvent.click(await screen.findByRole("menuitem", { name: "Reopen" }));
  await waitFor(() => expect(reopen).toHaveBeenCalledWith("shelved"));
});

it("says so when no chat needs you, and shows no dot", async () => {
  setup({ sessions: [chat("plain")], at: "/?panel=notifications" });
  const bell = await screen.findByRole("button", { name: "Notifications" });
  expect(bell.getAttribute("aria-pressed")).toBe("true");
  expect(within(bell).queryByTestId("dot")).toBeNull();
  expect(screen.getByText("No chats are waiting for you.")).toBeTruthy();
  expect(screen.queryByText("plain")).toBeNull();
});

it("keeps Folders in a section of their own, outside the Chats list", async () => {
  setup({
    sessions: [chat("in project", { projectId: "p" }), chat("loose")],
  });
  const folders = await screen.findByRole("region", { name: "Folders" });
  const chats = screen.getByRole("navigation", { name: "Chats" });
  expect(folders.contains(chats)).toBe(false);
  expect(chats.contains(folders)).toBe(false);
  expect(within(folders).getByText("in project")).toBeTruthy();
  expect(within(chats).getByText("loose")).toBeTruthy();
  expect(within(chats).queryByText("in project")).toBeNull();
  expect(within(chats).queryByText("Research")).toBeNull();
  // Its own scroll, and an icon button to add one.
  expect(folders.querySelector(".overflow-y-auto")).toBeTruthy();
  expect(
    within(folders)
      .getByRole("button", { name: "New folder" })
      .getAttribute("title"),
  ).toBe("New folder");
  expect(within(folders).queryByText("New folder")).toBeNull();
});

it("opens the profile menu upward with Agents and Settings, and closes on Escape", async () => {
  const { router } = setup();
  const profile = await screen.findByRole("button", { name: "Profile" });
  expect(screen.queryByRole("link", { name: "Agents" })).toBeNull();
  fireEvent.click(profile);
  const agents = await screen.findByRole("link", { name: "Agents" });
  expect(screen.getByRole("link", { name: "Settings" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Discover" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Sharing" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  expect(
    document.querySelector("[data-side='top'][data-state='open']"),
  ).toBeTruthy();

  fireEvent.keyDown(agents, { key: "Escape" });
  await waitFor(() =>
    expect(screen.queryByRole("link", { name: "Agents" })).toBeNull(),
  );

  fireEvent.click(profile);
  fireEvent.click(await screen.findByRole("link", { name: "Settings" }));
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ dialog: "settings" }),
  );
  await waitFor(() =>
    expect(screen.queryByRole("link", { name: "Settings" })).toBeNull(),
  );
});

it("lists Connectors always, and the Shell and Computer only where the computer has them", async () => {
  const { router } = setup();
  const connectors = await screen.findByRole("link", { name: "Connectors" });
  expect(screen.queryByRole("link", { name: "Terminal" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Computer" })).toBeNull();
  expect(connectors.getAttribute("aria-current")).toBeNull();
  fireEvent.click(connectors);
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ dialog: "apps" }),
  );
  // The open dialog's icon is the active one.
  await waitFor(() =>
    expect(
      screen
        .getByRole("link", { name: "Connectors" })
        .getAttribute("aria-current"),
    ).toBe("page"),
  );
});

it("shows the Shell for an online computer and the Computer when it has a desktop", async () => {
  setup({
    computer: {
      state: "online",
      managed: true,
      computer: { screen: true, hostname: "box" },
    },
    at: "/?dialog=terminal",
  });
  const shell = await screen.findByRole("link", { name: "Terminal" });
  expect(shell.getAttribute("aria-current")).toBe("page");
  expect(
    screen.getByRole("link", { name: "Computer" }).getAttribute("aria-current"),
  ).toBeNull();
});

it("hides the sidebar from a control at its top beside Pim's mark", async () => {
  const { toggle } = setup();
  fireEvent.click(
    await screen.findByRole("button", { name: "Hide or show the sidebar" }),
  );
  expect(toggle).toHaveBeenCalledOnce();
});
