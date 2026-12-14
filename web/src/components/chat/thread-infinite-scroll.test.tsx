// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Thread } from "~/components/chat/thread";
import { pimClient } from "~/lib/pim-client";
import type { SessionView, ThreadEntry } from "~/lib/pim-view";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...props }: Record<string, unknown>) => (
    <a {...props}>{children as React.ReactNode}</a>
  ),
  useNavigate: () => vi.fn(),
  useRouterState: () => "",
}));

vi.mock("~/components/chat/terminal-dialog", () => ({
  useTerminal: () => ({ commands: [] }),
}));

vi.mock("~/components/chat/user-names", () => ({
  useUserNames: () => [],
  mentionsUser: () => false,
}));

vi.mock("~/lib/start-chat", () => ({
  useForkChat: () => ({ fork: vi.fn(), retry: vi.fn() }),
}));

vi.mock("~/lib/queries", () => ({
  agentsQuery: () => ({
    queryKey: ["agents"],
    queryFn: async () => [],
    staleTime: Number.POSITIVE_INFINITY,
  }),
  appDirectoryQuery: () => ({
    queryKey: ["app-directory"],
    queryFn: async () => [],
    staleTime: Number.POSITIVE_INFINITY,
  }),
  approvalsQuery: () => ({
    queryKey: ["approvals"],
    queryFn: async () => [],
    staleTime: Number.POSITIVE_INFINITY,
  }),
  appsQuery: () => ({
    queryKey: ["apps"],
    queryFn: async () => [],
    staleTime: Number.POSITIVE_INFINITY,
  }),
}));

function makeUserEntry(index: number): ThreadEntry {
  return {
    kind: "item",
    key: `m-${index}`,
    source: "user",
    at: index * 1000,
    item: {
      id: `m-${index}`,
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: `Message ${index}` }],
    },
  };
}

function makeView(from: number, to: number): SessionView {
  const entries: ThreadEntry[] = [];
  for (let i = from; i <= to; i++) {
    entries.push(makeUserEntry(i));
  }
  return {
    entries,
    running: false,
    retry: null,
    error: null,
    lines: {},
    queue: [],
    live: [],
    tools: [],
  };
}

/**
 * Gives the Thread's scroll container realistic vertical geometry in jsdom where
 * each message row occupies `ROW_PX` pixels, so scrollHeight and bounding rects
 * update truthfully when older rows prepend at the top.
 */
const ROW_PX = 80;

function attachGeometry(scroller: HTMLElement, content: HTMLElement) {
  let scrollTop = 0;
  Object.defineProperty(scroller, "clientHeight", {
    configurable: true,
    get: () => 600,
  });
  Object.defineProperty(scroller, "scrollHeight", {
    configurable: true,
    get: () => {
      const rows = Array.from(content.children).filter(
        (el) =>
          !(el instanceof HTMLElement && el.dataset.threadChrome === "top"),
      ).length;
      return rows * ROW_PX;
    },
  });
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => {
      const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      scrollTop = Math.max(0, Math.min(v, max));
    },
  });
  scroller.getBoundingClientRect = () =>
    ({
      top: 0,
      bottom: 600,
      left: 0,
      right: 800,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => {},
    }) as DOMRect;

  // Compute every message row's viewport rect synchronously from live DOM order, matching real browser layout.
  const liveIndexOf = (el: HTMLElement) => {
    let idx = 0;
    for (const child of Array.from(content.children)) {
      if (!(child instanceof HTMLElement)) continue;
      if (child.dataset.threadChrome === "top") continue;
      if (child === el) return idx;
      idx += 1;
    }
    return -1;
  };
  const patchChildren = () => {
    for (const child of Array.from(content.children)) {
      if (!(child instanceof HTMLElement)) continue;
      if (child.dataset.threadChrome === "top") continue;
      child.getBoundingClientRect = () => {
        const myIndex = liveIndexOf(child);
        const top = myIndex * ROW_PX - scrollTop;
        return {
          top,
          bottom: top + ROW_PX,
          left: 0,
          right: 800,
          width: 800,
          height: ROW_PX,
          x: 0,
          y: top,
          toJSON: () => {},
        } as DOMRect;
      };
    }
  };

  patchChildren();
  const observer = new MutationObserver(patchChildren);
  observer.observe(content, { childList: true });
  return {
    getScrollTop: () => scrollTop,
    patchChildren,
    disconnect: () => observer.disconnect(),
  };
}

function renderThread(view: SessionView, sessionId = "s-inf") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrap = (v: SessionView) => (
    <QueryClientProvider client={queryClient}>
      <Thread sessionId={sessionId} synced={true} view={v} pending={[]} />
    </QueryClientProvider>
  );
  const result = render(wrap(view));
  return {
    ...result,
    rerenderView: (v: SessionView) => result.rerender(wrap(v)),
  };
}

