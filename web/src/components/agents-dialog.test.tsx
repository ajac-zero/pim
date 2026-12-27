// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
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

function setup() {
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
  function Dialog() {
    const { agent: asked } = useSearch({ strict: false }) as { agent?: string };
    return <AgentsDialog open agent={asked} onOpenChange={() => {}} />;
  }
  const root = createRootRoute({ component: Dialog });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/" }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/?dialog=agents"] }),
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
