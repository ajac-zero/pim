// @vitest-environment happy-dom

import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { InstalledAppLinks } from "~/components/installed-app-links";
import { TooltipProvider } from "~/components/ui/tooltip";

const state = vi.hoisted(() => ({
  data: [] as { id: string; title: string }[],
  isError: false,
  refetch: vi.fn(),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => state,
  queryOptions: (options: unknown) => options,
}));
afterEach(() => {
  cleanup();
  state.data = [];
  state.isError = false;
  vi.clearAllMocks();
});
async function show(showTitles = false, onOpen?: () => void) {
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <InstalledAppLinks showTitles={showTitles} onOpen={onOpen} />
      </TooltipProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/" }),
      createRoute({
        getParentRoute: () => root,
        path: "/computer-apps/$appId",
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);
}

it("opens installed apps directly in separate windows", async () => {
  state.data = [
    { id: "scratchpad", title: "Scratchpad" },
    { id: "planner", title: "Trip planner" },
  ];
  await show();
  for (const app of state.data) {
    const link = screen.getByRole("link", { name: app.title });
    expect(link.getAttribute("href")).toBe(`/computer-apps/${app.id}`);
    expect(link.getAttribute("target")).toBe(`computer-app-${app.id}`);
    expect(link.getAttribute("rel")).toContain("noopener");
  }
  expect(screen.queryByRole("link", { name: "Apps" })).toBeNull();
});

it("offers retry when installed apps cannot be loaded", async () => {
  state.isError = true;
  await show();
  fireEvent.click(
    screen.getByRole("button", { name: "Computer apps unavailable" }),
  );
  expect(state.refetch).toHaveBeenCalledOnce();
});

it("shows no launcher or gallery when no apps are installed", async () => {
  await show();
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});

it("shows app titles in the mobile menu and closes it when opening an app", async () => {
  state.data = [{ id: "scratchpad", title: "Scratchpad" }];
  const close = vi.fn();
  await show(true, close);
  const link = screen.getByRole("link", { name: "Scratchpad" });
  expect(link.textContent).toContain("Scratchpad");
  // Only the menu closing is under test: don't let happy-dom open the app's window and fetch its page. On the document, so the link's own handlers have run first.
  document.addEventListener("click", (event) => event.preventDefault(), {
    once: true,
  });
  fireEvent.click(link);
  expect(close).toHaveBeenCalledOnce();
});
