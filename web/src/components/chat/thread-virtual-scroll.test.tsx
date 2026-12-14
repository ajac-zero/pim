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
import { useThreadScroll } from "~/components/chat/thread-scroll";
import { pim } from "~/lib/pim-api";
import { pimClient } from "~/lib/pim-client";
import type { SessionView, ThreadEntry } from "~/lib/pim-view";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...props }: Record<string, unknown>) => (
    <a {...props}>{children as React.ReactNode}</a>
  ),
  useNavigate: () => vi.fn(),
  useRouterState: () => "",
  useSearch: () => ({}),
}));

vi.mock("~/components/chat/terminal-dialog", () => ({
  useTerminal: () => ({ commands: [] }),
  terminalRuns: (output: string) => [{ text: output }],
}));

vi.mock("~/components/chat/user-names", () => ({
  useUserNames: () => ["Ada"],
  mentionsUser: (text: string, names: readonly string[]) =>
    names.some((name) => text.toLowerCase().includes(name.toLowerCase())),
}));

vi.mock("~/lib/start-chat", () => ({
  useForkChat: () => ({
    fork: vi.fn(async () => {}),
    edit: vi.fn(async () => {}),
  }),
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

/* ------------------------- geometry harness ------------------------- */
/**
 * happy-dom has no layout, so the scroller's box and each row's measured
 * size are driven explicitly: every virtual row measures ROW_PX (or its
 * entry in `rowSizes`) through a fake ResizeObserver, and the scroller
 * reports `mockScrollHeight` and a clamped `mockScrollTop`.
 */
const ROW_PX = 80;
const VIEWPORT = 600;
const HEADER_PAD = 24;
const END_PAD = 176;
let mockScrollTop = 0;
let mockScrollHeight = 0;
const rowSizes = new Map<number, number>();

type RoCallback = (entries: unknown[], observer: unknown) => void;
const observersOf = new Map<Element, Set<FakeResizeObserver>>();

class FakeResizeObserver {
  constructor(private readonly callback: RoCallback) {}
  observe(element: Element) {
    const known = observersOf.get(element) ?? new Set<FakeResizeObserver>();
    known.add(this);
    observersOf.set(element, known);
    this.fire(element);
  }
  unobserve(element: Element) {
    observersOf.get(element)?.delete(this);
  }
  disconnect() {}
  fire(element: Element) {
    const index =
      element instanceof HTMLElement ? element.dataset.index : undefined;
    const size =
      index !== undefined ? (rowSizes.get(Number(index)) ?? ROW_PX) : VIEWPORT;
    this.callback(
      [
        {
          target: element,
          borderBoxSize: [{ blockSize: size, inlineSize: 800 }],
          contentRect: { width: 800, height: size },
        },
      ],
      this,
    );
  }
}

function installGeometry() {
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("data-thread-scroller") ? VIEWPORT : ROW_PX;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get() {
      return 800;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.hasAttribute("data-thread-scroller")) return 0;
      // The scroller's only child is the sized virtual container, as in a
      // real browser its height is the scroll height.
      const child = this.firstElementChild;
      const height =
        child instanceof HTMLElement
          ? Number.parseFloat(child.style.height || "")
          : Number.NaN;
      return Number.isFinite(height) && height > 0 ? height : mockScrollHeight;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollTop", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("data-thread-scroller") ? mockScrollTop : 0;
    },
    set(this: HTMLElement, value: number) {
      if (!this.hasAttribute("data-thread-scroller")) return;
      // No upper clamp: the virtualizer writes its intended offset and
      // re-writes it once the container has grown to it, as a browser's
      // clamping plus the library's reconcile would.
      const next = Math.max(0, value);
      if (next === mockScrollTop) return;
      mockScrollTop = next;
      // A real scroller reports the write as a scroll event, after the task.
      queueMicrotask(() => {
        if (this.isConnected) {
          this.dispatchEvent(new Event("scroll"));
        }
      });
    },
  });
  window.ResizeObserver =
    FakeResizeObserver as unknown as typeof ResizeObserver;
}

