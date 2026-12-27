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
import { afterEach, expect, it, vi } from "vitest";
import { MobileNav } from "~/components/mobile-nav";
import {
  accountQuery,
  approvalsQuery,
  computerQuery,
  profileQuery,
  sessionsQuery,
} from "~/lib/queries";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("leads the More sheet with Agents and MCP connectors, and keeps Settings in it", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionsQuery().queryKey, []);
  client.setQueryData(approvalsQuery().queryKey, []);
  client.setQueryData(computerQuery().queryKey, {
    state: "offline",
    managed: false,
    computer: null,
  } as never);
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
  const root = createRootRoute({
    component: () => (
      <MobileNav list={false} onShowList={() => {}} onHideList={() => {}} />
    ),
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
  fireEvent.click(await screen.findByRole("button", { name: "More" }));
  const agents = await screen.findByRole("link", { name: "Agents" });
  expect(agents.getAttribute("href")).toContain("dialog=agents");
  const connectors = screen.getByRole("link", { name: "MCP connectors" });
  expect(connectors.getAttribute("href")).toContain("dialog=apps");
  expect(agents.nextElementSibling).toBe(connectors);
  expect(
    screen.getByRole("link", { name: "Settings" }).getAttribute("href"),
  ).toContain("dialog=settings");
});
