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
  projects = [{ id: "p", name: "Research", parentId: null }] as {
    id: string;
    name: string;
    parentId: string | null;
  }[],
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionsQuery().queryKey, sessions);
  client.setQueryData(approvalsQuery().queryKey, approvals as never);
  client.setQueryData(agentsQuery().queryKey, []);
  client.setQueryData(projectsQuery().queryKey, projects);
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

// How the DOM reports `flex: none`.
const NONE = "0 0 auto";

/** The element that holds a section's title and list, which the split sizes. */
const slot = (section: "Folders" | "Chats") =>
  screen
    .getByRole("button", { name: new RegExp(`^${section}`) })
    .closest<HTMLElement>("div[style]") as HTMLElement;

it("stacks two collapsed sections at the top, and gives the open one the rest", async () => {
  setup({ sessions: [chat("apples")] });
  const folders = await screen.findByRole("button", { name: "Folders" });
  const chats = screen.getByRole("button", { name: "Chats" });
  // Both open: Folders is as tall as its list, and Chats takes the rest.
  expect(slot("Chats").style.flex).toBe("1 1 0%");
  fireEvent.click(chats);
  // Folders open, Chats collapsed: Folders fills, and Chats stays at the bottom.
  expect(slot("Folders").style.flex).toBe("1 1 0%");
  expect(slot("Chats").style.flex).toBe(NONE);
  fireEvent.click(folders);
  // Both collapsed: Chats sits right under Folders, not at the bottom.
  expect(slot("Folders").style.flex).toBe(NONE);
  expect(slot("Chats").style.flex).toBe(NONE);
  expect(slot("Chats").className).not.toContain("mt-auto");
  expect(slot("Folders").nextElementSibling).toBe(slot("Chats"));
  // Folders collapsed, Chats open: Chats fills.
  fireEvent.click(chats);
  expect(slot("Folders").style.flex).toBe(NONE);
  expect(slot("Chats").style.flex).toBe("1 1 0%");
});

it("puts the search field above both sections, in the sidebar and in a drawer's list", async () => {
  setup({ sessions: [chat("apples")] });
  fireEvent.click(await screen.findByRole("button", { name: "Search chats" }));
  const input = await screen.findByRole("textbox", { name: "Search chats" });
  const before = (a: Node, b: Node) =>
    Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  expect(before(input, screen.getByRole("region", { name: "Folders" }))).toBe(
    true,
  );
  expect(before(input, screen.getByRole("navigation", { name: "Chats" }))).toBe(
    true,
  );
  expect(
    screen
      .getByRole("navigation", { name: "Chats" })
      .parentElement?.contains(input),
  ).toBe(false);
  cleanup();

  // Without a header above it, the list has its own Search button.
  const client = new QueryClient();
  client.setQueryData(sessionsQuery().queryKey, [chat("apples")]);
  client.setQueryData(projectsQuery().queryKey, []);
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
    before(drawerInput, screen.getByRole("region", { name: "Folders" })),
  ).toBe(true);
  fireEvent.keyDown(drawerInput, { key: "Escape" });
  expect(screen.queryByRole("textbox")).toBeNull();
});

/** What a drag carries, as the browser gives it to the drop target's events. */
const drag = (data: Record<string, string> = {}) => ({
  dataTransfer: {
    types: Object.keys(data),
    getData: (type: string) => data[type] ?? "",
    setData: (type: string, value: string) => {
      data[type] = value;
    },
  },
});
const CHAT = "application/x-pim-chat";
const SECTION = "application/x-pim-sidebar-section";
const lit = (element: HTMLElement) =>
  element.className.includes("ring-primary");

it("moves a chat into a folder it is dropped on, highlighting only the innermost folder and opening it", async () => {
  const move = vi.spyOn(pim, "moveSession").mockResolvedValue(undefined);
  localStorage.setItem("pim-folders-collapsed", '["c"]');
  setup({
    sessions: [chat("loose"), chat("filed", { projectId: "p" })],
    projects: [
      { id: "p", name: "Research", parentId: null },
      { id: "c", name: "Papers", parentId: "p" },
    ],
  });
  const parent = await screen.findByRole("region", { name: "Research" });
  const child = within(parent).getByRole("region", { name: "Papers" });
  const loose = screen.getByRole("link", { name: "loose" });
  const data = { [CHAT]: "loose" };

  // A drag that is not a chat is none of the folders' business.
  fireEvent.dragOver(child, drag({ "text/plain": "x" }));
  expect(lit(child)).toBe(false);

  fireEvent.dragStart(loose, drag(data));
  fireEvent.dragOver(parent, drag(data));
  expect(lit(parent)).toBe(true);
  fireEvent.dragOver(
    within(child).getByRole("button", { name: /^Papers/ }),
    drag(data),
  );
  expect(lit(child)).toBe(true);
  expect(lit(parent)).toBe(false);
  fireEvent.dragEnd(loose);
  expect(lit(child)).toBe(false);

  fireEvent.dragOver(child, drag(data));
  fireEvent.drop(child, drag(data));
  expect(lit(child)).toBe(false);
  await waitFor(() => expect(move).toHaveBeenCalledWith("loose", "c"));
  expect(move).toHaveBeenCalledTimes(1);
  // The folder it went into was collapsed, and shows the chat now.
  await waitFor(() =>
    expect(
      within(child)
        .getByRole("button", { name: /^Papers/ })
        .getAttribute("aria-expanded"),
    ).toBe("true"),
  );

  // A chat already in the folder stays where it is.
  fireEvent.drop(parent, drag({ [CHAT]: "filed" }));
  expect(move).toHaveBeenCalledTimes(1);
  fireEvent.drop(parent, drag({ [CHAT]: "loose" }));
  await waitFor(() => expect(move).toHaveBeenLastCalledWith("loose", "p"));
});

