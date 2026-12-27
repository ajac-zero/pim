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
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpDialog } from "~/components/mcp-dialog";
import {
  admin,
  type ConnectedApp,
  type DirectoryApp,
  pim,
} from "~/lib/pim-api";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const listed = (ref: string, name: string, url: string | null) =>
  ({
    ref,
    name,
    description: `${name} description`,
    url,
    custom: false,
    icon: null,
    category: null,
  }) satisfies DirectoryApp;

const directory = [
  listed("pim.apps/linear", "Linear", "https://mcp.linear.app/mcp"),
  listed("pim.apps/notion", "Notion", "https://mcp.notion.com/mcp"),
  listed("spotify/spotify", "Spotify", null),
];

const connection = (
  extra: Partial<ConnectedApp> & { id: string; name: string },
): ConnectedApp => ({
  app: null,
  url: "https://mcp.example.com/mcp",
  state: "ready",
  error: null,
  authUrl: null,
  agents: [],
  tools: [],
  ...extra,
});

const linear = connection({
  id: "cn_linear",
  name: "Linear",
  app: "pim.apps/linear",
  url: "https://mcp.linear.app/mcp?token=sekret",
  agents: ["ag_1"],
  tools: [{ name: "list_issues" }],
});

let servers: ConnectedApp[];

