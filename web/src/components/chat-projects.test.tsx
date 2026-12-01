// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatProjects } from "~/components/chat-projects";
import { pim, type Session } from "~/lib/pim-api";

const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  navigate.mockClear();
});

function setup(searching = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(
    ["projects"],
    [
      { id: "p", name: "My project" },
      { id: "empty", name: "Empty project" },
    ],
  );
  const sessions = [
    { id: "old", title: "Old chat", projectId: "p", archived: false },
    { id: "archived", title: "Archived chat", projectId: "p", archived: true },
    { id: "unassigned", title: "Unassigned chat", projectId: null },
  ] as Session[];
  vi.spyOn(pim, "projects").mockResolvedValue([
    { id: "p", name: "My project" },
    { id: "empty", name: "Empty project" },
  ]);
  render(
    <QueryClientProvider client={client}>
      <ChatProjects
        sessions={sessions}
        searching={searching}
        renderChat={(session) => <li key={session.id}>{session.title}</li>}
      />
    </QueryClientProvider>,
  );
  return client;
}

function options() {
  fireEvent.keyDown(
    screen.getByRole("button", { name: "Options for My project" }),
    { key: "Enter" },
  );
}

it("shows only active project chats, with collapsible groups and an empty state", () => {
  setup();
  expect(screen.getByText("Old chat")).toBeTruthy();
  expect(screen.queryByText("Archived chat")).toBeNull();
  expect(screen.queryByText("Unassigned chat")).toBeNull();
  expect(screen.getByText(/Move a chat here/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "My project 1" }));
  expect(screen.queryByText("Old chat")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "My project 1" }));
  expect(screen.getByText("Old chat")).toBeTruthy();
});

it("creates named projects and rejects blank names in the form", async () => {
  const create = vi.spyOn(pim, "createProject").mockResolvedValue({});
  setup();
  fireEvent.click(screen.getByRole("button", { name: "New project" }));
  const input = screen.getByRole("textbox", { name: "Project name" });
  expect(
    screen.getByRole("button", { name: "Create" }).hasAttribute("disabled"),
  ).toBe(true);
  fireEvent.change(input, { target: { value: "  Research  " } });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(create).toHaveBeenCalledWith("Research"));
});

it("explains deletion and waits for confirmation before deleting a folder", async () => {
  const remove = vi.spyOn(pim, "deleteProject").mockResolvedValue({});
  const client = setup();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  options();
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Delete project" }),
  );
  expect(remove).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toContain(
    "No chats or history will be deleted",
  );
  fireEvent.click(screen.getByRole("button", { name: "Delete project" }));
  await waitFor(() => expect(remove).toHaveBeenCalledWith("p"));
  await waitFor(() =>
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["sessions"] }),
  );
});

it("renames a project and opens the existing New chat modal in that project", async () => {
  const rename = vi.spyOn(pim, "renameProject").mockResolvedValue({});
  setup();
  options();
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Rename project" }),
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Project name" }), {
    target: { value: "Research" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(rename).toHaveBeenCalledWith("p", "Research"));
  options();
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "New chat in project" }),
  );
  expect(navigate.mock.calls[0]?.[0].search({})).toMatchObject({
    dialog: "new-chat",
    project: "p",
  });
});
