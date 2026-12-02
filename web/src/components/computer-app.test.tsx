// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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
