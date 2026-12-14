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
import { useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppSidebar, ChatsPanel } from "~/components/app-sidebar";
import { pim, type Session } from "~/lib/pim-api";
import {
  accountQuery,
  agentsQuery,
  appDirectoryQuery,
  approvalsQuery,
  appsQuery,
  computerQuery,
  extensionsQuery,
  profileQuery,
  sessionsQuery,
} from "~/lib/queries";

// The terminal's own tests cover the PTY; here only whether it stays mounted matters.
const terminal = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }));
vi.mock("~/components/computer-terminal", () => ({
  ComputerTerminal: () => {
    useEffect(() => {
      terminal.mounts++;
      return () => {
        terminal.unmounts++;
      };
    }, []);
    return <div>Interactive guest PTY</div>;
  },
}));

beforeEach(() => {
  terminal.mounts = 0;
  terminal.unmounts = 0;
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
  apps = [] as unknown[],
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionsQuery().queryKey, sessions);
  client.setQueryData(approvalsQuery().queryKey, approvals as never);
  client.setQueryData(agentsQuery().queryKey, []);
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
  client.setQueryData(appsQuery().queryKey, apps as never);
  client.setQueryData(appDirectoryQuery().queryKey, []);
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
});

it("has Agents and Settings in the footer's icons, which open their dialogs", async () => {
  const { router } = setup();
  const footer = (await screen.findByRole("button", { name: "Profile" }))
    .parentElement as HTMLElement;
  expect(
    within(footer)
      .getAllByRole("link")
      .map((link) => link.getAttribute("aria-label")),
  ).toEqual(["Agents", "Connectors", "Settings"]);
  fireEvent.click(within(footer).getByRole("link", { name: "Agents" }));
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ dialog: "agents" }),
  );
  fireEvent.click(within(footer).getByRole("link", { name: "Settings" }));
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ dialog: "settings" }),
  );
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
  ).toEqual([
    "Search chats",
    "Tags",
    "Notifications",
    "Hide or show the sidebar",
  ]);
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
  // An empty search field leaves the list as it was; typing shows the matches without forgetting the choice.
  fireEvent.click(screen.getByRole("button", { name: "Search chats" }));
  const input = await screen.findByRole("textbox");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.change(input, { target: { value: "app" } });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(nav.hidden).toBe(false);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
});