/** The scroll height the harness reports for `count` rows at their mocked sizes. */
function heightFor(count: number) {
  let total = HEADER_PAD + END_PAD;
  for (let i = 0; i < count; i++) total += rowSizes.get(i) ?? ROW_PX;
  return total;
}

function setRowCount(count: number) {
  mockScrollHeight = heightFor(count);
}

/** Fires the ResizeObserver callbacks for a mounted row again at its current size. */
function remeasure(index: number) {
  for (const [element, observers] of observersOf) {
    if (
      element instanceof HTMLElement &&
      element.dataset.index === String(index)
    ) {
      for (const observer of observers) observer.fire(element);
    }
  }
}

function scrollTo(top: number) {
  const scroller = document.querySelector("[data-thread-scroller]");
  if (!scroller) throw new Error("no thread scroller");
  act(() => {
    scroller.scrollTop = top;
    fireEvent.scroll(scroller);
  });
}

function scrollToBottom() {
  const scroller = document.querySelector<HTMLElement>(
    "[data-thread-scroller]",
  );
  if (!scroller) throw new Error("no thread scroller");
  scrollTo(scroller.scrollHeight);
}

function mountedIndexes(container: HTMLElement): number[] {
  return [...container.querySelectorAll<HTMLElement>("[data-index]")].map(
    (el) => Number(el.dataset.index),
  );
}

function startOf(container: HTMLElement, index: number): number {
  const el = container.querySelector<HTMLElement>(`[data-index="${index}"]`);
  const match = el?.style.transform.match(/translateY\((-?[\d.]+)px\)/);
  return match ? Number(match[1]) : Number.NaN;
}

/* ------------------------------ fixtures ----------------------------- */

function userEntry(index: number): ThreadEntry {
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

function agentEntry(index: number, text: string): ThreadEntry {
  return {
    kind: "item",
    key: `a-${index}`,
    source: "agent",
    at: index * 1000,
    message: { key: `am-${index}`, direct: true, stop: "stop" },
    item: {
      id: `a-${index}`,
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text }],
    },
  };
}

function makeView(
  entries: readonly ThreadEntry[],
  live: ThreadEntry[] = [],
): SessionView {
  return {
    entries: [...entries],
    running: live.length > 0,
    retry: null,
    error: null,
    lines: {},
    queue: [],
    live: [...live],
    tools: [],
  };
}

function userRange(from: number, to: number): ThreadEntry[] {
  const entries: ThreadEntry[] = [];
  for (let i = from; i <= to; i++) entries.push(userEntry(i));
  return entries;
}

function renderThread(
  view: SessionView,
  sessionId = "s-virtual",
  footer?: React.ReactNode,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrap = (v: SessionView) => (
    <QueryClientProvider client={queryClient}>
      <Thread
        sessionId={sessionId}
        synced={true}
        view={v}
        pending={[]}
        footer={footer}
      />
    </QueryClientProvider>
  );
  const result = render(wrap(view));
  const scroller = result.container.querySelector(
    "[data-thread-scroller]",
  ) as HTMLElement;
  const settleScroll = () =>
    act(() => {
      fireEvent.scroll(scroller);
    });
  settleScroll();
  return {
    ...result,
    scroller,
    rerenderView: (v: SessionView) => {
      result.rerender(wrap(v));
      settleScroll();
    },
    settleScroll,
  };
}

vi.setConfig({ testTimeout: 30_000 });

/**
 * Waits until `text` is in the rendered page, however it is split into
 * nodes: loaded Markdown splits streaming words across spans, so exact-text
 * queries miss text that is plainly on screen.
 */
async function expectBodyText(text: string) {
  await vi.waitFor(
    () => {
      expect(document.body.textContent).toContain(text);
    },
    { timeout: 8000 },
  );
}

/** Waits until the virtualizer has rendered the row carrying `text`. */
async function expectVisible(text: string) {
  await vi.waitFor(
    () => {
      expect(screen.getByText(text)).toBeTruthy();
    },
    { timeout: 8000 },
  );
}

