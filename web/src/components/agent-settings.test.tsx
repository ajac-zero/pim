// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { AgentSettings, AgentToolRow } from "~/components/agent-settings";
import { WorkspaceFallbacks } from "~/components/settings-dialog";
import {
  type Agent,
  type ModelSettings,
  pim,
  type ToolPermissionInfo,
} from "~/lib/pim-api";
import { accountQuery, agentsQuery, modelFallbacksQuery } from "~/lib/queries";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const agent = (id: string, name: string, isDefault = false) =>
  ({
    id,
    name,
    role: name,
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

/** An agent's settings over a list of agents, inside a router, as the Agents dialog draws them. */
async function settingsOf(agents: Agent[], id: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 404 })),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(agentsQuery().queryKey, agents);
  client.setQueryData(accountQuery().queryKey, {
    username: "ada",
    role: "member",
    alone: true,
  } as never);
  const root = createRootRoute({
    component: () => (
      <AgentSettings
        agent={agents.find((choice) => choice.id === id) as Agent}
        onDeleted={() => {}}
      />
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/" }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole("link", { name: /^Chat$/ });
  return client;
}

it("marks the default agent and sets another as the default from its settings", async () => {
  const update = vi
    .spyOn(pim, "updateAgent")
    .mockResolvedValue(agent("p_rowan", "Rowan", true));
  const client = await settingsOf(
    [agent("p_ada", "Ada", true), agent("p_rowan", "Rowan")],
    "p_rowan",
  );
  expect(screen.queryByText("Default")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Set as default" }));
  await vi.waitFor(() =>
    expect(update).toHaveBeenCalledWith("p_rowan", { default: true }),
  );
  // The agents list moves the default at once, without waiting for the reload.
  await vi.waitFor(() =>
    expect(
      client
        .getQueryData<Agent[]>(agentsQuery().queryKey)
        ?.filter((choice) => choice.default)
        .map((choice) => choice.id),
    ).toEqual(["p_rowan"]),
  );
});

it("shows a Default label instead of the button on the default agent", async () => {
  await settingsOf(
    [agent("p_ada", "Ada", true), agent("p_rowan", "Rowan")],
    "p_ada",
  );
  expect(screen.getByText("Default")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Set as default" })).toBeNull();
});

it("lets any agent be deleted, the default one included, but not the last", async () => {
  await settingsOf(
    [agent("p_ada", "Ada", true), agent("p_rowan", "Rowan")],
    "p_ada",
  );
  const del = screen.getByRole("button", { name: "Delete Ada" });
  expect((del as HTMLButtonElement).disabled).toBe(false);
  cleanup();
  await settingsOf([agent("p_ada", "Ada", true)], "p_ada");
  const last = screen.getByRole("button", { name: "Delete Ada" });
  expect((last as HTMLButtonElement).disabled).toBe(true);
  expect(last.getAttribute("title")).toBe("You can't delete your last agent.");
});

it("draws the space's fallback models in order, each with a way to move or remove it", () => {
  const model = (id: string, name: string) => ({
    provider: "napper",
    id,
    name,
    images: false,
  });
  const settings = {
    providers: [],
    choices: [model("a", "Alpha"), model("b", "Beta"), model("c", "Gamma")],
  } as unknown as ModelSettings;
  const client = new QueryClient();
  client.setQueryData(modelFallbacksQuery().queryKey, {
    models: [model("b", "Beta"), model("a", "Alpha")],
  });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <WorkspaceFallbacks settings={settings} />
    </QueryClientProvider>,
  );
  expect(html.indexOf("Beta")).toBeLessThan(html.indexOf("Alpha"));
  // The first can't move up and the last can't move down; an only fallback may still be removed.
  expect(html).toMatch(/aria-label="Move Beta up"[^>]*disabled/);
  expect(html).toMatch(/aria-label="Move Alpha down"[^>]*disabled/);
  expect(html).not.toMatch(/aria-label="Remove fallback Beta"[^>]*disabled/);
  // Only Gamma is left to add, and nothing is marked as the default.
  expect(html).toContain('aria-label="Add a fallback model"');
  expect(html).not.toContain("Default");
});

it("gives a connector's tool Off, Ask and On for the agent, with what applies pressed and what it can do labelled", () => {
  const info: ToolPermissionInfo = {
    app: "cn_1",
    appName: "Tickets",
    tool: "delete_all",
    name: "cn_1_delete_all",
    description: "Delete every ticket",
    readOnly: false,
    destructive: true,
    permission: "ask",
    default: "off",
    chosen: "ask",
    changed: true,
    choices: ["off", "ask", "on"],
  };
  const html = renderToStaticMarkup(
    <AgentToolRow info={info} pending={false} onChange={() => {}} />,
  );
  expect(html).toContain("Can delete");
  expect(html).toContain("Permission for delete_all");
  expect(
    [...html.matchAll(/aria-pressed="(true|false)"[^>]*>(Off|Ask|On)</g)].map(
      (m) => [m[2], m[1]],
    ),
  ).toEqual([
    ["Off", "false"],
    ["Ask", "true"],
    ["On", "false"],
  ]);
  expect(html).toContain("asks first until you choose again");
});
