import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AppCard } from "~/components/apps-dialog";
import type { ConnectedApp, DirectoryApp } from "~/lib/pim-api";

const gmail: DirectoryApp = {
  ref: "pim.apps/gmail",
  name: "Gmail",
  description: "Search and read email, and draft replies.",
  url: "https://gmailmcp.googleapis.com/mcp/v1self",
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
      isAdmin={false}
      busy={false}
      onConnect={() => {}}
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
