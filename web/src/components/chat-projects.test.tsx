// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatProjects } from "~/components/chat-projects";
import type { Project } from "~/lib/folders";
import { pim, type Session } from "~/lib/pim-api";

const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
let stored: Map<string, string>;
beforeEach(() => {
  stored = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  navigate.mockClear();
});

const folders: Project[] = [
  { id: "p", name: "My folder", parentId: null },
  { id: "sub", name: "Sub folder", parentId: "p" },
  { id: "empty", name: "Empty folder", parentId: null },
];

function setup(searching = false, awaiting: string[] = []) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(["projects"], folders);
  const sessions = [
    {
      id: "old",
      title: "Old chat",
      projectId: "p",
      archived: false,
      unread: awaiting.includes("unread"),
    },
    { id: "deep", title: "Deep chat", projectId: "sub", archived: false },
    { id: "archived", title: "Archived chat", projectId: "p", archived: true },
    { id: "unassigned", title: "Unassigned chat", projectId: null },
  ] as Session[];
  vi.spyOn(pim, "projects").mockResolvedValue(folders);
  const mount = () =>
    render(
      <QueryClientProvider client={client}>
        <ChatProjects
          sessions={sessions}
          searching={searching}
          awaitingApproval={new Set(awaiting)}
          renderChat={(session) => <li key={session.id}>{session.title}</li>}
        />
      </QueryClientProvider>,
    );
  mount();
  const remount = () => {
    cleanup();
    mount();
  };
  return { client, remount };
}

function options(name = "My folder") {
  fireEvent.keyDown(
    screen.getByRole("button", { name: `Options for ${name}` }),
    { key: "Enter" },
  );
}

it("shows folders as a tree of active chats, with collapsible folders that stay collapsed after a reload", () => {
  const { remount } = setup();
  expect(screen.getByText("Old chat")).toBeTruthy();
  expect(screen.getByText("Deep chat")).toBeTruthy();
  expect(screen.queryByText("Archived chat")).toBeNull();
  expect(screen.queryByText("Unassigned chat")).toBeNull();
  expect(screen.getByText(/Move a chat here/)).toBeTruthy();
  // The sub-folder sits inside its parent, which counts the chats of both.
  const mine = screen.getByRole("region", { name: "My folder" });
  expect(within(mine).getByRole("region", { name: "Sub folder" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "My folder 2" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Sub folder 1" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "My folder 2" }));
  expect(screen.queryByText("Old chat")).toBeNull();
  expect(screen.queryByText("Deep chat")).toBeNull();
  expect(screen.queryByRole("region", { name: "Sub folder" })).toBeNull();
  // Only that folder is remembered as collapsed.
  remount();
  expect(screen.queryByText("Old chat")).toBeNull();
  expect(
    screen
      .getByRole("button", { name: "My folder 2" })
      .getAttribute("aria-expanded"),
  ).toBe("false");
  expect(screen.getByText(/Move a chat here/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "My folder 2" }));
  expect(screen.getByText("Deep chat")).toBeTruthy();
});

it("opens collapsed folders while searching", () => {
  stored.set("pim-folders-collapsed", JSON.stringify(["p"]));
  setup(true);
  expect(screen.getByText("Deep chat")).toBeTruthy();
});

it("creates named folders and rejects blank names in the form", async () => {
  const create = vi.spyOn(pim, "createProject").mockResolvedValue({});
  setup();
  fireEvent.click(screen.getByRole("button", { name: "New folder" }));
  const input = screen.getByRole("textbox", { name: "Folder name" });
  expect(
    screen.getByRole("button", { name: "Create" }).hasAttribute("disabled"),
  ).toBe(true);
  fireEvent.change(input, { target: { value: "  Research  " } });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(create).toHaveBeenCalledWith("Research"));
});

it("makes a subfolder from a folder's menu and opens the folder to show it", async () => {
  const create = vi.spyOn(pim, "createProject").mockResolvedValue({});
  setup();
  fireEvent.click(screen.getByRole("button", { name: "My folder 2" }));
  options();
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "New subfolder" }),
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Subfolder name" }), {
    target: { value: "Notes" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(create).toHaveBeenCalledWith("Notes", "p"));
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "My folder 2" })
        .getAttribute("aria-expanded"),
    ).toBe("true"),
  );
});