it("starts with Chats collapsed when it was left that way, and shows what waits on its title", async () => {
  localStorage.setItem("pim-sidebar-sections-collapsed", '["chats"]');
  setup({
    sessions: [
      chat("quiet"),
      chat("unread", { unread: true }),
      chat("tagged", { tags: ["Research"], unread: true }),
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

/** The sections' heights as the DOM would report them: 300px each, so two of them share 600px. */
function sectionsAre600Together() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      return {
        height: this.hasAttribute("data-section") ? 300 : 600,
        top: 0,
      } as DOMRect;
    },
  );
}
const weights = () =>
  JSON.parse(localStorage.getItem("pim-sidebar-weights") ?? "null");

it("splits the height between Chats and a docked section, and drops the handle when collapsed", async () => {
  sectionsAre600Together();
  localStorage.setItem("pim-sidebar-sections-order", '["connectors","chats"]');
  localStorage.setItem("pim-sidebar-weights", '{"connectors":0.4,"chats":0.6}');
  setup({ sessions: [chat("apples")] });
  const handle = await screen.findByRole("separator", {
    name: "Resize Connectors and Chats",
  });
  expect(handle.getAttribute("aria-orientation")).toBe("horizontal");
  expect(handle.getAttribute("aria-valuenow")).toBe("60");
  expect(handle.tabIndex).toBe(0);
  fireEvent.keyDown(handle, { key: "ArrowUp" });
  expect(weights()).toEqual({ connectors: 0.36, chats: 0.64 });
  fireEvent.doubleClick(handle);
  expect(localStorage.getItem("pim-sidebar-weights")).toBeNull();

  const toggle = screen.getByRole("button", { name: "Chats" });
  fireEvent.click(toggle);
  expect(screen.queryByRole("separator")).toBeNull();
  fireEvent.click(toggle);
  expect(screen.getByRole("separator")).toBeTruthy();
});

it("puts the search field above the chats list, in the sidebar and in a drawer's list", async () => {
  setup({ sessions: [chat("apples")] });
  fireEvent.click(await screen.findByRole("button", { name: "Search chats" }));
  const input = await screen.findByRole("textbox", { name: "Search chats" });
  const before = (a: Node, b: Node) =>
    Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  expect(before(input, screen.getByRole("navigation", { name: "Chats" }))).toBe(
    true,
  );
  cleanup();

  // Without a header above it, the list has its own Search button.
  const client = new QueryClient();
  client.setQueryData(sessionsQuery().queryKey, [chat("apples")]);
  client.setQueryData(["coding", "threads"], []);
  const root = createRootRoute({
    component: () => <ChatsPanel awaitingApproval={new Set()} />,
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider
        router={createRouter({
          routeTree: root.addChildren([
            createRoute({ getParentRoute: () => root, path: "/" }),
          ]),
          history: createMemoryHistory({ initialEntries: ["/"] }),
        })}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Search chats" }));
  const drawerInput = await screen.findByRole("textbox", {
    name: "Search chats",
  });
  expect(
    before(drawerInput, screen.getByRole("navigation", { name: "Chats" })),
  ).toBe(true);
  fireEvent.keyDown(drawerInput, { key: "Escape" });
  expect(screen.queryByRole("textbox")).toBeNull();
});

/** What a drag carries, as the browser gives it to the drop target's events. */
const drag = (data: Record<string, string> = {}) => ({
  dataTransfer: {
    types: Object.keys(data),
    clearData: () => {},
    getData: (type: string) => data[type] ?? "",
    setData: (type: string, value: string) => {
      data[type] = value;
    },
  },
});
const NONE = "0 0 auto";
const CHAT = "application/x-pim-chat";
const SECTION = "application/x-pim-sidebar-section";
const lit = (element: HTMLElement) =>
  element.className.includes("ring-primary");

it("adds a tag when a chat is dropped onto a tag branch in Tags view", async () => {
  const setTags = vi
    .spyOn(pim, "setSessionTags")
    .mockResolvedValue({ id: "loose", tags: ["MS/AI"] });
  setup({
    sessions: [chat("loose"), chat("existing", { tags: ["MS/AI"] })],
    at: "/?panel=tags",
  });
  const aiButton = await screen.findByRole("button", { name: /^AI/ });
  const branch = aiButton.closest("li") as HTMLElement;
  fireEvent.dragOver(branch, drag({ [CHAT]: "loose" }));
  fireEvent.drop(branch, drag({ [CHAT]: "loose" }));
  await waitFor(() => expect(setTags).toHaveBeenCalledWith("loose", ["MS/AI"]));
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

it("shows all chats by recency in Chats view, and toggles a simulated nested tag tree with the Tags button", async () => {
  setup({
    sessions: [
      chat("in ai", { tags: ["MS/AI", "Pim"], updatedAt: ago(1) }),
      chat("in hpml", { tags: ["MS/HPML"], updatedAt: ago(2) }),
      chat("loose", { updatedAt: ago(3) }),
    ],
  });
  // Default Chats view lists every chat by recency, including tagged ones.
  const chatsNav = await screen.findByRole("navigation", { name: "Chats" });
  expect(within(chatsNav).getByText("in ai")).toBeTruthy();
  expect(within(chatsNav).getByText("loose")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Folders" })).toBeNull();

  // Toggle Tags view: simulated nested tree over all tagged chats.
  const tagBtn = screen.getByRole("button", { name: "Tags" });
  expect(tagBtn.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(tagBtn);
  const tagsList = await screen.findByRole("list", { name: "Tags" });
  expect(tagBtn.getAttribute("aria-pressed")).toBe("true");
  expect(within(tagsList).getByText("MS")).toBeTruthy();
  expect(within(tagsList).getByText("AI")).toBeTruthy();
  expect(within(tagsList).getByText("HPML")).toBeTruthy();
  expect(within(tagsList).getByText("Pim")).toBeTruthy();
  // Multi-tagged chat appears under both MS/AI and Pim.
  expect(within(tagsList).getAllByText("in ai")).toHaveLength(2);
  expect(within(tagsList).queryByText("loose")).toBeNull();

  // Clicking Tags again returns to Chats recency view.
  fireEvent.click(tagBtn);
  await waitFor(() =>
    expect(screen.queryByRole("list", { name: "Tags" })).toBeNull(),
  );
  expect(screen.getByText("loose")).toBeTruthy();
});

it("opens the profile menu upward with Discover, Sharing, Edit profile and Sign out, and closes on Escape", async () => {
  setup();
  const profile = await screen.findByRole("button", { name: "Profile" });
  expect(screen.queryByRole("link", { name: "Discover" })).toBeNull();
  fireEvent.click(profile);
  const discover = await screen.findByRole("link", { name: "Discover" });
  expect(screen.getByRole("link", { name: "Sharing" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Edit profile" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  // Agents and Settings are the footer's icons now, not menu rows.
  const menu = screen.getByRole("navigation", { name: "Profile" });
  expect(within(menu).queryByRole("link", { name: "Agents" })).toBeNull();
  expect(within(menu).queryByRole("link", { name: "Settings" })).toBeNull();
  expect(
    document.querySelector("[data-side='top'][data-state='open']"),
  ).toBeTruthy();

  fireEvent.keyDown(discover, { key: "Escape" });
  await waitFor(() =>
    expect(screen.queryByRole("link", { name: "Discover" })).toBeNull(),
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

const DOCK = "application/x-pim-sidebar-dock";
const ONLINE = {
  state: "online",
  managed: true,
  computer: { screen: false, hostname: "box" },
};
const order = () =>
  Array.from(document.querySelectorAll("[data-section]")).map((section) =>
    section.getAttribute("data-section"),
  );
const storedOrder = () => localStorage.getItem("pim-sidebar-sections-order");
const footerIcon = (name: string) =>
  screen.getByRole("link", { name }) as HTMLElement;
/** A section's header row, the handle it is dragged by. */
const headerOf = (name: string) =>
  screen.getByRole("button", { name }).closest("div[draggable]") as HTMLElement;

/** Drags a footer icon and drops it on `target`, the way a browser sends the events. */
function dropIcon(name: string, target: HTMLElement) {
  const data: Record<string, string> = {};
  fireEvent.dragStart(footerIcon(name), drag(data));
  fireEvent.dragOver(target, drag(data));
  fireEvent.drop(target, drag(data));
  fireEvent.dragEnd(footerIcon(name));
}

it("docks Connectors and Terminal where their footer icons are dropped, once, and remembers them", async () => {
  setup({ computer: ONLINE });
  const chats = await screen.findByRole("navigation", { name: "Chats" });
  expect(order()).toEqual(["chats"]);
  expect(footerIcon("Connectors").getAttribute("draggable")).toBe("true");
  expect(footerIcon("Terminal").getAttribute("draggable")).toBe("true");
  // Agents and Settings are plain links.
  expect(footerIcon("Agents").getAttribute("draggable")).toBeNull();

  // Over a section the drop is highlighted, and the icon's own address is not what is carried.
  const data: Record<string, string> = {};
  fireEvent.dragStart(footerIcon("Connectors"), drag(data));
  expect(data).toEqual({ [DOCK]: "connectors" });
  fireEvent.dragOver(chats, drag(data));
  expect(lit(chats.parentElement as HTMLElement)).toBe(true);
  fireEvent.drop(chats, drag(data));
  fireEvent.dragEnd(footerIcon("Connectors"));
  expect(order()).toEqual(["connectors", "chats"]);
  expect(storedOrder()).toBe('["connectors","chats"]');
  expect(screen.getByRole("region", { name: "Connectors" })).toBeTruthy();

  dropIcon("Terminal", screen.getByRole("region", { name: "Connectors" }));
  expect(order()).toEqual(["terminal", "connectors", "chats"]);

  // Dropped again, an icon moves its section instead of docking a second one.
  dropIcon("Connectors", screen.getByRole("region", { name: "Terminal" }));
  expect(order()).toEqual(["connectors", "terminal", "chats"]);
  dropIcon("Terminal", headerOf("Terminal"));
  expect(order()).toEqual(["connectors", "terminal", "chats"]);
  expect(screen.getAllByRole("region", { name: "Terminal" })).toHaveLength(1);
  // The icons still open the dialogs.
  expect(footerIcon("Terminal").getAttribute("href")).toContain(
    "dialog=terminal",
  );
  cleanup();

  // The next visit has them where they were left.
  setup({ computer: ONLINE });
  await screen.findByRole("region", { name: "Connectors" });
  expect(order()).toEqual(["connectors", "terminal", "chats"]);
});

it("reorders three sections by their titles, collapses each on its own, and sizes only open neighbours", async () => {
  sectionsAre600Together();
  localStorage.setItem(
    "pim-sidebar-sections-order",
    '["chats","connectors","terminal"]',
  );
  setup({ computer: ONLINE, sessions: [chat("apples")] });
  await screen.findByRole("region", { name: "Terminal" });
  expect(order()).toEqual(["chats", "connectors", "terminal"]);
  expect(screen.getAllByRole("separator")).toHaveLength(2);

  // A title dropped on another's takes its place, and the others make room.
  fireEvent.dragStart(headerOf("Terminal"), drag({}));
  fireEvent.drop(
    screen.getByRole("navigation", { name: "Chats" }),
    drag({ [SECTION]: "terminal" }),
  );
  fireEvent.dragEnd(headerOf("Terminal"));
  expect(order()).toEqual(["terminal", "chats", "connectors"]);
  fireEvent.dragStart(headerOf("Terminal"), drag({}));
  fireEvent.drop(
    screen.getByRole("region", { name: "Connectors" }),
    drag({ [SECTION]: "terminal" }),
  );
  fireEvent.dragEnd(headerOf("Terminal"));
  expect(order()).toEqual(["chats", "connectors", "terminal"]);
  expect(storedOrder()).toBe('["chats","connectors","terminal"]');

  // Collapsing one leaves the handle between the remaining open sections.
  fireEvent.click(screen.getByRole("button", { name: "Connectors" }));
  expect(localStorage.getItem("pim-sidebar-sections-collapsed")).toBe(
    '["connectors"]',
  );
  expect(
    screen
      .getAllByRole("separator")
      .map((handle) => handle.getAttribute("aria-label")),
  ).toEqual(["Resize Chats and Terminal"]);
  const [first] = screen.getAllByRole("separator");
  fireEvent.keyDown(first as HTMLElement, { key: "ArrowUp" });
  const sized = weights();
  expect(Object.keys(sized).sort()).toEqual(["chats", "terminal"]);
  expect(sized.chats + sized.terminal).toBeCloseTo(1, 3);
  expect(sized.terminal).toBeGreaterThan(sized.chats);

  // Collapsed sections stack at the top, with no gap, whatever their order.
  for (const name of ["Chats", "Terminal"]) {
    fireEvent.click(screen.getByRole("button", { name }));
  }
  expect(screen.queryByRole("separator")).toBeNull();
  for (const section of document.querySelectorAll<HTMLElement>(
    "[data-section]",
  )) {
    expect(section.style.flex).toBe(NONE);
    expect(section.className).not.toContain("mt-auto");
  }
});

it("undocks Connectors and Terminal from their headers' × buttons, and gives Chats none", async () => {
  localStorage.setItem(
    "pim-sidebar-sections-order",
    '["connectors","chats","terminal"]',
  );
  setup({ computer: ONLINE });
  await screen.findByRole("region", { name: "Terminal" });
  expect(
    screen.queryByRole("button", { name: "Remove Chats from the sidebar" }),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "Remove Connectors from the sidebar" }),
  );
  expect(order()).toEqual(["chats", "terminal"]);
  fireEvent.click(
    screen.getByRole("button", { name: "Remove Terminal from the sidebar" }),
  );
  expect(order()).toEqual(["chats"]);
  expect(storedOrder()).toBe('["chats"]');
  // Their icons are where they come back from.
  expect(footerIcon("Connectors")).toBeTruthy();
  expect(footerIcon("Terminal")).toBeTruthy();
});

it("undocks a section dragged from its title onto the footer, and lights the footer only for one that can be undocked", async () => {
  localStorage.setItem("pim-sidebar-sections-order", '["connectors","chats"]');
  setup();
  await screen.findByRole("region", { name: "Connectors" });
  const footer = screen.getByRole("button", { name: "Profile" })
    .parentElement as HTMLElement;

  // Chats can't leave the sidebar, so the footer takes no part in its drag.
  fireEvent.dragStart(headerOf("Chats"), drag({}));
  fireEvent.dragOver(footer, drag({ [SECTION]: "chats" }));
  expect(lit(footer)).toBe(false);
  fireEvent.drop(footer, drag({ [SECTION]: "chats" }));
  expect(order()).toEqual(["connectors", "chats"]);
  fireEvent.dragEnd(headerOf("Chats"));

  fireEvent.dragStart(headerOf("Connectors"), drag({}));
  fireEvent.dragOver(footer, drag({ [SECTION]: "connectors" }));
  expect(lit(footer)).toBe(true);
  fireEvent.drop(footer, drag({ [SECTION]: "connectors" }));
  expect(lit(footer)).toBe(false);
  expect(order()).toEqual(["chats"]);
  expect(storedOrder()).toBe('["chats"]');
});

it("keeps a docked Terminal's shell mounted through collapsing and reordering, and says so while the computer is offline", async () => {
  localStorage.setItem("pim-sidebar-sections-order", '["chats","terminal"]');
  setup({ computer: ONLINE });
  const shell = await screen.findByText("Interactive guest PTY");
  expect(terminal.mounts).toBe(1);
  const toggle = screen.getByRole("button", { name: "Terminal" });
  const body = document.getElementById(
    toggle.getAttribute("aria-controls") as string,
  ) as HTMLElement;
  expect(body.contains(shell)).toBe(true);

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(body.hidden).toBe(true);
  expect(shell.isConnected).toBe(true);

  // Moved above Chats, the same terminal is carried along, not started again.
  fireEvent.dragStart(headerOf("Terminal"), drag({}));
  fireEvent.drop(
    screen.getByRole("navigation", { name: "Chats" }),
    drag({ [SECTION]: "terminal" }),
  );
  expect(order()).toEqual(["terminal", "chats"]);
  fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
  expect(body.hidden).toBe(false);
  expect(screen.getByText("Interactive guest PTY")).toBe(shell);
  expect(terminal.mounts).toBe(1);
  expect(terminal.unmounts).toBe(0);
  cleanup();

  // No computer online, no terminal to connect: a short message in its place.
  setup();
  expect(
    await screen.findByText(/available while your computer is online/),
  ).toBeTruthy();
  expect(screen.queryByText("Interactive guest PTY")).toBeNull();
  expect(screen.getByRole("region", { name: "Terminal" })).toBeTruthy();
});

it("lists the connected connectors with their state, each opening the Connectors dialog, and the section opens it too", async () => {
  localStorage.setItem(
    "pim-sidebar-sections-order",
    '["folders","chats","connectors"]',
  );
  const connection = (id: string, name: string, state: string) => ({
    id,
    app: null,
    name,
    url: "https://example.com",
    state,
    error: null,
    authUrl: null,
    agents: [],
    tools: [],
  });
  const { router } = setup({
    apps: [
      connection("1", "Gmail", "ready"),
      connection("2", "Notion", "authenticating"),
      connection("3", "Slack", "failed"),
    ],
  });
  const section = await screen.findByRole("region", { name: "Connectors" });
  expect(
    Array.from(section.querySelectorAll("li .truncate")).map(
      (name) => name.textContent,
    ),
  ).toEqual(["Gmail", "Notion", "Slack"]);
  expect(
    within(section)
      .getAllByRole("img")
      .map((dot) => dot.getAttribute("aria-label")),
  ).toEqual(["Connected", "Waiting for you to sign in", "Couldn't connect"]);

  fireEvent.click(within(section).getByRole("link", { name: /Notion/ }));
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ dialog: "apps" }),
  );
  await router.navigate({ to: ".", search: {} as never });
  fireEvent.click(
    within(section).getByRole("link", { name: "Open Connectors in full" }),
  );
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ dialog: "apps" }),
  );
});

it("says so when no connector is connected, and a docked Terminal opens its dialog", async () => {
  localStorage.setItem(
    "pim-sidebar-sections-order",
    '["folders","chats","connectors","terminal"]',
  );
  const { router } = setup({ computer: ONLINE });
  const connectors = await screen.findByRole("region", { name: "Connectors" });
  expect(
    within(connectors).getByText("No connectors connected yet."),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("link", { name: "Open Terminal in full" }));
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ dialog: "terminal" }),
  );
});

it("deletes a chat optimistically at 0ms before DELETE resolves, navigates immediately, and rolls back if the request fails", async () => {
  vi.spyOn(pim, "sessions").mockResolvedValue([chat("second")]);
  let resolveFirst!: (value: { deleted: boolean }) => void;
  let rejectSecond!: (error: Error) => void;
  const del = vi
    .spyOn(pim, "deleteSession")
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSecond = reject;
        }),
    );

  const { router } = setup({
    sessions: [
      chat("first", { updatedAt: now }),
      chat("second", { updatedAt: now - 1_000 }),
      chat("temp-child", {
        updatedAt: now - 500,
        agent: { id: "temporary", name: "Scout", temporary: true },
        startedBy: {
          session: "first",
          agent: { id: "majordomo", name: "Pim" },
          task: "Look it up",
          state: "completed",
        },
      }),
    ],
    at: "/chat/first",
  });
  await screen.findByText("first");

  const confirmDelete = async (title: string) => {
    const row = screen.getByText(title).closest("li") as HTMLElement;
    fireEvent.pointerDown(
      within(row).getByRole("button", { name: "Chat options" }),
      { button: 0, ctrlKey: false },
    );
    const item = await screen.findByRole("menuitem", { name: "Delete" });
    fireEvent.click(item);
    const confirm = await screen.findByRole("menuitem", { name: /Confirm/ });
    fireEvent.click(confirm);
  };

  // 1. Delete active chat "first" while DELETE is still in flight.
  await confirmDelete("first");
  expect(del).toHaveBeenCalledWith("first");
  // Removed immediately from sidebar (along with its temporary child) before the promise resolves.
  await waitFor(() => expect(chatLinks()).toEqual(["second"]));
  // Active route switched immediately to the next most recently active chat.
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/chat/second"),
  );
  resolveFirst({ deleted: true });

  // 2. Delete "second" and reject AFTER the row has unmounted: it must roll back cleanly.
  await confirmDelete("second");
  expect(del).toHaveBeenCalledWith("second");
  await screen.findByText("No chats yet.");
  await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  rejectSecond(new Error("boom"));
  await waitFor(() => expect(chatLinks()).toEqual(["second"]));
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/chat/second"),
  );
});
