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
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { AppCard, AppsDialog } from "~/components/apps-dialog";
import { type ConnectedApp, type DirectoryApp, pim } from "~/lib/pim-api";
import { accountQuery, agentsQuery } from "~/lib/queries";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const gmail: DirectoryApp = {
  ref: "pim.apps/gmail",
  name: "Gmail",
  description: "Search and read email, and draft replies.",
  url: "https://gmailmcp.googleapis.com/mcp/v1",
  custom: false,
  icon: null,
  category: "productivity",
};

const connection = (
  app: DirectoryApp,
  state: string,
  extra: Partial<ConnectedApp> = {},
): ConnectedApp => ({
  id: app.ref.replace("/", "_"),
  app: app.ref,
  name: app.name,
  url: "",
  state,
  error: null,
  authUrl: null,
  agents: [],
  tools: [],
  ...extra,
});

/** The card's links and buttons, as the person sees them. */
function card(app: DirectoryApp, connected?: ConnectedApp) {
  const html = renderToStaticMarkup(
    <AppCard
      row={{ app, connection: connected }}
      usedBy={[]}
      isAdmin={false}
      busy={false}
      onConnect={() => {}}
      onDetails={() => {}}
      onDisconnect={() => {}}
      onChangeIcon={() => {}}
      onUnlist={() => {}}
    />,
  );
  const links = [...html.matchAll(/<a ([^>]*)>(.*?)<\/a>/g)].map(
    ([, attributes = "", text = ""]) => ({
      href: /href="([^"]*)"/.exec(attributes)?.[1],
      target: /target="([^"]*)"/.exec(attributes)?.[1],
      rel: /rel="([^"]*)"/.exec(attributes)?.[1],
      text: text.replace(/<[^>]*>/g, "").trim(),
    }),
  );
  const buttons = [...html.matchAll(/<button [^>]*>(.*?)<\/button>/g)].map(
    ([, text = ""]) => text.replace(/<[^>]*>/g, "").trim(),
  );
  return { html, links, buttons };
}

it("offers to connect an app, then sends you to sign in while it waits, and offers nothing once it is ready", () => {
  const offered = card(gmail);
  expect(offered.links).toEqual([]);
  expect(offered.buttons).toContain("Connect");
  const signingIn = card(
    gmail,
    connection(gmail, "authenticating", {
      authUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=x",
    }),
  );
  expect(signingIn.links).toEqual([
    expect.objectContaining({
      href: "https://accounts.google.com/o/oauth2/v2/auth?state=x",
      target: "_blank",
      rel: "noopener",
      text: "Sign in",
    }),
  ]);
  expect(signingIn.buttons).not.toContain("Connect");
  const ready = card(gmail, connection(gmail, "ready"));
  expect(ready.links).toEqual([]);
  expect(ready.buttons).not.toContain("Connect");
});

it("says why a connection failed, and connects it again", () => {
  const { html, links, buttons } = card(
    gmail,
    connection(gmail, "failed", {
      error: "Sign in again: Token has been expired or revoked.",
    }),
  );
  expect(links).toEqual([]);
  expect(buttons).toContain("Reconnect");
  expect(html).toContain("Sign in again: Token has been expired or revoked.");
  expect(html).toContain("Couldn&#x27;t connect");
});

/** The dialog over a connected Gmail that Ada works with. */
function dialog(connected: ConnectedApp) {
  let connections = [connected];
  vi.spyOn(pim, "appDirectory").mockResolvedValue([gmail]);
  vi.spyOn(pim, "apps").mockImplementation(async () => connections);
  vi.spyOn(pim, "connectorDetail").mockResolvedValue({
    hasCredential: true,
    discoveredTools: [
      {
        name: "send_email",
        description: "Sends a message.",
        annotations: { destructiveHint: true },
      },
    ],
  });
  const remove = vi.spyOn(pim, "removeApp").mockImplementation(async () => {
    connections = [];
    return { deleted: true };
  });
  const connect = vi
    .spyOn(pim, "connectApp")
    .mockResolvedValue({ id: "new", state: "ready" });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(accountQuery().queryKey, {
    username: "ada",
    role: "member",
  } as never);
  client.setQueryData(agentsQuery().queryKey, [
    { id: "agent-1", name: "Ada" },
  ] as never);
  const root = createRootRoute({
    component: () => <AppsDialog open onOpenChange={() => {}} />,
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
  return { remove, connect };
}

it("shows a connection's tools and who uses it, and disconnects only once confirmed", async () => {
  const { remove } = dialog(
    connection(gmail, "ready", {
      url: "https://gmailmcp.googleapis.com/mcp/v1?key=not-shown",
      agents: ["agent-1"],
      tools: [{ name: "send_email" }],
    }),
  );
  const yours = await screen.findByRole("region", {
    name: /Your connections/,
  });
  // By name, not the agent's id.
  within(yours).getByText("Used by Ada");
  fireEvent.click(
    within(yours).getByRole("button", { name: "Details of Gmail" }),
  );
  const details = await screen.findByRole("dialog", { name: "Gmail" });
  await within(details).findByText("send_email");
  within(details).getByText("Sends a message.");
  within(details).getByText("gmailmcp.googleapis.com");
  within(details).getByText("Signed in. The credential is stored encrypted.");
  expect(
    within(details).getByRole("link", { name: "Ada" }).getAttribute("href"),
  ).toContain("agent=agent-1");

  const disconnect = within(details).getByRole("button", {
    name: "Disconnect",
  });
  disconnect.focus();
  fireEvent.click(disconnect);
  const confirm = await screen.findByRole("alertdialog", {
    name: "Disconnect Gmail?",
  });
  const cancel = within(confirm).getByRole("button", { name: "Cancel" });
  expect(document.activeElement).toBe(cancel);
  fireEvent.click(cancel);
  await waitFor(() => expect(document.activeElement).toBe(disconnect));
  expect(remove).not.toHaveBeenCalled();

  fireEvent.click(disconnect);
  fireEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "Disconnect",
    }),
  );
  await waitFor(() => expect(remove).toHaveBeenCalledOnce());
  // Read again, it is offered to connect and its details are gone.
  await screen.findByRole("button", { name: "Connect" });
  expect(screen.queryByRole("dialog", { name: "Gmail" })).toBeNull();
});

it("asks before reconnecting a connection that has tools to forget", async () => {
  const { connect } = dialog(
    connection(gmail, "failed", {
      error: "Sign in again.",
      tools: [{ name: "send_email" }],
    }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Reconnect" }));
  const confirm = await screen.findByRole("alertdialog", {
    name: "Reconnect Gmail?",
  });
  expect(connect).not.toHaveBeenCalled();
  fireEvent.click(within(confirm).getByRole("button", { name: "Reconnect" }));
  await waitFor(() => expect(connect).toHaveBeenCalledWith(gmail.ref));
});