it("takes a chat out of its folder when it is dropped on Chats, collapsed or not", async () => {
  const move = vi.spyOn(pim, "moveSession").mockResolvedValue(undefined);
  setup({ sessions: [chat("loose"), chat("filed", { projectId: "p" })] });
  const nav = await screen.findByRole("navigation", { name: "Chats" });
  const toggle = screen.getByRole("button", { name: "Chats" });
  const header = toggle.closest("div[draggable]") as HTMLElement;
  const area = nav.parentElement as HTMLElement;

  fireEvent.dragOver(nav, drag({ [CHAT]: "filed" }));
  expect(lit(area)).toBe(true);
  fireEvent.drop(nav, drag({ [CHAT]: "filed" }));
  await waitFor(() => expect(move).toHaveBeenCalledWith("filed", null));
  expect(lit(area)).toBe(false);

  // A chat that is in no folder has nowhere to come out from.
  fireEvent.drop(nav, drag({ [CHAT]: "loose" }));
  expect(move).toHaveBeenCalledTimes(1);

  fireEvent.click(toggle);
  fireEvent.dragOver(header, drag({ [CHAT]: "filed" }));
  expect(lit(area)).toBe(true);
  fireEvent.drop(header, drag({ [CHAT]: "filed" }));
  await waitFor(() => expect(move).toHaveBeenCalledTimes(2));
});

it("swaps Folders and Chats when one's title is dropped on the other, and remembers the order", async () => {
  const move = vi.spyOn(pim, "moveSession").mockResolvedValue(undefined);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    height: 600,
    top: 0,
  } as DOMRect);
  localStorage.setItem("pim-sidebar-split", "0.4");
  setup({ sessions: [chat("apples")] });
  const folders = await screen.findByRole("region", { name: "Folders" });
  const chats = screen.getByRole("navigation", { name: "Chats" });
  const header = (name: string) =>
    screen
      .getByRole("button", { name })
      .closest("div[draggable]") as HTMLElement;
  const first = () =>
    screen.getAllByRole("button", { name: /^(Folders|Chats)$/ })[0]
      ?.textContent;
  expect(first()).toBe("Folders");
  expect(header("Chats").getAttribute("draggable")).toBe("true");
  expect(header("Folders").getAttribute("draggable")).toBe("true");

  // A chat dragged over a section title is not a section, and a title dropped on itself changes nothing.
  fireEvent.drop(folders, drag({ [CHAT]: "apples" }));
  fireEvent.dragStart(header("Chats"), drag({}));
  fireEvent.dragOver(header("Chats"), drag({ [SECTION]: "chats" }));
  expect(lit(chats.parentElement?.parentElement as HTMLElement)).toBe(false);
  fireEvent.drop(header("Chats"), drag({ [SECTION]: "chats" }));
  expect(first()).toBe("Folders");
  expect(move).not.toHaveBeenCalled();

  fireEvent.dragOver(folders, drag({ [SECTION]: "chats" }));
  expect(lit(folders)).toBe(true);
  fireEvent.drop(folders, drag({ [SECTION]: "chats" }));
  expect(lit(screen.getByRole("region", { name: "Folders" }))).toBe(false);
  expect(first()).toBe("Chats");
  expect(localStorage.getItem("pim-sidebar-sections-order")).toBe(
    '["chats","folders"]',
  );
  // The divider, which sizes the bottom section, and collapsing work either way up.
  expect(screen.getByRole("separator").getAttribute("aria-valuenow")).toBe(
    "60",
  );
  fireEvent.click(screen.getByRole("button", { name: "Folders" }));
  expect(screen.queryByRole("separator")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Folders" }));

  // Dragging the other way puts them back.
  fireEvent.dragEnd(header("Chats"));
  fireEvent.dragStart(header("Folders"), drag({}));
  fireEvent.drop(
    screen.getByRole("navigation", { name: "Chats" }),
    drag({ [SECTION]: "folders" }),
  );
  expect(first()).toBe("Folders");
  fireEvent.dragEnd(header("Folders"));
  fireEvent.dragStart(header("Chats"), drag({}));
  fireEvent.drop(
    screen.getByRole("region", { name: "Folders" }),
    drag({ [SECTION]: "chats" }),
  );
  expect(first()).toBe("Chats");
  cleanup();

  // The order is there on the next visit, and a stored order that is not both sections is ignored.
  setup({ sessions: [chat("apples")] });
  await screen.findByRole("region", { name: "Folders" });
  expect(first()).toBe("Chats");
  cleanup();
  localStorage.setItem("pim-sidebar-sections-order", '["chats","chats"]');
  setup({ sessions: [chat("apples")] });
  await screen.findByRole("region", { name: "Folders" });
  expect(first()).toBe("Folders");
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