describe("Thread infinite upward scrolling", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("loads local earlier rows seamlessly on upward scroll, preserves scroll position, and never renders a section button or cascades to message 1", () => {
    // 180 messages: initial window draws newest 60 (121..180); two earlier slices (61..120 and 1..60) remain.
    const view = makeView(1, 180);
    const { container } = renderThread(view, "s-local-1");

    // No "Show earlier messages" section button.
    expect(
      screen.queryByRole("button", { name: /earlier messages/i }),
    ).toBeNull();
    expect(screen.getByText("Message 180")).toBeTruthy();
    expect(screen.getByText("Message 121")).toBeTruthy();
    expect(screen.queryByText("Message 120")).toBeNull();

    const log = container.querySelector('[role="log"]') as HTMLElement;
    const scroller = log.firstElementChild as HTMLElement;
    const content = scroller.firstElementChild as HTMLElement;
    const geom = attachGeometry(scroller, content);

    // Simulate user starting scrolled near the bottom, then scrolling up to the top edge (scrollTop = 0).
    scroller.scrollTop = scroller.scrollHeight;
    expect(geom.getScrollTop()).toBe(60 * ROW_PX - 600);

    act(() => {
      scroller.scrollTop = 0;
      fireEvent.scroll(scroller);
    });
    geom.patchChildren();

    // Only ONE slice (60 rows: 61..120) should have loaded — NOT all the way back to Message 1!
    expect(screen.getByText("Message 61")).toBeTruthy();
    expect(screen.queryByText("Message 1")).toBeNull();

    // Scroll position must be anchored where Message 121 was (shifted down by 60 * ROW_PX = 4800px),
    // NOT stuck at scrollTop = 0!
    expect(geom.getScrollTop()).toBe(60 * ROW_PX);

    // Scrolling up again to the new top loads the final slice (1..60) and anchors cleanly again.
    act(() => {
      scroller.scrollTop = 200;
      fireEvent.scroll(scroller);
    });
    geom.patchChildren();

    expect(screen.getByText("Message 1")).toBeTruthy();
    expect(geom.getScrollTop()).toBe(200 + 60 * ROW_PX);

    geom.disconnect();
  });

  it("fetches one server page at a time when scrolling near the top, anchors scrollTop, and shows retry on failure without looping", async () => {
    let earlierFlag = true;
    const getStateSpy = vi
      .spyOn(pimClient, "getState")
      .mockImplementation(() => ({
        session: "s-srv-1",
        connection: "open",
        view: makeView(101, 140),
        loaded: true,
        synced: true,
        pending: [],
        earlier: earlierFlag,
      }));

    const loadCalls: Array<{
      resolve: () => void;
      reject: (err: Error) => void;
    }> = [];
    const loadEarlierSpy = vi
      .spyOn(pimClient, "loadEarlier")
      .mockImplementation(
        () =>
          new Promise<void>((resolve, reject) => {
            loadCalls.push({ resolve, reject });
          }),
      );

    const { container, rerenderView } = renderThread(
      makeView(101, 140),
      "s-srv-1",
    );
    const log = container.querySelector('[role="log"]') as HTMLElement;
    const scroller = log.firstElementChild as HTMLElement;
    const content = scroller.firstElementChild as HTMLElement;
    const geom = attachGeometry(scroller, content);

    // Start at bottom: no server fetch yet.
    scroller.scrollTop = scroller.scrollHeight;
    expect(loadCalls).toHaveLength(0);

    // Scroll to top: triggers ONE server fetch (and shows subtle loading status).
    act(() => {
      scroller.scrollTop = 0;
      fireEvent.scroll(scroller);
      fireEvent.scroll(scroller);
    });
    expect(loadCalls).toHaveLength(1);
    expect(
      screen.getByRole("status", { name: "Loading earlier messages" }),
    ).toBeTruthy();

    // Server delivers 40 older messages (61..100), with still more on server.
    await act(async () => {
      rerenderView(makeView(61, 140));
      loadCalls[0]?.resolve();
      await Promise.resolve();
    });
    geom.patchChildren();

    // Anchored at 40 * ROW_PX = 3200px, so it does NOT trigger a 2nd fetch!
    expect(screen.getByText("Message 61")).toBeTruthy();
    expect(geom.getScrollTop()).toBe(40 * ROW_PX);
    expect(loadCalls).toHaveLength(1);

    // Scroll up again to near top; simulate network failure -> shows retry, does NOT spin-loop.
    act(() => {
      scroller.scrollTop = 100;
      fireEvent.scroll(scroller);
    });
    expect(loadCalls).toHaveLength(2);

    await act(async () => {
      loadCalls[1]?.reject(new Error("offline"));
      await Promise.resolve();
    });

    expect(screen.getByText("Couldn't load earlier messages")).toBeTruthy();
    expect(loadCalls).toHaveLength(2);

    // Clicking Retry fires one more attempt and clears error on success.
    earlierFlag = false;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await Promise.resolve();
    });
    expect(loadCalls).toHaveLength(3);

    await act(async () => {
      rerenderView(makeView(1, 140));
      loadCalls[2]?.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText("Couldn't load earlier messages")).toBeNull();
    expect(screen.getByText("Message 1")).toBeTruthy();

    geom.disconnect();
    getStateSpy.mockRestore();
    loadEarlierSpy.mockRestore();
  });
});
