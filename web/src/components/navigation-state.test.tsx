// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useNavigationState } from "./app-sidebar";

vi.mock("~/lib/queries", async (original) => {
  const queries = await original<typeof import("~/lib/queries")>();
  const empty = (key: string) => () => ({
    queryKey: [key],
    queryFn: async () => [],
    enabled: false,
  });
  return {
    ...queries,
    approvalsQuery: empty("approvals"),
    notificationsQuery: empty("notifications"),
    accountQuery: empty("account"),
    profileQuery: empty("profile"),
    computerQuery: empty("computer"),
  };
});
vi.mock("~/components/triggers", () => ({ useTriggersAvailable: () => false }));
afterEach(cleanup);

it.each(["online", "offline", "none"])(
  "offers Terminal for a %s headless managed computer only when online",
  (state) => {
    const client = new QueryClient();
    client.setQueryData(["computer"], {
      state,
      managed: true,
      computer: { screen: false, desktop: false, hostname: "unkernel" },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(useNavigationState, { wrapper });
    expect(result.current.hasTerminal).toBe(state === "online");
    client.clear();
  },
);
