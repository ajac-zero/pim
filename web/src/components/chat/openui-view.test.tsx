// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clampComponentHeight,
  eventActionPlan,
  OPENUI_EVENT_TYPE,
  OPENUI_PROPS_TYPE,
} from "~/components/chat/openui-custom";
import { OpenUiCanvas } from "~/components/chat/openui-view";
import type { OpenUiFileAccess, OpenUiFileOps } from "~/lib/openui";
import { pimClient } from "~/lib/pim-client";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function shown(element: ReactElement) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      {element}
    </QueryClientProvider>,
  );
}

const ASK = [
  'btn = Button("Ask", @ToAssistant("hello there"))',
  "root = Stack([btn])",
].join("\n");

describe("a .openui canvas beside a chat", () => {
  it("routes @ToAssistant to the chat it sits beside", async () => {
    const onAssistant = vi.fn(async () => {});
    shown(
      <OpenUiCanvas
        path="/workspace/board.openui"
        source={ASK}
        access={{ kind: "owner" }}
        manifests={[]}
        onAssistant={onAssistant}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Ask" }));
    await waitFor(() =>
      expect(onAssistant).toHaveBeenCalledWith("hello there"),
    );
  });

  it("draws a Query's live workspace data", async () => {
    const files: Record<string, string> = {
      "/workspace/data.json": '{"value": "from a file"}',
    };
    const ops: OpenUiFileOps = {
      readText: async (path) => files[path] ?? "",
      writeText: async () => {},
      list: async () => [],
    };
    const source = [
      'data = Query("workspace_read", {path: "/workspace/data.json"}, {value: "waiting"})',
      "txt = Text(data.value)",
      "root = Stack([txt])",
    ].join("\n");
    shown(
      <OpenUiCanvas
        path="/workspace/board.openui"
        source={source}
        access={{ kind: "owner" }}
        manifests={[]}
        ops={ops}
      />,
    );
    expect(await screen.findByText("from a file")).toBeTruthy();
  });

  it("redraws when a queried file changes, without a refresh", async () => {
    const files: Record<string, string> = {
      "/workspace/data.json": '{"value": "before"}',
    };
    const ops: OpenUiFileOps = {
      readText: async (path) => files[path] ?? "",
      writeText: async () => {},
      list: async () => [],
    };
    let listener: (() => void) | null = null;
    vi.spyOn(pimClient, "watchFile").mockImplementation((_path, heard) => {
      listener = heard as () => void;
      return () => {};
    });
    const source = [
      'data = Query("workspace_read", {path: "/workspace/data.json"}, {value: "waiting"})',
      "txt = Text(data.value)",
      "root = Stack([txt])",
    ].join("\n");
    shown(
      <OpenUiCanvas
        path="/workspace/board.openui"
        source={source}
        access={{ kind: "owner" }}
        manifests={[]}
        ops={ops}
      />,
    );
    expect(await screen.findByText("before")).toBeTruthy();
    files["/workspace/data.json"] = '{"value": "after"}';
    await act(async () => {
      listener?.();
    });
    expect(await screen.findByText("after")).toBeTruthy();
  });
});

describe("a shared .openui link's gating", () => {
  const shared = (mode: "view" | "interactive"): OpenUiFileAccess => ({
    kind: "shared",
    owner: "o_1",
    link: "lnk",
    path: "/workspace/board.openui",
    roots: ["/workspace"],
    mode,
  });

  it("view draws read-only: its buttons are disabled and nothing is sent", async () => {
    const onAssistant = vi.fn(async () => {});
    shown(
      <OpenUiCanvas
        path="/workspace/board.openui"
        source={ASK}
        access={shared("view")}
        manifests={[]}
        onAssistant={onAssistant}
      />,
    );
    const button = await screen.findByRole("button", { name: "Ask" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(onAssistant).not.toHaveBeenCalled();
  });

  it("interactive allows answering on the page but never sends a turn", async () => {
    const onAssistant = vi.fn(async () => {});
    shown(
      <OpenUiCanvas
        path="/workspace/board.openui"
        source={ASK}
        access={shared("interactive")}
        manifests={[]}
        onAssistant={onAssistant}
      />,
    );
    const button = await screen.findByRole("button", { name: "Ask" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    await act(async () => {});
    expect(onAssistant).not.toHaveBeenCalled();
  });
});

describe("a registered custom component in a .openui canvas", () => {
  const gauge = {
    name: "Gauge",
    description: "Shows a value as a gauge.",
    props: {
      type: "object",
      properties: {
        label: { type: "string" },
        value: { type: "number" },
        onSelect: { "x-action": true },
      },
      required: ["label", "value"],
    },
    events: [{ name: "select", description: "The person picked a band." }],
    defaultHeight: 180,
  };
  const gaugeSource = [
    "$val = 3",
    'slider = Slider("val", "Val", 0, 10, $val, 1)',
    'gauge = Gauge("Load", $val, @ToAssistant("picked"))',
    "root = Stack([slider, gauge])",
  ].join("\n");

  it("draws it sandboxed, posts props down, and dispatches events up", async () => {
    const onAssistant = vi.fn(async () => {});
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <OpenUiCanvas
          path="/workspace/board.openui"
          source={gaugeSource}
          access={{ kind: "owner" }}
          manifests={[gauge]}
          onAssistant={onAssistant}
        />
      </QueryClientProvider>,
    );
    const frame = container.querySelector("iframe");
    expect(frame).toBeTruthy();
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame?.getAttribute("src")).toContain(
      "/api/openui-components/Gauge/assets/index.html",
    );

    const posted = vi.fn();
    const fakeWindow = { postMessage: posted };
    // happy-dom loads no iframe page, so stand in for its window.
    Object.defineProperty(frame, "contentWindow", {
      value: fakeWindow,
      configurable: true,
    });
    const slider = await screen.findByLabelText("Val");
    fireEvent.change(slider, { target: { value: "7" } });
    await waitFor(() =>
      expect(posted).toHaveBeenCalledWith(
        expect.objectContaining({
          type: OPENUI_PROPS_TYPE,
          props: expect.objectContaining({ label: "Load", value: 7 }),
        }),
        "*",
      ),
    );

    const message = new MessageEvent("message", {
      data: {
        type: OPENUI_EVENT_TYPE,
        event: "select",
        payload: { band: "high" },
      },
    });
    Object.defineProperty(message, "source", { value: fakeWindow });
    Object.defineProperty(message, "origin", { value: "null" });
    await act(async () => {
      window.dispatchEvent(message);
    });
    await waitFor(() =>
      expect(onAssistant).toHaveBeenCalledWith(
        expect.stringContaining("picked"),
      ),
    );
    await waitFor(() =>
      expect(onAssistant).toHaveBeenCalledWith(
        expect.stringContaining('"band":"high"'),
      ),
    );
  });

  it("folds an event payload into the bound action, and clamps heights", () => {
    const plan = eventActionPlan(
      gauge,
      { onSelect: { type: "continue_conversation", params: {} } },
      "select",
      { band: "high" },
    );
    expect(plan).toEqual({
      type: "continue_conversation",
      params: {},
      context: '{"band":"high"}',
    });
    expect(eventActionPlan(gauge, {}, "select", { band: "high" })).toBeNull();
    expect(clampComponentHeight(99999, 200)).toBe(2000);
    expect(clampComponentHeight(1, 200)).toBe(40);
    expect(clampComponentHeight(undefined, 180)).toBe(180);
  });
});
