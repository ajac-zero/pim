// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AssistantMessage } from "~/components/chat/items";
import type { MessageItem } from "~/lib/openresponses";

const markdownRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("~/components/chat/markdown-lazy", () => ({
  Markdown: ({ text }: { text: string }) => {
    markdownRenders.count += 1;
    return <span>{text}</span>;
  },
}));

afterEach(cleanup);

const item: MessageItem = {
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text: "Hello" }],
};

const neon = { provider: "ai-gateway", model: "gemini-4-neon" };
const sol = { provider: "openai", model: "gpt-6-sol" };

const show = (
  provenance: Parameters<typeof AssistantMessage>[0]["provenance"],
) => render(<AssistantMessage item={item} provenance={provenance} />);

it("labels a message with the model that emitted it and counts the others behind it", () => {
  const { container } = show({
    emitter: neon,
    contributors: [sol, neon],
    complete: true,
  });
  const badge = container.querySelector("[data-model]");
  expect(badge?.textContent).toBe("gemini-4-neon +1");
  expect(badge?.getAttribute("data-model")).toBe("ai-gateway/gemini-4-neon");
});

it("says the model is unknown for a message that recorded none, instead of naming one", () => {
  show({ emitter: null, contributors: [], complete: false });
  expect(screen.getByText("Model unknown")).toBeTruthy();
});

it("shows no label for a message with no provenance, as in a public link's copy", () => {
  const { container } = show(undefined);
  expect(container.querySelector("[data-model]")).toBeNull();
});

it("opens its list of models on a tap, as touch has no hover, and says when steps are unknown", () => {
  const { container } = show({
    emitter: neon,
    contributors: [sol, neon],
    complete: false,
  });
  expect(screen.queryByText("Sent by ai-gateway/gemini-4-neon")).toBeNull();
  fireEvent.click(container.querySelector("[data-model]") as Element);
  expect(screen.getByText("Sent by ai-gateway/gemini-4-neon")).toBeTruthy();
  expect(screen.getByText("Also worked on it: openai/gpt-6-sol")).toBeTruthy();
  expect(
    screen.getByText("Some steps before it have no recorded model."),
  ).toBeTruthy();
});

it("opens on hover by mouse", () => {
  const { container } = show({
    emitter: null,
    contributors: [],
    complete: false,
  });
  const badge = container.querySelector("[data-model]") as Element;
  fireEvent.pointerEnter(badge, { pointerType: "mouse" });
  expect(screen.getByText("This message has no recorded model.")).toBeTruthy();
});

it("does not redraw when rerendered with the same direct text, but does for a fresh item wrapper", () => {
  markdownRenders.count = 0;
  const forkMessage = vi.fn(async () => {});
  const { rerender } = render(
    <AssistantMessage
      text="Memo body"
      messageId="m-1"
      onForkMessage={forkMessage}
    />,
  );
  const afterFirst = markdownRenders.count;
  expect(afterFirst).toBeGreaterThan(0);

  // Same primitive text and stable callbacks: the memo holds.
  rerender(
    <AssistantMessage
      text="Memo body"
      messageId="m-1"
      onForkMessage={forkMessage}
    />,
  );
  expect(markdownRenders.count).toBe(afterFirst);

  // A fresh item object is a changed prop, as the old callers passed.
  rerender(
    <AssistantMessage
      item={{
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Memo body" }],
      }}
      messageId="m-1"
      onForkMessage={forkMessage}
    />,
  );
  expect(markdownRenders.count).toBeGreaterThan(afterFirst);
});

it("stays open when a mouse that hovered it clicks it", () => {
  const { container } = show({
    emitter: neon,
    contributors: [neon],
    complete: true,
  });
  const badge = container.querySelector("[data-model]") as Element;
  fireEvent.pointerEnter(badge, { pointerType: "mouse" });
  fireEvent.click(badge);
  expect(screen.getByText("Sent by ai-gateway/gemini-4-neon")).toBeTruthy();
});
