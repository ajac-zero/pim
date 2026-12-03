// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ComputerAppView } from "~/components/computer-app";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it("isolates the frame and admits file calls only from that frame's opaque origin", async () => {
  const calls = vi.fn().mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          id: "id",
          title: "Static editor",
          entry: "index.html",
          assetBase: "/assets/",
          identity: "code",
          documentRoot: "/workspace/docs",
          requested: [],
          grants: [],
        }),
      ),
  );
  vi.stubGlobal("fetch", calls);
  const child = { postMessage: vi.fn() };
  vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue(
    child as unknown as Window,
  );
  render(<ComputerAppView appId="id" document="/workspace/docs/test.md" />);
  const frame = (await screen.findByTitle(
    "Static editor",
  )) as HTMLIFrameElement;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.src).toContain("path=%2Fworkspace%2Fdocs%2Ftest.md");
  expect(frame.src).toContain("root=%2Fworkspace%2Fdocs");
  const data = {
    type: "pim:files:call",
    id: 1,
    op: "read",
    args: { path: "/workspace/docs/test.md" },
  };
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", { source: null, origin: "null", data }),
    );
    window.dispatchEvent(
      new MessageEvent("message", { source: window, origin: "null", data }),
    );
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        origin: location.origin,
        data,
      }),
    );
  });
  expect(calls).toHaveBeenCalledTimes(1);
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        origin: "null",
        data: { ...data, op: "shell" },
      }),
    );
  });
  expect(calls).toHaveBeenCalledTimes(1);
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        origin: "null",
        data,
      }),
    );
  });
  await waitFor(() => expect(calls).toHaveBeenCalledTimes(2));
  expect(calls.mock.calls[1]?.[0]).toBe("/api/computer-apps/id/files/read");
  expect(JSON.parse(calls.mock.calls[1]?.[1].body)).toEqual({
    args: data.args,
    identity: "code",
  });
});

