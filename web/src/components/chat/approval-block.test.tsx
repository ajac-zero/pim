// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApprovalBlock } from "~/components/chat/items";
import type { Approval } from "~/lib/pim-api";

// The renderer has tests of its own (and needs a router); here it only shows what it was given.
vi.mock("~/components/chat/markdown-lazy", () => ({
  Markdown: ({ text }: { text: string }) => <div data-markdown>{text}</div>,
}));

const decide = vi.fn();
vi.mock("~/lib/pim-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/pim-api")>()),
  pim: {
    ...(await importOriginal<typeof import("~/lib/pim-api")>()).pim,
    decide: (...args: unknown[]) => decide(...args),
    agents: () => Promise.resolve([]),
  },
}));

afterEach(() => {
  cleanup();
  decide.mockReset();
});

const approval = (overrides: Partial<Approval> = {}): Approval => ({
  id: "ap1",
  session: "chat",
  action: "connector:call",
  tool: "connector:call",
  args: { service: "Gmail", tool: "send_message" },
  summary: "Gmail asks you to approve send_message",
  status: "pending",
  note: null,
  result: null,
  createdAt: Date.now(),
  decidedAt: null,
  callId: "c1",
  expiresAt: null,
  ...overrides,
});

const elicited = approval({
  action: "connector:elicit",
  tool: null,
  elicitation: {
    message: "**Send** this email to dana@example.com?",
    choices: [
      { value: "ALLOW_ONCE", label: "Allow once" },
      { value: "ALLOW_TOOL_ALWAYS", label: "Always allow this tool" },
      { value: "DENY_ONCE", label: "Don't allow" },
    ],
  },
});

const show = (a: Approval) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ApprovalBlock approval={a} />
    </QueryClientProvider>,
  );

it("shows what a service asks in its own words, with its choices in place of Approve and Deny", async () => {
  const { container } = show(elicited);
  // The server's message goes through the Markdown renderer as it sent it.
  expect(
    container.querySelector("[data-part=elicitation] [data-markdown]")
      ?.textContent,
  ).toBe("**Send** this email to dana@example.com?");
  // Refusing first, then the ways to allow, in the order the server sent them.
  expect(
    [...container.querySelectorAll("button[data-choice]")].map((b) => [
      b.getAttribute("data-choice"),
      b.textContent,
    ]),
  ).toEqual([
    ["DENY_ONCE", "Don't allow"],
    ["ALLOW_ONCE", "Allow once"],
    ["ALLOW_TOOL_ALWAYS", "Always allow this tool"],
  ]);
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
});

it("sends the value of the choice taken: an allowing one approves with it, Don't allow denies with it", async () => {
  decide.mockResolvedValue({ ...elicited, status: "approved" });
  show(elicited);
  fireEvent.click(
    screen.getByRole("button", { name: "Always allow this tool" }),
  );
  await waitFor(() =>
    expect(decide).toHaveBeenCalledWith(
      "ap1",
      "approve",
      false,
      "ALLOW_TOOL_ALWAYS",
    ),
  );
  decide.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Don't allow" }));
  await waitFor(() =>
    expect(decide).toHaveBeenCalledWith("ap1", "deny", false, "DENY_ONCE"),
  );
});

it("keeps the Approve and Deny of every other approval", async () => {
  show(approval());
  expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  expect(document.querySelector("[data-part=elicitation]")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(decide).toHaveBeenCalledWith("ap1", "approve"));
});