describe("Thread virtual scrolling", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(pim, "tasks").mockResolvedValue([]);
    mockScrollTop = 0;
    mockScrollHeight = 0;
    rowSizes.clear();
    observersOf.clear();
    installGeometry();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("mounts only a bounded window of a long transcript and opens at the bottom", async () => {
    setRowCount(500);
    const { container } = renderThread(
      makeView(userRange(1, 500)),
      "s-bounded",
    );
    await expectVisible("Message 500");

    const mounted = mountedIndexes(container);
    // Visible rows at 600px/80px plus a modest overscan: nowhere near 500.
    expect(mounted.length).toBeLessThanOrEqual(20);
    expect(screen.getByText("Message 500")).toBeTruthy();
    expect(screen.queryByText("Message 1")).toBeNull();
    expect(screen.queryByText("Message 250")).toBeNull();
    expect(mockScrollTop).toBeGreaterThan(0);
  });

  it("mounts a bounded window even with thousands of rows", async () => {
    setRowCount(3000);
    const { container } = renderThread(makeView(userRange(1, 3000)), "s-huge");
    await expectVisible("Message 3000");
    expect(mountedIndexes(container).length).toBeLessThanOrEqual(20);
    expect(screen.queryByText("Message 1500")).toBeNull();
  });

  it("scrolls up through the whole history by index alone", async () => {
    setRowCount(180);
    const { container, settleScroll } = renderThread(
      makeView(userRange(1, 180)),
      "s-up",
    );
    await expectVisible("Message 180");

    scrollTo(0);
    settleScroll();
    await expectVisible("Message 1");
    expect(mountedIndexes(container)[0]).toBe(0);
    expect(screen.queryByText("Message 180")).toBeNull();

    // And back down to the newest row.
    scrollToBottom();
    settleScroll();
    await expectVisible("Message 180");
  });

  it("keeps the read message at the same pixel when an older page prepends, without cascading fetches", async () => {
    const getStateSpy = vi
      .spyOn(pimClient, "getState")
      .mockImplementation(() => ({
        session: "s-prepend",
        connection: "open",
        view: makeView(userRange(101, 140)),
        loaded: true,
        synced: true,
        pending: [],
        earlier: true,
      }));
    const loadCalls: Array<{ resolve: () => void }> = [];
    const loadSpy = vi.spyOn(pimClient, "loadEarlier").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          loadCalls.push({ resolve });
        }),
    );

    setRowCount(40);
    const view = makeView(userRange(101, 140));
    const { container, rerenderView, settleScroll } = renderThread(
      view,
      "s-prepend",
    );
    await expectVisible("Message 140");

    // Scroll to the very top (Message 101 at the view's top): exactly one
    // older page is requested.
    scrollTo(0);
    settleScroll();
    const anchorOffset = startOf(container, 0) - mockScrollTop;
    expect(screen.getByText("Message 101")).toBeTruthy();
    await vi.waitFor(() => expect(loadCalls).toHaveLength(1));
    expect(
      screen.getByRole("status", { name: "Loading earlier messages" }),
    ).toBeTruthy();

    // The server delivers 40 older rows (61..100) prepended above.
    setRowCount(80);
    await act(async () => {
      rerenderView(makeView(userRange(61, 140)));
      loadCalls[0]?.resolve();
      await Promise.resolve();
    });
    settleScroll();

    // Message 101 is still on screen at the same offset from the viewport top…
    await vi.waitFor(() => {
      expect(screen.getByText("Message 101")).toBeTruthy();
    });
    expect(startOf(container, 40) - mockScrollTop).toBe(anchorOffset);
    // …and the prepend itself did not fire another fetch.
    expect(loadCalls).toHaveLength(1);

    // Scrolling to the new top requests exactly one more page.
    scrollTo(0);
    settleScroll();
    await vi.waitFor(() => expect(loadCalls).toHaveLength(2));
    loadCalls[1]?.resolve();

    getStateSpy.mockRestore();
    loadSpy.mockRestore();
  });

  it("shows retry when an older page fails, and does not retry in a loop", async () => {
    const getStateSpy = vi
      .spyOn(pimClient, "getState")
      .mockImplementation(() => ({
        session: "s-retry",
        connection: "open",
        view: makeView(userRange(101, 140)),
        loaded: true,
        synced: true,
        pending: [],
        earlier: true,
      }));
    const loadCalls: Array<{
      resolve: () => void;
      reject: (err: Error) => void;
    }> = [];
    const loadSpy = vi.spyOn(pimClient, "loadEarlier").mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          loadCalls.push({ resolve, reject });
        }),
    );

    setRowCount(40);
    const { rerenderView, settleScroll } = renderThread(
      makeView(userRange(101, 140)),
      "s-retry",
    );
    await expectVisible("Message 140");

    scrollTo(0);
    settleScroll();
    await vi.waitFor(() => expect(loadCalls).toHaveLength(1));

    await act(async () => {
      loadCalls[0]?.reject(new Error("offline"));
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(screen.getByText("Couldn't load earlier messages")).toBeTruthy();
    });
    settleScroll();
    expect(loadCalls).toHaveLength(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(loadCalls).toHaveLength(2));

    setRowCount(80);
    await act(async () => {
      rerenderView(makeView(userRange(61, 140)));
      loadCalls[1]?.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(screen.queryByText("Couldn't load earlier messages")).toBeNull();
    });
    // The prepended page is reachable at the top (and anchored, not mounted whole).
    scrollTo(0);
    settleScroll();
    await expectVisible("Message 61");

    getStateSpy.mockRestore();
    loadSpy.mockRestore();
  });

  it("follows an append at the bottom but does not pull a reader of history down", async () => {
    setRowCount(100);
    const base = userRange(1, 100);
    const { rerenderView, settleScroll } = renderThread(
      makeView(base),
      "s-follow",
    );
    await expectVisible("Message 100");
    const bottomAt100 = mockScrollTop;

    // Pinned at the bottom: a new reply appends and the view follows it.
    setRowCount(101);
    await act(async () => {
      rerenderView(makeView([...base, agentEntry(101, "Fresh reply")]));
      await Promise.resolve();
    });
    settleScroll();
    await expectVisible("Fresh reply");
    // Still pinned to the (current) end, not stranded mid-transcript.
    const scrollerEl = document.querySelector<HTMLElement>(
      "[data-thread-scroller]",
    );
    expect(scrollerEl).toBeTruthy();
    expect(
      (scrollerEl?.scrollHeight ?? 0) - VIEWPORT - mockScrollTop,
    ).toBeLessThanOrEqual(70);
    expect(mockScrollTop).not.toBe(bottomAt100);

    // Reading history: the same kind of append leaves the view where it is.
    scrollTo(10 * ROW_PX);
    settleScroll();
    const readingTop = mockScrollTop;
    setRowCount(102);
    await act(async () => {
      rerenderView(
        makeView([
          ...base,
          agentEntry(101, "Fresh reply"),
          agentEntry(102, "Later reply"),
        ]),
      );
      await Promise.resolve();
    });
    settleScroll();
    expect(mockScrollTop).toBe(readingTop);
    expect(screen.queryByText("Later reply")).toBeNull();
  });

  it("keeps a pinned view at the end while the streaming last row grows", async () => {
    setRowCount(21);
    const base = userRange(1, 20);
    const { rerenderView, settleScroll } = renderThread(
      makeView(base, [agentEntry(21, "part one")]),
      "s-stream",
    );
    await expectBodyText("part one");

    // The live row grows from 80px to 240px and its text lengthens.
    rowSizes.set(20, 240);
    setRowCount(21);
    await act(async () => {
      rerenderView(
        makeView(base, [agentEntry(21, "part one and considerably more text")]),
      );
      await Promise.resolve();
    });
    remeasure(20);
    settleScroll();
    await vi.waitFor(
      () => {
        expect(document.body.textContent).toContain(
          "part one and considerably more text",
        );
      },
      { timeout: 4000 },
    );
    // Pinned: the grown row's end is still the view's end.
    const scrollerEl = document.querySelector<HTMLElement>(
      "[data-thread-scroller]",
    );
    expect(
      (scrollerEl?.scrollHeight ?? 0) - VIEWPORT - mockScrollTop,
    ).toBeLessThanOrEqual(70);
  });

  it("does not move a reader while the last row streams below them", async () => {
    setRowCount(61);
    const base = userRange(1, 60);
    const { rerenderView, settleScroll } = renderThread(
      makeView(base, [agentEntry(61, "growing")]),
      "s-stream-read",
    );
    await expectBodyText("growing");

    scrollTo(5 * ROW_PX);
    settleScroll();
    const readingTop = mockScrollTop;

    rowSizes.set(60, 300);
    setRowCount(61);
    await act(async () => {
      rerenderView(makeView(base, [agentEntry(61, "growing much taller now")]));
      await Promise.resolve();
    });
    remeasure(60);
    settleScroll();
    expect(mockScrollTop).toBe(readingTop);
  });

  it("jumps to a task card off-screen through the scroll controller", async () => {
    const task = {
      id: "task-1",
      parent: null,
      call: "call-1",
      session: "s-task-session",
      agent: { id: "agent-1", name: "Helper" },
      from: { id: "agent-2", name: "Boss" },
      task: "Do the thing",
      state: "completed" as const,
      result: "Done",
      createdAt: 1,
      updatedAt: 2,
    };
    vi.spyOn(pim, "tasks").mockResolvedValue([task]);

    const delegate: ThreadEntry = {
      kind: "item",
      key: "call-entry",
      source: "agent",
      at: 1,
      item: {
        type: "function_call",
        id: "fc-1",
        call_id: "call-1",
        name: "delegate",
        arguments: "{}",
      },
    };
    const notice: ThreadEntry = {
      kind: "notice",
      key: "notice-1",
      at: 2,
      notice: {
        kind: "task",
        title: "Helper finished",
        text: "Helper finished task task-1: Done",
      },
    };
    const entries = [delegate, ...userRange(1, 120), notice];
    setRowCount(entries.length);

    let controller: ReturnType<typeof useThreadScroll> | undefined;
    function Probe() {
      controller = useThreadScroll();
      return null;
    }
    const { container, settleScroll } = renderThread(
      makeView(entries),
      "s-jump",
      <Probe />,
    );
    await vi.waitFor(() => expect(controller).toBeDefined());
    expect(controller?.scrollToAnchor("task-call-missing")).toBe(false);
    expect(container.querySelector("#task-call-call-1")).toBeNull();

    // Expand the task notice and take its jump link back to the card.
    await expectVisible("Helper finished");
    fireEvent.click(screen.getByText("Helper finished"));
    const jump = await screen.findByText("Back to Helper's task");
    await act(async () => {
      fireEvent.click(jump);
      await Promise.resolve();
    });
    settleScroll();
    await vi.waitFor(() => {
      expect(container.querySelector("#task-call-call-1")).not.toBeNull();
    });
    expect(mockScrollTop).toBeLessThan(5 * ROW_PX);
  });

  it("navigates mentions by virtual index and counts only truly visible mentions as seen", async () => {
    const entries: ThreadEntry[] = [];
    for (let i = 1; i <= 40; i++) {
      if (i === 16 || i === 31) {
        entries.push(agentEntry(i, `Ada, please look at Message ${i}`));
      } else {
        entries.push(userEntry(i));
      }
    }
    setRowCount(40);
    const { settleScroll } = renderThread(makeView(entries), "s-mentions");
    await expectVisible("Message 40");

    scrollTo(0);
    settleScroll();
    // The mention at row 11 mounts in overscan but is not yet seen: the
    // button still offers it (the first unseen mention below the view).
    await vi.waitFor(() => {
      expect(
        screen.getByRole("button", {
          name: "Go to the message that mentions you",
        }),
      ).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: "Go to the message that mentions you",
        }),
      );
      await Promise.resolve();
    });
    settleScroll();
    await expectVisible("Ada, please look at Message 16");

    // Now seen, so the button moves on to the later mention.
    await vi.waitFor(() => {
      expect(
        screen.getByRole("button", {
          name: "Go to the message that mentions you",
        }),
      ).toBeTruthy();
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: "Go to the message that mentions you",
        }),
      );
      await Promise.resolve();
    });
    settleScroll();
    await expectVisible("Ada, please look at Message 31");
  });

  it("restores a cached chat position by row on reopen", async () => {
    setRowCount(100);
    const view = makeView(userRange(1, 100));
    const first = renderThread(view, "s-restore");
    await expectVisible("Message 100");

    scrollTo(2400);
    first.settleScroll();
    // The row at the top of the view, whichever the estimates make it.
    const topRow = [
      ...first.container.querySelectorAll<HTMLElement>("[data-index]"),
    ]
      .map((el) => ({
        el,
        start: startOf(first.container, Number(el.dataset.index)),
      }))
      .filter(({ start }) => start <= mockScrollTop)
      .sort((a, b) => b.start - a.start)[0]?.el;
    const topText = topRow?.textContent ?? "";
    const topBefore = mockScrollTop;
    expect(topText).toMatch(/Message \d+/);
    first.unmount();
    cleanup();

    renderThread(view, "s-restore");
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain(
        topText.match(/Message \d+/)?.[0] ?? "",
      );
    });
    expect(Math.abs(mockScrollTop - topBefore)).toBeLessThan(250);
    expect(screen.queryByText("Message 100")).toBeNull();
  });

  it("puts 12px above an assistant-to-assistant border and 16px below it", async () => {
    setRowCount(2);
    const { container } = renderThread(
      makeView([
        agentEntry(1, "First reply"),
        {
          kind: "handoff",
          key: "h-1",
          from: "Helper",
          text: "Handed over reply",
          at: 2000,
        },
      ]),
      "s-divider",
    );
    await expectBodyText("Handed over reply");

    const assistants = container.querySelectorAll('[data-speaker="assistant"]');
    expect(assistants).toHaveLength(2);
    const second = assistants[1] as HTMLElement;
    const inner = second.parentElement as HTMLElement;
    const outer = inner.parentElement as HTMLElement;
    // The gap sits on the measured wrapper, above the border…
    expect(outer.style.paddingTop).toBe("12px");
    // …and the border row carries its own 16px of padding under the border.
    expect(inner.className).toContain("border-t");
    expect(inner.className).toContain("pt-4");
    expect(inner.style.paddingTop).toBe("");
    // The first reply has neither gap nor border.
    const firstOuter = (
      (assistants[0] as HTMLElement).parentElement as HTMLElement
    ).parentElement as HTMLElement;
    expect(firstOuter.style.paddingTop).toBe("0px");
  });

  it("keeps a shell call's expanded state across virtual unmount", async () => {
    const shell: ThreadEntry = {
      kind: "item",
      key: "shell-entry",
      source: "agent",
      at: 1,
      item: {
        type: "function_call",
        id: "fc-shell",
        call_id: "call-shell",
        name: "shell",
        arguments: JSON.stringify({ command: "echo kept" }),
      },
    };
    const output: ThreadEntry = {
      kind: "item",
      key: "shell-output",
      source: "agent",
      at: 2,
      item: {
        type: "function_call_output",
        id: "fco-1",
        call_id: "call-shell",
        output: "Exit code 0\nkept output",
      },
    };
    const entries = [shell, output, ...userRange(1, 60)];
    setRowCount(61);
    const { settleScroll } = renderThread(makeView(entries), "s-shell");
    await expectVisible("Message 60");

    scrollTo(0);
    settleScroll();
    const toggle = await screen.findByText("$ echo kept");
    fireEvent.click(toggle);
    await vi.waitFor(() => {
      expect(screen.getByText(/kept output/)).toBeTruthy();
    });

    // Scroll away so the row unmounts, then back: still expanded.
    scrollToBottom();
    settleScroll();
    await expectVisible("Message 60");
    scrollTo(0);
    settleScroll();
    await vi.waitFor(() => {
      expect(screen.getByText(/kept output/)).toBeTruthy();
    });
  });
});
