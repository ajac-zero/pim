// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Composer } from "~/components/chat/composer";
import { ComposeError, chatComposers } from "~/lib/chat-composers";
import { computerQuery } from "~/lib/queries";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";
const png = { name: "sky.png", mime: "image/png", data: PNG };
// What Pim hands over once it has checked a draft: every attachment's bytes as base64.
const json = {
  name: "pick.json",
  mime: "application/json",
  data: btoa('{"x":1}'),
};

const open = (computer: { state: "online" | "none"; managed: boolean }) => {
  // Nothing answers, so the uploads that follow attaching a file wait for good.
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.stubGlobal(
    "URL",
    Object.assign(URL, {
      createObjectURL: () => "blob:x",
      revokeObjectURL: () => {},
    }),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(computerQuery().queryKey, computer as never);
  render(
    <QueryClientProvider client={client}>
      <Composer busy={false} onSend={() => {}} session="chat-1" uploads />
    </QueryClientProvider>,
  );
  return screen.getByRole("textbox") as HTMLTextAreaElement;
};

it("takes an app's draft as the person's own would be taken: text after theirs, files as attachments, named for the app, with the box focused", async () => {
  const box = open({ state: "online", managed: false });
  await act(async () => {
    box.focus();
  });
  await act(async () => {
    const typed = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    typed?.call(box, "My words");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  (document.activeElement as HTMLElement).blur();
  act(() => {
    chatComposers.add("chat-1", {
      from: "Sketchpad",
      text: "Darker sky",
      attachments: [png, json],
    });
  });
  expect(box.value).toBe("My words\n\nDarker sky");
  expect(screen.getByText("Added from Sketchpad")).toBeTruthy();
  expect(screen.getByTitle("sky.png (Added from Sketchpad)")).toBeTruthy();
  expect(screen.getByTitle("pick.json (Added from Sketchpad)")).toBeTruthy();
  expect(document.activeElement).toBe(box);
});

it("refuses a draft it cannot hold whole, adding nothing, and refuses one for a chat it is not", async () => {
  // With no computer, only pictures a model sees are held; the model here is not known to see them.
  const box = open({ state: "none", managed: false });
  expect(() =>
    chatComposers.add("chat-1", {
      from: "Sketchpad",
      text: "Hello",
      attachments: [json],
    }),
  ).toThrow(ComposeError);
  act(() => {
    chatComposers.add("chat-1", {
      from: "Sketchpad",
      text: "Hello",
      attachments: [],
    });
  });
  expect(box.value).toBe("Hello");
  expect(screen.queryByText(/pick\.json/)).toBeNull();
  expect(() =>
    chatComposers.add("another", {
      from: "Sketchpad",
      text: "x",
      attachments: [],
    }),
  ).toThrow(expect.objectContaining({ code: "unavailable" }));
});
