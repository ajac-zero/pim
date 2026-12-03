// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WidgetBlock } from "~/components/widgets";
import { pim } from "~/lib/pim-api";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const view = (props: { chat?: string; streaming?: boolean; source: string }) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WidgetBlock
        source={props.source}
        chat={props.chat}
        streaming={props.streaming ?? false}
        fallback={<pre>CODE {props.source}</pre>}
      />
    </QueryClientProvider>,
  );

const upcoming = {
  id: "pim.schedule/upcoming",
  title: { en: "Coming up", es: "Próximamente" },
  empty: { en: "Nothing scheduled.", es: "Nada programado." },
  kind: "list" as const,
  items: [{ title: "Water the plants" }],
};

it("draws the widgets a reply names from the person's data as it is when they read it", async () => {
  const load = vi.spyOn(pim, "widgets").mockResolvedValue([upcoming]);
  view({ chat: "c1", source: "pim.schedule/upcoming\npim.schedule/upcoming" });
  expect(await screen.findByText("Water the plants")).toBeTruthy();
  expect(screen.getByText("Coming up")).toBeTruthy();
  // Each name once, however often it is written.
  expect(load).toHaveBeenCalledWith("c1", ["pim.schedule/upcoming"]);
});

it("waits for the reply to be whole before it asks for anything", () => {
  const load = vi.spyOn(pim, "widgets").mockResolvedValue([upcoming]);
  view({ chat: "c1", streaming: true, source: "pim.schedule/upcoming" });
  expect(load).not.toHaveBeenCalled();
});

it("shows the block as code with a note when a name isn't one the chat can show", async () => {
  vi.spyOn(pim, "widgets").mockResolvedValue([upcoming]);
  view({ chat: "c1", source: "pim.schedule/upcoming\npim.nope/none" });
  expect(await screen.findByText(/CODE pim.schedule/)).toBeTruthy();
  expect(screen.getByText("This widget couldn't be drawn:")).toBeTruthy();
});
