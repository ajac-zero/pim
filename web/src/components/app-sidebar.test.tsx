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
import { AppSidebar, ChatsPanel } from "~/components/app-sidebar";
import { pim, type Session } from "~/lib/pim-api";
import {
  accountQuery,
  agentsQuery,
  approvalsQuery,
  computerQuery,
  extensionsQuery,
  profileQuery,
  sessionsQuery,
} from "~/lib/queries";

beforeEach(() => {
  // No server here: what the test doesn't give the query client isn't found.
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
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
});

it("has Connectors and Settings in the footer's icons, which open their dialogs and are not draggable", async () => {
  const { router } = setup({
    computer: {
      state: "online",
      managed: true,
      computer: { screen: false, hostname: "box" },
    },
  });
  const footer = (await screen.findByRole("button", { name: "Profile" }))
    .parentElement as HTMLElement;
  const links = within(footer).getAllByRole("link");
  expect(links.map((link) => link.getAttribute("aria-label"))).toEqual([
    "Connectors",
    "MCP servers",
    "Terminal",
    "Computer",
    "Settings",
  ]);
  for (const link of links) {
    expect(link.getAttribute("draggable")).toBeNull();
  }
  fireEvent.click(within(footer).getByRole("link", { name: "Settings" }));
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ dialog: "settings" }),
  );
});

it("keeps the sidebar fixed as a chats list with a static title and no docked mini-views", async () => {
  // Legacy section collapse / dock keys in localStorage are ignored.
  localStorage.setItem("pim-sidebar-sections-collapsed", '["chats"]');
  localStorage.setItem(
    "pim-sidebar-sections-order",
    '["connectors","chats","terminal"]',
  );
  setup({
    sessions: [chat("a")],
    computer: {
      state: "online",
      managed: true,
      computer: { screen: false, hostname: "box" },
    },
  });
  const title = await screen.findByRole("heading", { name: "Chats" });
  expect(screen.queryByRole("button", { name: "Chats" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Connectors" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Terminal" })).toBeNull();
  expect(screen.queryByRole("separator")).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Search chats" })).toBeNull();
  expect(screen.queryByText("Conversations")).toBeNull();
  expect(chatLinks()).toEqual(["a"]);
  const header = title.parentElement as HTMLElement;
  expect(
    within(header)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label") ?? button.textContent),
  ).toEqual(["New chat"]);
  // Search, Tags and Notifications sit in the top row, before the hide-sidebar control.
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
const CHAT = "application/x-pim-chat";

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

it("places the collapsible arrow at the end of each tag header in Tags view", async () => {
  setup({
    sessions: [chat("paper", { tags: ["MS/AI"] })],
    at: "/?panel=tags",
  });
  const msButton = await screen.findByRole("button", { name: /^MS/ });
  const children = Array.from(msButton.children);
  const last = children[children.length - 1];
  expect(last?.tagName.toLowerCase()).toBe("svg");
  expect(last?.getAttribute("class")).toContain("transition-transform");
  // The first child is the Tag icon, not the collapsible chevron.
  expect(children[0]?.getAttribute("class")).not.toContain(
    "transition-transform",
  );
  expect(msButton.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(msButton);
  expect(msButton.getAttribute("aria-expanded")).toBe("false");
  expect(last?.getAttribute("class")).toContain("-rotate-90");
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
  expect(screen.getByRole("heading", { name: "Notifications" })).toBeTruthy();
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
  expect(screen.getByRole("heading", { name: "Tags" })).toBeTruthy();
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
  // Agents has its own row and Settings its icon: neither is a menu row.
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
  fireEvent.click(screen.getByRole("link", { name: "MCP servers" }));
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ dialog: "mcp" }),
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

it("names Agents above the chats, and opens it from there", async () => {
  const { router } = setup({ sessions: [chat("a")] });
  const management = await screen.findByRole("navigation", { name: "Manage" });
  // The only way to Agents in the sidebar.
  const agents = within(management).getByRole("link", { name: "Agents" });
  expect(screen.getAllByRole("link", { name: "Agents" })).toEqual([agents]);
  expect(agents.textContent).toBe("Agents");
  fireEvent.click(agents);
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ dialog: "agents" }),
  );
  await waitFor(() => expect(agents.getAttribute("aria-current")).toBe("page"));
  expect(chatLinks()).toEqual(["a"]);
});

it("adds matches found in messages to those found by title, and says when they may be incomplete", async () => {
  const answers: Record<string, unknown> = {
    tide: {
      hits: [
        { chatId: "tide tables", title: "tide tables", archived: false },
        {
          chatId: "boats",
          title: "boats",
          messageId: "7",
          snippet: "the spring tide is on friday",
          archived: false,
        },
      ],
      index: {
        complete: false,
        behind: { lagging: 1 },
        unindexedChats: 0,
        changesPending: false,
      },
    },
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://pim.test");
    if (url.pathname !== "/api/search") {
      return new Response("{}", { status: 404 });
    }
    const answer = answers[url.searchParams.get("q") ?? ""];
    return answer
      ? Response.json(answer)
      : Response.json({ error: "search_unavailable" }, { status: 503 });
  });
  setup({ sessions: [chat("tide tables"), chat("boats"), chat("other")] });
  fireEvent.click(await screen.findByRole("button", { name: "Search chats" }));
  const field = screen.getByRole("textbox", { name: "Search chats" });
  fireEvent.change(field, { target: { value: "tide" } });
  const found = await screen.findByRole("region", { name: "In messages" });
  // The title match stays where it is, and is not repeated for its title alone.
  expect(chatLinks()).toEqual([
    "tide tables",
    "boatsthe spring tide is on friday",
  ]);
  expect(within(found).getByRole("status").textContent).toBe(
    "Recent messages may not be searched yet.",
  );

  // A match found only in messages is not announced as no match.
  answers.spring = answers.tide;
  fireEvent.change(field, { target: { value: "spring" } });
  await screen.findByText("the spring tide is on friday");
  await waitFor(() =>
    expect(screen.queryByText("No chats match your search.")).toBeNull(),
  );

  // The index not answering leaves title matching as it is.
  fireEvent.change(field, { target: { value: "other" } });
  await screen.findByText(
    "Message search isn't answering. Titles still match.",
  );
  expect(chatLinks()).toEqual(["other"]);
});

it("shows nothing about messages where this Pim has no message index", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({ error: "capability_unavailable" }, { status: 501 }),
  );
  setup({ sessions: [chat("boats")] });
  fireEvent.click(await screen.findByRole("button", { name: "Search chats" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Search chats" }), {
    target: { value: "boats" },
  });
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(screen.queryByRole("region", { name: "In messages" })).toBeNull();
  expect(chatLinks()).toEqual(["boats"]);
});
