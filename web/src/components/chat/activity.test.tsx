// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActivityBox, ChatActionIcons } from "~/components/chat/activity";
import { writeSummaryOpen } from "~/components/chat/activity-toggle";
import { I18nProvider } from "~/components/i18n";

vi.mock("~/components/run-activity", () => ({ ChatRunActivity: () => null }));
vi.mock("~/components/chat/terminal-dialog", () => ({
  TerminalDialog: () => null,
  useTerminal: () => ({ commands: [] }),
}));

// The icons that show without the chat's data; the link, compact, context and cost ones wait for it.
const ICONS = ["Copy conversation as Markdown", "Pin to tabs", "Copy chat ID"];

function mount(ui: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, enabled: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => "en", setItem: () => {} });
});

afterEach(() => {
  act(() => writeSummaryOpen(false));
  cleanup();
  vi.unstubAllGlobals();
});

it("renders the chat's action icons on their own, for the conversation header", () => {
  mount(<ChatActionIcons sessionId="chat" className="hidden sm:flex" />);
  for (const label of ICONS)
    expect(screen.getByRole("button", { name: label })).toBeTruthy();
});

it("keeps the icons in the options box only for narrow screens", () => {
  act(() => writeSummaryOpen(true));
  mount(<ActivityBox sessionId="chat" entries={0} settled />);
  const copy = screen.getByRole("button", {
    name: "Copy conversation as Markdown",
  });
  // From `sm:` up the header shows them, so the box's row is hidden there.
  expect(copy.closest(".sm\\:hidden")).not.toBeNull();
  expect(screen.getAllByRole("button", { name: "Copy chat ID" }).length).toBe(
    1,
  );
  // The rest of the box stays.
  expect(screen.getByRole("button", { name: /terminal/i })).toBeTruthy();
  expect(screen.getByText("Summary")).toBeTruthy();
});