beforeEach(() => {
  servers = [linear];
  vi.spyOn(pim, "account").mockResolvedValue({
    username: "ada",
    role: "member",
  } as never);
  vi.spyOn(pim, "appDirectory").mockResolvedValue(directory);
  vi.spyOn(pim, "apps").mockImplementation(async () => [...servers]);
  vi.spyOn(pim, "agents").mockResolvedValue([
    { id: "ag_1", name: "Juniper", default: true },
  ] as never);
  vi.spyOn(pim, "agentPermissions").mockResolvedValue([
    {
      app: "cn_linear",
      tool: "list_issues",
      description: "Lists your issues.",
      readOnly: true,
      destructive: false,
    },
  ] as never);
  vi.stubGlobal(
    "confirm",
    vi.fn(() => true),
  );
  vi.stubGlobal("open", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

function setup() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRootRoute({
    component: () => <McpDialog open onOpenChange={() => {}} />,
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
}

const list = () => screen.findByRole("navigation", { name: "MCP servers" });

it("lists MCP servers with where they stand, and shows one's tools and agents without its address's secrets", async () => {
  servers = [
    linear,
    connection({
      id: "cn_old",
      name: "Old server",
      state: "failed",
      error: "Sign in again: expired",
    }),
    // A connector Pim implements itself has no server address.
    connection({ id: "cn_spotify", name: "Spotify", url: "" }),
  ];
  setup();
  const nav = await list();
  const first = await within(nav).findByRole("button", { name: /Linear/ });
  expect(first.textContent).toContain("Connected");
  expect(first.textContent).toContain("Tools: 1");
  expect(
    within(nav).getByRole("button", { name: /Old server/ }).textContent,
  ).toContain("Couldn't connect");
  expect(within(nav).queryByRole("button", { name: /Spotify/ })).toBeNull();

  // The first is shown on wide screens before anything is chosen.
  await screen.findByText("Lists your issues.");
  expect(screen.getByText("list_issues")).toBeTruthy();
  expect(screen.getByText("Read-only")).toBeTruthy();
  expect(screen.getByText("Used by Juniper")).toBeTruthy();
  expect(screen.getByText("mcp.linear.app")).toBeTruthy();
  expect(document.body.innerHTML).not.toContain("sekret");

  // One this Pim doesn't list can only be disconnected.
  fireEvent.click(within(nav).getByRole("button", { name: /Old server/ }));
  expect(screen.getByRole("alert").textContent).toBe("Sign in again: expired");
  expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
  expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
});

it("disconnects only once confirmed, and the list follows", async () => {
  const remove = vi.spyOn(pim, "removeApp").mockImplementation(async () => {
    servers = [];
    return { deleted: true };
  });
  vi.mocked(confirm).mockReturnValueOnce(false);
  setup();
  const button = await screen.findByRole("button", { name: "Disconnect" });
  fireEvent.click(button);
  expect(vi.mocked(confirm).mock.calls[0]?.[0]).toContain("Disconnect Linear?");
  expect(remove).not.toHaveBeenCalled();

  fireEvent.click(button);
  await screen.findByText("No MCP servers connected yet.");
  expect(remove).toHaveBeenCalledWith("cn_linear");
});

it("connects a listed server and offers its sign-in", async () => {
  const connect = vi.spyOn(pim, "connectApp").mockImplementation(async () => {
    servers = [
      linear,
      connection({
        id: "cn_notion",
        name: "Notion",
        app: "pim.apps/notion",
        state: "authenticating",
        authUrl: "https://auth.notion.com/authorize?state=x",
      }),
    ];
    return {
      id: "cn_notion",
      state: "authenticating",
      authUrl: "https://auth.notion.com/authorize?state=x",
    };
  });
  setup();
  await within(await list()).findByRole("button", { name: /Linear/ });
  fireEvent.click(screen.getByRole("button", { name: "Add server" }));
  // Connected ones and connectors that aren't MCP servers aren't offered.
  expect(screen.queryByRole("button", { name: "Connect Linear" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Connect Spotify" })).toBeNull();
  // Only the admin lists a new server.
  expect(
    screen.queryByRole("button", { name: "Add a server that isn't listed" }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Connect Notion" }));

  const signIn = await screen.findByRole("link", { name: "Sign in" });
  expect(connect).toHaveBeenCalledWith("pim.apps/notion");
  expect(signIn.getAttribute("href")).toBe(
    "https://auth.notion.com/authorize?state=x",
  );
  expect(open).toHaveBeenCalledWith(
    "https://auth.notion.com/authorize?state=x",
    "_blank",
    "noopener",
  );
  expect(toast.success).not.toHaveBeenCalled();
});

it("reconnects a failed server only once confirmed, and reports one whose tools couldn't be read", async () => {
  // With no tools or agents left, something may still be watching it.
  servers = [
    {
      ...linear,
      state: "failed",
      error: "Token revoked",
      tools: [],
      agents: [],
    },
  ];
  // A server that needs no sign-in answers `ready` even when reading it failed.
  const connect = vi.spyOn(pim, "connectApp").mockResolvedValue({
    id: "cn_linear",
    state: "ready",
    error: "The connector answered 500",
  });
  vi.mocked(confirm).mockReturnValueOnce(false);
  setup();
  const button = await screen.findByRole("button", { name: "Reconnect" });
  fireEvent.click(button);
  expect(vi.mocked(confirm).mock.calls[0]?.[0]).toContain(
    "anything watching it stops",
  );
  expect(connect).not.toHaveBeenCalled();

  fireEvent.click(button);
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("The connector answered 500"),
  );
  expect(connect).toHaveBeenCalledWith("pim.apps/linear");
  expect(toast.success).not.toHaveBeenCalled();
});

it("lets the admin list a server, but not one with a password in its address", async () => {
  servers = [];
  vi.mocked(pim.account).mockResolvedValue({
    username: "ada",
    role: "admin",
  } as never);
  const add = vi
    .spyOn(admin, "addApp")
    .mockResolvedValue({ app: { id: "custom/acme" } });
  setup();
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Add a server that isn't listed",
    }),
  );
  fireEvent.change(screen.getByPlaceholderText("Linear"), {
    target: { value: "Acme" },
  });
  const url = screen.getByPlaceholderText("https://mcp.linear.app/mcp");
  fireEvent.change(url, {
    target: { value: "https://ada:hunter2@mcp.acme.test/mcp" },
  });
  fireEvent.submit(url.closest("form") as HTMLFormElement);
  expect(toast.error).toHaveBeenCalledWith(
    "Leave usernames and passwords out of the address.",
  );
  expect(add).not.toHaveBeenCalled();

  fireEvent.change(url, { target: { value: "https://mcp.acme.test/mcp" } });
  fireEvent.submit(url.closest("form") as HTMLFormElement);
  await waitFor(() =>
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://mcp.acme.test/mcp" }),
    ),
  );
});

// No stylesheet applies here, so this reads the class that hides a pane on phones.
const hiddenOnPhones = (element: Element) =>
  element.closest(".max-sm\\:hidden") !== null;

it("shows on phones that the servers are loading", async () => {
  vi.mocked(pim.apps).mockReturnValue(new Promise(() => {}));
  setup();
  const loading = await screen.findByRole("status");
  expect(loading.textContent).toBe("Loading…");
  expect(hiddenOnPhones(loading)).toBe(false);
});

it.each(["apps", "appDirectory"] as const)(
  "shows on phones that %s failed to load, and tries again",
  async (request) => {
    vi.mocked(pim[request]).mockRejectedValueOnce(new Error("offline"));
    setup();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load your MCP servers.");
    expect(hiddenOnPhones(alert)).toBe(false);

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    const server = await within(await list()).findByRole("button", {
      name: /Linear/,
    });
    expect(screen.queryByRole("alert")).toBeNull();
    // Loaded, the list has the phone's screen until a server is chosen.
    expect(hiddenOnPhones(server)).toBe(false);
    expect(
      hiddenOnPhones(screen.getByRole("heading", { name: "Linear" })),
    ).toBe(true);
  },
);
