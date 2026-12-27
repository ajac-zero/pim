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
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NewChatDialog } from "~/components/new-chat";
import type { Agent, Session } from "~/lib/pim-api";
import { agentsQuery, sessionsQuery } from "~/lib/queries";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const agent = (id: string, name: string, isDefault: boolean) =>
  ({
    id,
    name,
    role: name,
    description: "",
    icon: null,
    symbol: null,
    color: null,
    default: isDefault,
  }) as Agent;

const chat = (id: string, chatAgent: Session["agent"]): Session => ({
  id,
  title: id,
  createdAt: 1,
  updatedAt: 1,
  busy: false,
  responseAt: null,
  unread: false,
  agent: chatAgent,
});

/** New chat open over the page at `path`, with the person's agents and chats. */
async function open(
  agents: Agent[],
  sessions: Session[] = [],
  path = "/chat/$sessionId",
  url = "/",
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 404 })),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(agentsQuery().queryKey, agents);
  client.setQueryData(sessionsQuery().queryKey, sessions);
  const root = createRootRoute({
    component: () => <NewChatDialog open onOpenChange={() => {}} />,
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path }),
    ]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const withAgents = [
  agent("p_ada", "Ada", false),
  agent("p_rowan", "Rowan", true),
];

it("starts with your default agent wherever it is in the list, when no chat is open", async () => {
  await open(withAgents, [], "/");
  expect(await screen.findByText("New chat with Rowan")).toBeTruthy();
});

it("starts with the open chat's agent when there is one", async () => {
  await open(
    withAgents,
    [chat("c1", { id: "p_ada", name: "Ada" })],
    "/chat/$sessionId",
    "/chat/c1",
  );
  expect(await screen.findByText("New chat with Ada")).toBeTruthy();
});

it("falls back to your default agent when the open chat is a temporary agent's, which isn't one of yours", async () => {
  await open(
    withAgents,
    [chat("c1", { id: "temporary", name: "Runner", temporary: true })],
    "/chat/$sessionId",
    "/chat/c1",
  );
  expect(await screen.findByText("New chat with Rowan")).toBeTruthy();
});

it("clears the saved draft when a message is submitted", async () => {
  // The new chat is followed over a socket, which no server answers here.
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      readyState = 0;
      send() {}
      close() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/sessions") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            id: "s_new",
            title: null,
            createdAt: 1,
            updatedAt: 1,
            responseAt: null,
            busy: false,
            unread: false,
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.includes("/api/sessions/s_new/messages") &&
        init?.method === "POST"
      ) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(agentsQuery().queryKey, withAgents);
  client.setQueryData(sessionsQuery().queryKey, []);
  const root = createRootRoute({
    component: () => <NewChatDialog open onOpenChange={() => {}} />,
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/" }),
      createRoute({ getParentRoute: () => root, path: "/chat/$sessionId" }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  const box = (await screen.findByPlaceholderText(
    "Message Rowan…",
  )) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: "Hello from modal" } });
  expect(box.value).toBe("Hello from modal");

  const form = box.closest("form");
  expect(form).toBeTruthy();
  if (form) fireEvent.submit(form);

  await waitFor(() => {
    expect(router.state.location.pathname).toBe("/chat/s_new");
  });
  unmount();

  // Reopen the New chat modal: the submitted message must not linger as a draft.
  const router2 = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/" }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router2} />
    </QueryClientProvider>,
  );
  const reopened = (await screen.findByPlaceholderText(
    "Message Rowan…",
  )) as HTMLTextAreaElement;
  expect(reopened.value).toBe("");
});
