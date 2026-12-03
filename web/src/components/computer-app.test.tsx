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
  fireEvent.click(
    screen.getByRole("button", {
      name: "Allow files:read in /workspace/docs",
    }),
  );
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