it("explains where a deleted folder's contents go and waits for confirmation", async () => {
  const remove = vi.spyOn(pim, "deleteProject").mockResolvedValue({});
  const { client } = setup();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  options("Sub folder");
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Delete folder" }),
  );
  expect(remove).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toContain(
    "Its chats and folders move up to “My folder”",
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  options();
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Delete folder" }),
  );
  expect(screen.getByRole("alert").textContent).toContain(
    "Its chats return to the Chats list and its folders move to the top level",
  );
  expect(screen.getByRole("alert").textContent).toContain(
    "No chats or history will be deleted",
  );
  fireEvent.click(screen.getByRole("button", { name: "Delete folder" }));
  await waitFor(() => expect(remove).toHaveBeenCalledWith("p"));
  await waitFor(() =>
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["sessions"] }),
  );
});

it("moves a folder to the top level or into another folder, never into itself or its own folders", async () => {
  const move = vi.spyOn(pim, "moveProject").mockResolvedValue({});
  setup();
  options("Sub folder");
  fireEvent.keyDown(await screen.findByRole("menuitem", { name: "Move to…" }), {
    key: "ArrowRight",
  });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Top level" }));
  await waitFor(() => expect(move).toHaveBeenCalledWith("sub", null));
  options();
  fireEvent.keyDown(await screen.findByRole("menuitem", { name: "Move to…" }), {
    key: "ArrowRight",
  });
  // Neither itself nor the folder inside it is offered, and it is already at the top.
  expect(screen.queryByRole("menuitem", { name: "Top level" })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "Sub folder" })).toBeNull();
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Empty folder" }),
  );
  await waitFor(() => expect(move).toHaveBeenCalledWith("p", "empty"));
});

it("renames a folder and opens the existing New chat modal in that folder", async () => {
  const rename = vi.spyOn(pim, "renameProject").mockResolvedValue({});
  setup();
  options();
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Rename folder" }),
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Folder name" }), {
    target: { value: "Research" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(rename).toHaveBeenCalledWith("p", "Research"));
  options();
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "New chat in folder" }),
  );
  expect(navigate.mock.calls[0]?.[0].search({})).toMatchObject({
    dialog: "new-chat",
    project: "p",
  });
});

it("collapses the whole Folders list from its title, keeps the title, and stays collapsed after a reload", () => {
  const { remount } = setup();
  const toggle = screen.getByRole("button", { name: "Folders" });
  const list = document.getElementById(
    toggle.getAttribute("aria-controls") as string,
  ) as HTMLElement;
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(list.hidden).toBe(false);
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(list.hidden).toBe(true);
  // The folders' own state is untouched, and the header's New folder button stays.
  expect(screen.getByRole("button", { name: "New folder" })).toBeTruthy();
  expect(stored.get("pim-folders-collapsed")).toBeUndefined();
  remount();
  expect(
    screen
      .getByRole("button", { name: "Folders" })
      .getAttribute("aria-expanded"),
  ).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: "Folders" }));
  expect(
    screen
      .getByRole("button", { name: "Folders" })
      .getAttribute("aria-expanded"),
  ).toBe("true");
});

it("opens a collapsed Folders list while searching and for a new folder", () => {
  stored.set("pim-sidebar-sections-collapsed", JSON.stringify(["folders"]));
  setup(true);
  expect(
    screen
      .getByRole("button", { name: "Folders" })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  cleanup();
  setup();
  expect(
    screen
      .getByRole("button", { name: "Folders" })
      .getAttribute("aria-expanded"),
  ).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: "New folder" }));
  expect(
    screen
      .getByRole("button", { name: "Folders" })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  expect(screen.getByRole("textbox", { name: "Folder name" })).toBeTruthy();
});

it("shows on a collapsed Folders title that a chat inside waits for you", () => {
  setup(false, ["unread"]);
  const toggle = screen.getByRole("button", { name: "Folders" });
  // An open list shows the chat's own mark instead.
  expect(within(toggle).queryByRole("img")).toBeNull();
  fireEvent.click(toggle);
  expect(
    within(screen.getByRole("button", { name: /^Folders/ })).getByRole("img", {
      name: "Unread response",
    }),
  ).toBeTruthy();
  cleanup();
  setup(false, ["old"]);
  expect(
    within(screen.getByRole("button", { name: /^Folders/ })).getByRole("img", {
      name: "Waiting for your approval",
    }),
  ).toBeTruthy();
});
