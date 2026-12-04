import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AgentToolRow } from "~/components/agent-settings";
import { ContactMap } from "~/components/contact-map";
import { WorkspaceFallbacks } from "~/components/settings-dialog";
import type { Agent, ModelSettings, ToolPermissionInfo } from "~/lib/pim-api";
import { agentsQuery, modelFallbacksQuery } from "~/lib/queries";

it("draws every contact and brings out the chosen agent's", () => {
  const look = { icon: null, symbol: null, color: null, contacts: [] };
  const agents = [
    { ...look, id: "p_major", name: "Major", majordomo: true },
    { ...look, id: "p_rowan", name: "Rowan", contacts: ["p_kit"] },
    { ...look, id: "p_kit", name: "Kit", contacts: ["p_rowan", "p_ash"] },
    { ...look, id: "p_ash", name: "Ash" },
  ] as unknown as Agent[];
  const client = new QueryClient();
  client.setQueryData(agentsQuery().queryKey, agents);
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ContactMap selected="p_rowan" onSelect={() => {}} />
    </QueryClientProvider>,
  );
  // Every contact has a line, not only the chosen agent's.
  expect(html.match(/<title>/g)).toHaveLength(3);
  expect(html).toContain("Kit hands tasks to Ash.");
  expect(html).toContain('aria-label="Kit. Hands tasks to Rowan, Ash"');
  // Rowan hands tasks to Kit, but not to Ash, though Kit does.
  expect(html).toContain('aria-label="Stop Rowan handing tasks to Kit"');
  expect(html).toContain('aria-label="Have Rowan hand tasks to Ash"');
  // Only Ash, with no line to or from Rowan, is greyed out.
  expect(html.match(/opacity-40/g)).toHaveLength(1);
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
