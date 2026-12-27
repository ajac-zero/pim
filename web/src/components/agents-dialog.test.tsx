// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  RouterProvider,
  useNavigate,
  useSearch,
} from "@tanstack/react-router";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentsDialog } from "~/components/agents-dialog";
import { type Agent, pim } from "~/lib/pim-api";
import { accountQuery, sessionsQuery } from "~/lib/queries";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const agent = (id: string, name: string, role: string, isDefault = false) =>
  ({
    id,
    name,
    role,
    description: "",
    instructions: "",
    apps: [],
    skills: [],
    memoryScope: `agent:${id}`,
    memoryScopes: [],
    model: null,
    fallbacks: [],
    source: null,
    published: null,
    icon: null,
    symbol: null,
    color: null,
    default: isDefault,
    createdAt: 1,
    updatedAt: 1,
  }) as Agent;

/** The dialog as the app opens it, from the URL, with a link that opens it as the sidebar's does. */
function setup(at = "/?dialog=agents") {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 404 })),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionsQuery().queryKey, []);
  client.setQueryData(accountQuery().queryKey, {
    username: "ada",
    role: "member",
    alone: true,
  } as never);
  function App() {
    const { dialog, agent: asked } = useSearch({ strict: false }) as {
      dialog?: string;
      agent?: string;
    };
    const navigate = useNavigate();
    return (
      <>
        <Link to="." search={{ dialog: "agents" } as never}>
          Manage agents
        </Link>
        <AgentsDialog
          open={dialog === "agents"}
          agent={asked}
          onOpenChange={() => navigate({ to: ".", search: {} })}
        />
      </>
    );
  }
  const root = createRootRoute({ component: App });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/" }),
    ]),
    history: createMemoryHistory({ initialEntries: [at] }),
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router };
}

it("lists agents with their roles, opens one, and goes back to it in the list", async () => {
  vi.spyOn(pim, "agents").mockResolvedValue([
    agent("a", "Ada", "Researcher", true),
    agent("b", "Bo", "Coach"),
  ]);
  const { router } = setup();
  const list = await screen.findByRole("navigation", { name: "Agents" });
  const bo = await within(list).findByRole("button", { name: /Bo.*Coach/ });
  fireEvent.click(bo);
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ agent: "b" }),
  );
  await screen.findByRole("heading", { name: "Bo" });
  expect(
    screen.getByRole("link", { name: "Chat" }).getAttribute("href"),
  ).toContain("dialog=new-chat");
  // Back, which narrow screens show, takes the focus and hands it back to Bo.
  const back = screen.getByRole("button", { name: "Agents" });
  expect(document.activeElement).toBe(back);
  fireEvent.click(back);
  await waitFor(() =>
    expect(document.activeElement).toBe(
      within(list).getByRole("button", { name: /Bo.*Coach/ }),
    ),
  );
});

it("says the agents didn't load, and loads them when asked again", async () => {
  const load = vi
    .spyOn(pim, "agents")
    .mockRejectedValueOnce(new Error("Pim is restarting"))
    .mockResolvedValue([agent("a", "Ada", "Researcher", true)]);
  setup();
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Pim is restarting");
  fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
  await screen.findByRole("button", { name: /Ada.*Researcher/ });
  expect(load).toHaveBeenCalledTimes(2);
});

it("makes an agent and opens it, then deletes it only once confirmed", async () => {
  let agents = [agent("a", "Ada", "Researcher", true)];
  vi.spyOn(pim, "agents").mockImplementation(async () => agents);
  const create = vi.spyOn(pim, "createAgent").mockImplementation(async () => {
    const made = agent("b", "Bo", "Coach");
    agents = [...agents, made];
    return made;
  });
  const remove = vi.spyOn(pim, "deleteAgent").mockImplementation(async () => {
    agents = agents.filter((other) => other.id !== "b");
    return { deleted: true };
  });
  const { router } = setup();
  const list = await screen.findByRole("navigation", { name: "Agents" });
  await within(list).findByRole("button", { name: /Ada/ });
  fireEvent.click(within(list).getByRole("button", { name: "New agent" }));
  const form = await screen.findByRole("form", { name: "New agent" });
  fireEvent.change(within(form).getByRole("textbox", { name: "Name" }), {
    target: { value: "Bo" },
  });
  fireEvent.change(within(form).getByRole("textbox", { name: /^Role/ }), {
    target: { value: "Coach" },
  });
  fireEvent.click(within(form).getByRole("button", { name: "Save" }));
  await within(list).findByRole("button", { name: /Bo.*Coach/ });
  await screen.findByRole("heading", { name: "Bo" });
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ name: "Bo", role: "Coach" }),
  );

  fireEvent.click(screen.getByRole("button", { name: "Delete Bo" }));
  const cancel = screen.getByRole("button", { name: "Cancel" });
  expect(document.activeElement).toBe(cancel);
  fireEvent.click(cancel);
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Delete Bo" }),
  );
  expect(remove).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Delete Bo" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() =>
    expect(within(list).queryByRole("button", { name: /Bo/ })).toBeNull(),
  );
  expect(remove).toHaveBeenCalledWith("b");
  expect(router.state.location.search).not.toHaveProperty("agent");
});

it("gives the focus back to what opened it", async () => {
  vi.spyOn(pim, "agents").mockResolvedValue([
    agent("a", "Ada", "Researcher", true),
  ]);
  setup("/");
  const opener = await screen.findByRole("link", { name: "Manage agents" });
  opener.focus();
  fireEvent.click(opener);
  const dialog = await screen.findByRole("dialog", { name: "Agents" });
  await waitFor(() =>
    expect(dialog.contains(document.activeElement)).toBe(true),
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

it("shows a phone's deep link to an agent why it didn't load, then the agent on retry", async () => {
  vi.spyOn(pim, "agents")
    .mockRejectedValueOnce(new Error("Pim is restarting"))
    .mockResolvedValue([
      agent("a", "Ada", "Researcher", true),
      agent("b", "Bo", "Coach"),
    ]);
  setup("/?dialog=agents&agent=b");
  const alert = await screen.findByRole("alert");
  // Tailwind's CSS doesn't apply here: the class is what hides a pane on phones.
  expect(alert.closest(".max-sm\\:hidden")).toBeNull();
  fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
  const heading = await screen.findByRole("heading", { name: "Bo" });
  expect(heading.closest(".max-sm\\:hidden")).toBeNull();
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Agents" }),
    ),
  );
});