it("keeps its file-access grant working in the canvas, with the canvas's tabs and a way to close", async () => {
  const app = {
    id: "id",
    title: "Static editor",
    entry: "index.html",
    assetBase: "/assets/",
    identity: "code",
    documentRoot: "/workspace/docs",
    requested: ["files:read"],
    grants: [] as string[],
  };
  const calls = vi.fn().mockImplementation(async (path: string) => {
    if (path.endsWith("/grants")) app.grants = ["files:read"];
    return new Response(JSON.stringify(app));
  });
  vi.stubGlobal("fetch", calls);
  const onClose = vi.fn();
  render(
    <ComputerAppView
      appId="id"
      onClose={onClose}
      tabs={<div role="tablist">tabs</div>}
    />,
  );
  await screen.findByTitle("Static editor");
  expect(screen.getByRole("tablist")).toBeTruthy();
  expect(screen.getByText("read files in /workspace/docs")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  await waitFor(() =>
    expect(calls).toHaveBeenCalledWith(
      "/api/computer-apps/id/grants",
      expect.objectContaining({ method: "POST" }),
    ),
  );
  expect(
    JSON.parse(
      calls.mock.calls.find(([path]) => path.endsWith("/grants"))?.[1].body,
    ),
  ).toEqual({
    capabilities: ["files:read"],
    reviewed: { identity: "code", documentRoot: "/workspace/docs" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

// What an app that asks for chat access is shown and may do, beside a chat and on a page of its own.
const chatApp = (extra: Record<string, unknown> = {}) => ({
  id: "id",
  title: "Sketchpad",
  entry: "index.html",
  assetBase: "/assets/",
  identity: "code",
  documentRoot: null,
  requested: ["chat:compose", "chat:send"],
  grants: ["chat:compose", "chat:send"],
  grantedIdentity: "code",
  ...extra,
});
const mountChatApp = async (
  respond: (path: string, body: Record<string, unknown>) => Response,
  props: { chat?: string; app?: object } = {},
) => {
  const calls = vi
    .fn()
    .mockImplementation(async (path: string, init?: { body: string }) =>
      path === "/api/computer-apps/id"
        ? new Response(JSON.stringify(props.app ?? chatApp()))
        : respond(path, JSON.parse(init?.body ?? "{}")),
    );
  vi.stubGlobal("fetch", calls);
  const child = { postMessage: vi.fn() };
  vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue(
    child as unknown as Window,
  );
  render(<ComputerAppView appId="id" chat={props.chat} />);
  const frame = (await screen.findByTitle("Sketchpad")) as HTMLIFrameElement;
  let id = 0;
  const call = (
    op: "compose" | "send",
    args: object = { text: "hi" },
    source: unknown = frame.contentWindow,
    origin = "null",
  ) => {
    const number = ++id;
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: source as Window,
          origin,
          data: { type: "pim:chat:call", id: number, op, args },
        }),
      );
    });
    return number;
  };
  const reply = (id: number) =>
    waitFor(() => {
      const found = child.postMessage.mock.calls.find(
        ([message]) => message.type === "pim:chat:reply" && message.id === id,
      );
      expect(found).toBeTruthy();
      return found?.[0];
    });
  return { calls, child, call, reply };
};
const checked = {
  title: "Sketchpad",
  text: "Darker sky",
  attachments: [{ name: "a.png", mime: "image/png", data: "AAAA" }],
};

it("adds what an app composes to the message box of the chat beside it, as a draft, and says which chat's it was", async () => {
  const { chatComposers } = await import("~/lib/chat-composers");
  const add = vi.fn();
  const unregister = chatComposers.register("chat-1", add);
  const { calls, call, reply } = await mountChatApp(
    () => new Response(JSON.stringify(checked)),
    { chat: "chat-1" },
  );
  const id = call("compose", {
    text: "Darker sky",
    attachments: checked.attachments,
    send: false,
  });
  expect(await reply(id)).toEqual({
    type: "pim:chat:reply",
    id,
    value: { delivered: "draft" },
  });
  // Pim is asked to check it as this code, for this chat; the frame's own extra fields do not go along.
  expect(calls.mock.calls.at(-1)?.[0]).toBe(
    "/api/computer-apps/id/chat/compose",
  );
  expect(JSON.parse(calls.mock.calls.at(-1)?.[1].body)).toEqual({
    args: { text: "Darker sky", attachments: checked.attachments },
    identity: "code",
    session: "chat-1",
  });
  expect(add).toHaveBeenCalledExactlyOnceWith({
    from: "Sketchpad",
    text: "Darker sky",
    attachments: checked.attachments,
  });
  unregister();
});

it("sends for the person only on send: true, to the chat beside it, and puts nothing in the message box", async () => {
  const { chatComposers } = await import("~/lib/chat-composers");
  const add = vi.fn();
  const unregister = chatComposers.register("chat-1", add);
  const { calls, call, reply } = await mountChatApp(
    () => new Response(JSON.stringify({ delivered: "sent" }), { status: 202 }),
    { chat: "chat-1" },
  );
  const id = call("send", { text: "Ask now", send: true });
  expect((await reply(id)).value).toEqual({ delivered: "sent" });
  expect(calls.mock.calls.at(-1)?.[0]).toBe("/api/computer-apps/id/chat/send");
  expect(JSON.parse(calls.mock.calls.at(-1)?.[1].body).session).toBe("chat-1");
  expect(add).not.toHaveBeenCalled();
  unregister();
});

it("tells an app on a page of its own there is no chat, without asking Pim", async () => {
  const { calls, call, reply } = await mountChatApp(() => new Response("{}"));
  const id = call("compose");
  expect((await reply(id)).error.code).toBe("no_chat");
  const sent = call("send");
  expect((await reply(sent)).error.code).toBe("no_chat");
  expect(calls).toHaveBeenCalledTimes(1);
});

it("passes on why Pim refused, names any other failure, and says when the message box isn't there", async () => {
  const refuse = (code: string, status = 403) =>
    new Response(JSON.stringify({ error: code, message: `no: ${code}` }), {
      status,
    });
  let next = "not_granted";
  const { call, reply } = await mountChatApp(() => refuse(next), {
    chat: "chat-2",
  });
  for (const code of ["not_granted", "too_large", "invalid", "rate_limited"]) {
    next = code;
    expect((await reply(call("compose"))).error).toEqual({
      code,
      message: `no: ${code}`,
    });
  }
  next = "bad_request";
  expect((await reply(call("send"))).error.code).toBe("failed");
  // Checked and fine, but no message box is open for this chat.
  next = "";
  const { call: again, reply: answered } = await mountChatApp(
    () => new Response(JSON.stringify(checked)),
    { chat: "chat-without-a-box" },
  );
  expect((await answered(again("compose"))).error.code).toBe("unavailable");
});

it("limits sends to five a minute and answers the rest at once", async () => {
  const { calls, call, reply } = await mountChatApp(
    () => new Response(JSON.stringify({ delivered: "sent" })),
    { chat: "chat-1" },
  );
  for (let n = 0; n < 5; n++) await reply(call("send"));
  expect((await reply(call("send"))).error.code).toBe("rate_limited");
  // The app itself plus the five that went through.
  expect(calls).toHaveBeenCalledTimes(6);
  // Drafts have a limit of their own.
  expect((await reply(call("compose"))).error.code).not.toBe("rate_limited");
});

it("answers chat calls only from its own frame's opaque origin", async () => {
  const { calls, child, call } = await mountChatApp(
    () => new Response(JSON.stringify(checked)),
    { chat: "chat-1" },
  );
  call("send", { text: "x" }, window);
  call("send", { text: "x" }, null);
  call("send", { text: "x" }, child, location.origin);
  expect(calls).toHaveBeenCalledTimes(1);
  expect(child.postMessage).not.toHaveBeenCalled();
});

it("lists what a chat-only app asks for in plain words, with no document folder, and goes once it is allowed", async () => {
  const app = chatApp({
    requested: ["chat:compose", "chat:send"],
    grants: [],
    grantedIdentity: null,
  });
  const { calls } = await mountChatApp(
    () => {
      // The person's yes is kept for the code they reviewed.
      Object.assign(app, {
        grants: ["chat:compose", "chat:send"],
        grantedIdentity: "code",
      });
      return new Response("{}");
    },
    { app },
  );
  expect(screen.getByText("Sketchpad asks to:")).toBeTruthy();
  expect(
    screen.getByText(/add text and files to your message box/),
  ).toBeTruthy();
  expect(
    screen.getByText(/send messages to the agent in that chat as you/),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull(),
  );
  const grant = calls.mock.calls.find(([path]) => path.endsWith("/grants"));
  expect(JSON.parse(grant?.[1].body)).toEqual({
    capabilities: ["chat:compose", "chat:send"],
    reviewed: { identity: "code", documentRoot: null },
  });
});
