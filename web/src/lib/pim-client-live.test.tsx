import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { V2Message } from "~/lib/live-view";
import { PimClient } from "~/lib/pim-client";
import {
  resetServerGeneration,
  setServerGeneration,
} from "~/lib/server-capabilities";

const P = "11111111-1111-4111-8111-111111111111";
const at = (commit: number) => `${P}:1:${commit}`;

/** The Live service's socket, which the test plays: it stays CONNECTING until it opens it. */
class LiveSocket {
  static all: LiveSocket[] = [];
  static at(index: number): LiveSocket {
    const socket = LiveSocket.all[index];
    if (!socket) throw new Error(`No socket ${index} was opened`);
    return socket;
  }
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  constructor(readonly url: string) {
    LiveSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {}
  open() {
    this.onopen?.();
  }
  say(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  drop(code = 1006) {
    this.onclose?.({ code });
  }
  get subs() {
    return this.sent.filter(
      (frame) => frame.type === "subscribe" || frame.type === "unsubscribe",
    );
  }
}

const user = (id: number, text: string): V2Message => ({
  id: String(id),
  role: "user",
  parts: [{ type: "text", text }],
  timestamp: id,
});
const assistant = (id: number, text: string): V2Message => ({
  id: String(id),
  role: "assistant",
  parts: [{ type: "text", text }],
  timestamp: id,
  stopReason: "stop",
});

type Pages = Record<
  string,
  {
    messages: V2Message[];
    nextBefore: string | null;
    liveCursor: string | null;
  }
>;

function server(pages: Pages) {
  const requests: string[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    const chat = /^\/api\/snapshot\/chat\/([^?]+)(?:\?(.*))?$/.exec(url);
    if (!chat)
      return {
        ok: false,
        status: 404,
        type: "basic",
        json: async () => ({}),
      } as Response;
    const page =
      pages[`${chat[1]}${chat[2]?.includes("before=") ? ":older" : ""}`];
    return {
      ok: true,
      status: 200,
      type: "basic",
      json: async () => page,
    } as Response;
  });
  return { fetchImpl, requests };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const textOf = (client: PimClient) =>
  client
    .getState()
    .view.entries.map((entry) =>
      entry.kind === "item" && entry.item.type === "message"
        ? JSON.stringify(entry.item.content)
        : entry.kind,
    );

beforeEach(() => {
  LiveSocket.all = [];
  setServerGeneration("v2");
  vi.stubGlobal("WebSocket", LiveSocket);
  vi.stubGlobal("location", { protocol: "http:", host: "pim.test" });
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetServerGeneration();
});

describe("a chat and the sidebar on Pim v2, with the socket still connecting", () => {
  it("draws the chat from its HTTP snapshot at once: loaded, in sync, with the socket syncing and no connection held up", async () => {
    const { fetchImpl } = server({
      c1: {
        messages: [user(1, "hello"), assistant(2, "Hi there")],
        nextBefore: null,
        liveCursor: at(2),
      },
    });
    vi.stubGlobal("fetch", fetchImpl);
    const client = new PimClient();
    client.open("c1");
    // Before anything arrives: nothing to show, and the socket is connecting.
    expect(client.getState()).toMatchObject({
      session: "c1",
      loaded: false,
      connection: "connecting",
    });
    await flush();
    const state = client.getState();
    expect(state).toMatchObject({
      loaded: true,
      synced: true,
      connection: "connecting",
    });
    expect(state.view.entries).toHaveLength(2);
    // The socket has not opened, and the chat is on screen.
    expect(LiveSocket.all).toHaveLength(1);
    expect(LiveSocket.at(0).subs).toEqual([]);
    // What the chat's page shows: the transcript, with a small syncing indicator in place of a blank "Connecting…".
    const Page = ({ client }: { client: PimClient }) => {
      const s = client.getState();
      return (
        <main>
          {s.loaded ? (
            <ol>
              {s.view.entries.map((e) => (
                <li key={e.key}>{e.key}</li>
              ))}
            </ol>
          ) : (
            <p>Connecting…</p>
          )}
          {s.connection !== "open" && <small data-sync>Syncing</small>}
        </main>
      );
    };
    const html = renderToStaticMarkup(<Page client={client} />);
    expect(html).toContain("<li>1</li><li>2:0</li>");
    expect(html).toContain("data-sync");
    expect(html).not.toContain("Connecting…");
    // Then the socket opens and subscribes from the snapshot's cursor.
    LiveSocket.at(0).open();
    expect(LiveSocket.at(0).subs).toEqual([
      { type: "subscribe", topic: "chat:c1", cursor: at(2) },
    ]);
    expect(client.getState().connection).toBe("open");
  });

  it("streams a partial answer, replaces it as it grows, and commits it, as the socket delivers", async () => {
    const { fetchImpl } = server({
      c1: { messages: [user(1, "hi")], nextBefore: null, liveCursor: at(1) },
    });
    vi.stubGlobal("fetch", fetchImpl);
    const activity = vi.fn();
    const client = new PimClient();
    client.handlers.onActivity = activity;
    client.open("c1");
    await flush();
    const socket = LiveSocket.at(0);
    socket.open();
    const partial = (text: string) => ({
      message: assistant(2, text),
      partial: true,
    });
    socket.say({
      type: "event",
      topic: "chat:c1",
      cursor: at(2),
      kind: "message.partial",
      data: partial("Hel"),
    });
    expect(client.getState().view).toMatchObject({ running: true });
    expect(client.getState().view.live.length).toBeGreaterThan(0);
    expect(activity).toHaveBeenCalledWith("c1");
    // A slow reader gets the latest: a coalesced update standing for those before it.
    socket.say({
      type: "coalesced_progress",
      topic: "chat:c1",
      cursor: at(40),
      skipped: 37,
      data: partial("Hello, wor"),
    });
    expect(JSON.stringify(client.getState().view.live)).toContain("Hello, wor");
    socket.say({
      type: "event",
      topic: "chat:c1",
      cursor: at(41),
      kind: "message",
      data: { message: assistant(2, "Hello, world"), partial: false },
    });
    const view = client.getState().view;
    expect(view.live).toEqual([]);
    expect(textOf(client).at(-1)).toContain("Hello, world");
    expect(view.entries).toHaveLength(2);
    // A duplicate of what was applied changes nothing.
    socket.say({
      type: "event",
      topic: "chat:c1",
      cursor: at(41),
      kind: "message",
      data: { message: assistant(2, "Hello, world"), partial: false },
    });
    expect(client.getState().view.entries).toHaveLength(2);
  });

  it("forgets the unfinished answer a snapshot held once its final message replaces it, also when the chat is drawn again from what is kept", async () => {
    const { fetchImpl } = server({
      // Opened mid-answer: the snapshot holds what was written so far.
      c1: {
        messages: [
          user(1, "hi"),
          { ...assistant(-1, "Half an"), partial: true },
        ],
        nextBefore: null,
        liveCursor: at(2),
      },
      c2: { messages: [], nextBefore: null, liveCursor: at(1) },
    });
    vi.stubGlobal("fetch", fetchImpl);
    const client = new PimClient();
    client.open("c1");
    await flush();
    LiveSocket.at(0).open();
    LiveSocket.at(0).say({
      type: "event",
      topic: "chat:c1",
      cursor: at(3),
      kind: "message",
      data: {
        message: assistant(2, "Half an answer"),
        partial: false,
        replaces: "-1",
      },
    });
    client.open("c2");
    await flush();
    client.open("c1");
    await flush();
    const shown = textOf(client).join("\n");
    expect(shown.match(/Half an/g)).toHaveLength(1);
    expect(shown).toContain("Half an answer");
    expect(client.getState().view.live).toEqual([]);
  });

  it("keeps the chat on screen while the socket drops and reconnects, and resumes from where it was", async () => {
    const { fetchImpl } = server({
      c1: {
        messages: [user(1, "hi"), assistant(2, "hello")],
        nextBefore: null,
        liveCursor: at(2),
      },
    });
    vi.stubGlobal("fetch", fetchImpl);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const client = new PimClient();
      client.open("c1");
      await vi.advanceTimersByTimeAsync(0);
      const first = LiveSocket.at(0);
      first.open();
      first.say({
        type: "event",
        topic: "chat:c1",
        cursor: at(3),
        kind: "message",
        data: { message: user(3, "more"), partial: false },
      });
      first.drop();
      expect(client.getState()).toMatchObject({
        connection: "connecting",
        loaded: true,
        synced: true,
      });
      expect(client.getState().view.entries).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(20_000);
      const second = LiveSocket.at(1);
      second.open();
      expect(second.subs).toEqual([
        { type: "subscribe", topic: "chat:c1", cursor: at(3) },
      ]);
      expect(client.getState().connection).toBe("open");
    } finally {
      vi.useRealTimers();
    }
  });

  it("switches chats on the same socket: the old topic is let go, the new one is drawn from its own snapshot", async () => {
    const { fetchImpl, requests } = server({
      c1: {
        messages: [user(1, "first chat")],
        nextBefore: null,
        liveCursor: at(1),
      },
      c2: {
        messages: [user(1, "second chat")],
        nextBefore: null,
        liveCursor: `${P}:1:7`,
      },
    });
    vi.stubGlobal("fetch", fetchImpl);
    const client = new PimClient();
    client.open("c1");
    await flush();
    LiveSocket.at(0).open();
    client.open("c2");
    expect(client.getState()).toMatchObject({ session: "c2", loaded: false });
    await flush();
    expect(JSON.stringify(textOf(client))).toContain("second chat");
    expect(
      requests.filter((url) => url.startsWith("/api/snapshot/chat/")),
    ).toHaveLength(2);
    expect(LiveSocket.all).toHaveLength(1);
    expect(LiveSocket.at(0).subs).toEqual([
      { type: "subscribe", topic: "chat:c1", cursor: at(1) },
      { type: "unsubscribe", topic: "chat:c1" },
      { type: "subscribe", topic: "chat:c2", cursor: `${P}:1:7` },
    ]);
    // Coming back to the first draws it as it was left, before its snapshot.
    client.open("c1");
    expect(client.getState()).toMatchObject({ session: "c1", loaded: true });
  });

  it("reads no list again when the person only moves between chats, but does after the socket really dropped", async () => {
    const { fetchImpl } = server({
      c1: { messages: [user(1, "one")], nextBefore: null, liveCursor: at(1) },
      c2: { messages: [user(1, "two")], nextBefore: null, liveCursor: at(1) },
    });
    vi.stubGlobal("fetch", fetchImpl);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const reread = {
        onSessions: vi.fn(),
        onSettings: vi.fn(),
        onComputer: vi.fn(),
        onVisits: vi.fn(),
      };
      const client = new PimClient();
      client.handlers = {
        ...reread,
        loadSidebar: async () => ({ liveCursor: null, sessions: [] }),
      };
      client.followSidebar(true);
      client.open("c1");
      await vi.advanceTimersByTimeAsync(0);
      LiveSocket.at(0).open();
      for (const chat of ["c2", "c1", "c2", "c1"]) {
        client.open(chat);
        await vi.advanceTimersByTimeAsync(0);
        expect(client.getState().connection).toBe("open");
      }
      for (const handler of Object.values(reread)) {
        expect(handler).not.toHaveBeenCalled();
      }
      // A socket that went down missed what was said meanwhile: those are read again, once it is back.
      LiveSocket.at(0).drop();
      await vi.advanceTimersByTimeAsync(20_000);
      LiveSocket.at(1).open();
      await vi.advanceTimersByTimeAsync(0);
      for (const handler of Object.values(reread)) {
        expect(handler).toHaveBeenCalledTimes(1);
      }
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps connection open while switching chats over an open socket, watches files again only when the socket itself reconnects, and reads connecting while it is down", async () => {
    let releaseC2: (value: Response) => void = () => {};
    const c2Snapshot = new Promise<Response>((resolve) => {
      releaseC2 = resolve;
    });
    const page = (messages: V2Message[], commit: number) =>
      ({
        ok: true,
        status: 200,
        type: "basic",
        json: async () => ({
          messages,
          nextBefore: null,
          liveCursor: at(commit),
        }),
      }) as Response;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/snapshot/chat/c2")) return c2Snapshot;
        if (url.startsWith("/api/snapshot/chat/c1"))
          return page([user(1, "first chat")], 1);
        return {
          ok: false,
          status: 404,
          type: "basic",
          json: async () => ({}),
        } as Response;
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const client = new PimClient();
      client.open("c1");
      await vi.advanceTimersByTimeAsync(0);
      const socket = LiveSocket.at(0);
      socket.open();
      expect(client.getState().connection).toBe("open");
      const stopWatching = client.watchFile("/workspace/a.md", () => {});
      const watches = (s: LiveSocket) =>
        s.sent.filter(
          (frame) => frame.type === "say" && frame.kind === "watch_file",
        );
      expect(watches(socket)).toHaveLength(1);
      // Every connection state shown from here: switching chats must never read as connecting.
      const seen: string[] = [];
      client.subscribe(() => {
        const connection = client.getState().connection;
        if (seen.at(-1) !== connection) seen.push(connection);
      });
      client.open("c2");
      // The new chat's snapshot is still in flight, over a socket that never dropped.
      expect(client.getState()).toMatchObject({
        session: "c2",
        loaded: false,
        connection: "open",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(client.getState().connection).toBe("open");
      expect(watches(socket)).toHaveLength(1);
      releaseC2(page([user(1, "second chat")], 7));
      await vi.advanceTimersByTimeAsync(0);
      expect(client.getState()).toMatchObject({
        loaded: true,
        connection: "open",
      });
      expect(JSON.stringify(textOf(client))).toContain("second chat");
      expect(watches(socket)).toHaveLength(1);
      expect(seen).not.toContain("connecting");
      expect(LiveSocket.all).toHaveLength(1);
      // The socket itself drops: now connecting is honest, until it opens again.
      socket.drop();
      expect(client.getState().connection).toBe("connecting");
      await vi.advanceTimersByTimeAsync(20_000);
      const again = LiveSocket.at(1);
      expect(client.getState().connection).toBe("connecting");
      again.open();
      expect(client.getState().connection).toBe("open");
      expect(watches(again)).toEqual([
        { type: "say", kind: "watch_file", data: { path: "/workspace/a.md" } },
      ]);
      expect(watches(socket)).toHaveLength(1);
      stopWatching();
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a chat just made here as loaded and empty at once, before its snapshot arrives", async () => {
    let release: (value: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        void input;
        return pending;
      }),
    );
    const client = new PimClient();
    client.open("fresh", { knownEmpty: true });
    // Nothing has arrived, yet the chat is made known empty and the socket is the only wait.
    expect(client.getState()).toMatchObject({
      session: "fresh",
      loaded: true,
      connection: "connecting",
      view: { entries: [] },
    });
    release({
      ok: true,
      status: 200,
      type: "basic",
      json: async () => ({
        messages: [user(1, "first message")],
        nextBefore: null,
        liveCursor: at(1),
      }),
    } as Response);
    await flush();
    expect(client.getState().loaded).toBe(true);
    expect(JSON.stringify(textOf(client))).toContain("first message");
    client.close();
  });

  it("forgets the chats it held when access ends, and shows nothing of a snapshot that arrives after", async () => {
    const { fetchImpl } = server({
      c1: {
        messages: [user(1, "ada's private chat")],
        nextBefore: null,
        liveCursor: at(1),
      },
    });
    vi.stubGlobal("fetch", fetchImpl);
    const client = new PimClient();
    client.open("c1");
    await flush();
    expect(JSON.stringify(textOf(client))).toContain("ada's private chat");
    client.stopLive();
    // Whoever is signed in next opens the same chat: it is empty until its own snapshot.
    expect(client.getState()).toMatchObject({ loaded: false, pending: [] });
    expect(client.getState().view.entries).toHaveLength(0);
    client.close();
    client.open("c1");
    expect(client.getState()).toMatchObject({ session: "c1", loaded: false });
    expect(client.getState().view.entries).toHaveLength(0);

    // A snapshot still on its way when access ended is not drawn.
    let release: (value: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (release = resolve))),
    );
    const late = new PimClient();
    late.open("c1");
    await flush();
    late.stopLive();
    release({
      ok: true,
      status: 200,
      type: "basic",
      json: async () => ({
        messages: [user(1, "arrived late")],
        nextBefore: null,
        liveCursor: at(1),
      }),
    } as Response);
    await flush();
    expect(late.getState().loaded).toBe(false);
    expect(late.getState().view.entries).toHaveLength(0);
    // Left open, a client would reopen its chat when the next test sets the server's generation.
    late.close();
    client.close();
  });

  it("pages a long chat: the snapshot holds the newest messages, and older ones come on request", async () => {
    const { fetchImpl } = server({
      c1: {
        messages: [user(3, "newer"), assistant(4, "newest")],
        nextBefore: "3",
        liveCursor: at(4),
      },
      "c1:older": {
        messages: [user(1, "oldest"), assistant(2, "older")],
        nextBefore: null,
        liveCursor: at(4),
      },
    });
    vi.stubGlobal("fetch", fetchImpl);
    const client = new PimClient();
    client.open("c1");
    await flush();
    expect(client.getState()).toMatchObject({ earlier: true });
    expect(client.getState().view.entries.map((e) => e.key)).toEqual([
      "3",
      "4:0",
    ]);
    await client.loadEarlier();
    expect(client.getState().view.entries.map((e) => e.key)).toEqual([
      "1",
      "2:0",
      "3",
      "4:0",
    ]);
    expect(client.getState().earlier).toBe(false);
  });

  it("coalesces concurrent loadEarlier calls into a single request and stops if a server returns the same cursor", async () => {
    let resolveOlder!: (response: Response) => void;
    let olderCalls = 0;
    const { fetchImpl: baseFetch } = server({
      c1: {
        messages: [user(3, "newer"), assistant(4, "newest")],
        nextBefore: "3",
        liveCursor: at(4),
      },
    });
    const fetchImpl: typeof fetch = (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/snapshot/chat/c1") && url.includes("before=3")) {
        olderCalls += 1;
        return new Promise<Response>((resolve) => {
          resolveOlder = resolve;
        });
      }
      return baseFetch(typeof input === "string" ? input : input.toString());
    };
    vi.stubGlobal("fetch", fetchImpl);
    const client = new PimClient();
    client.open("c1");
    await flush();
    const p1 = client.loadEarlier();
    const p2 = client.loadEarlier();
    expect(olderCalls).toBe(1);
    resolveOlder(
      new Response(
        JSON.stringify({
          messages: [user(1, "oldest"), assistant(2, "older")],
          nextBefore: "3",
          liveCursor: at(4),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await Promise.all([p1, p2]);
    expect(olderCalls).toBe(1);
    expect(client.getState().earlier).toBe(false);
  });

  it("keeps the sidebar current with the live service's summaries, one chat's line at a time", async () => {
    const { fetchImpl } = server({});
    vi.stubGlobal("fetch", fetchImpl);
    const loadSidebar = vi.fn(async () => ({
      liveCursor: at(5),
      sessions: [],
    }));
    const onSidebarSummary = vi.fn();
    const client = new PimClient();
    client.handlers = { loadSidebar, onSidebarSummary };
    client.followSidebar(true);
    await flush();
    expect(loadSidebar).toHaveBeenCalledTimes(1);
    const socket = LiveSocket.at(0);
    socket.open();
    expect(socket.subs).toEqual([
      { type: "subscribe", topic: "sidebar", cursor: at(5) },
    ]);
    const row = {
      chatId: "c9",
      title: "New",
      busy: true,
      unread: false,
      updatedAt: 10,
    };
    socket.say({
      type: "event",
      topic: "sidebar",
      cursor: at(6),
      kind: "sidebar.summary",
      data: row,
    });
    expect(onSidebarSummary).toHaveBeenCalledWith(row);
    // A commit's several events arrive together, as one batch.
    socket.say({
      type: "event",
      topic: "sidebar",
      cursor: at(7),
      kind: "batch",
      data: {
        events: [
          { kind: "sidebar.summary", data: { ...row, chatId: "c8" } },
          { kind: "sidebar.summary", data: { ...row, chatId: "c7" } },
        ],
      },
    });
    expect(onSidebarSummary.mock.calls.map(([r]) => r.chatId)).toEqual([
      "c9",
      "c8",
      "c7",
    ]);
    // No chat is open: the page makes no request for one.
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("shows a chat opened or paged in the middle of a long tool call as working, as the sidebar said", async () => {
    const { fetchImpl } = server({
      c1: {
        messages: [user(3, "export"), assistant(4, "on it")],
        nextBefore: "3",
        liveCursor: at(4),
      },
      "c1:older": {
        messages: [user(1, "before"), assistant(2, "ok")],
        nextBefore: null,
        liveCursor: at(4),
      },
    });
    vi.stubGlobal("fetch", fetchImpl);
    const client = new PimClient();
    client.handlers = {
      loadSidebar: async () => ({
        liveCursor: at(5),
        sessions: [{ id: "c1", busy: true }],
      }),
    };
    client.followSidebar(true);
    await flush();
    client.open("c1");
    await flush();
    expect(client.getState().view.running).toBe(true);
    await client.loadEarlier();
    expect(client.getState().view.running).toBe(true);
    // The sidebar's summary that ends the turn still ends it.
    const socket = LiveSocket.at(0);
    socket.open();
    socket.say({
      type: "event",
      topic: "sidebar",
      cursor: at(6),
      kind: "sidebar.summary",
      data: {
        chatId: "c1",
        title: null,
        busy: false,
        unread: false,
        updatedAt: 1,
      },
    });
    expect(client.getState().view.running).toBe(false);
  });

  it("subscribes to the sidebar from its first page while older pages are still loading, and settles the open chat's busy state when they land", async () => {
    const { fetchImpl } = server({
      c1: {
        messages: [user(3, "export"), assistant(4, "on it")],
        nextBefore: null,
        liveCursor: at(4),
      },
    });
    vi.stubGlobal("fetch", fetchImpl);
    let landRest: (sessions: { id: string; busy: boolean }[]) => void =
      () => {};
    const rest = new Promise<{ id: string; busy: boolean }[]>((resolve) => {
      landRest = resolve;
    });
    const client = new PimClient();
    client.handlers = {
      loadSidebar: async () => ({
        liveCursor: at(5),
        sessions: [],
        rest,
      }),
    };
    client.followSidebar(true);
    client.open("c1");
    await flush();
    // The open chat is not in the sidebar's first page, so nothing says it is at work yet.
    expect(client.getState().view.running).toBe(false);
    const socket = LiveSocket.at(0);
    socket.open();
    // Subscribed from the first page's cursor without waiting for the rest.
    expect(socket.subs).toEqual([
      { type: "subscribe", topic: "sidebar", cursor: at(5) },
      { type: "subscribe", topic: "chat:c1", cursor: at(4) },
    ]);
    landRest([{ id: "c1", busy: true }]);
    await flush();
    expect(client.getState().view.running).toBe(true);
    client.close();
  });

  it("shows the messages queued behind the running turn, from the snapshot and as the live queue changes, and the line said of a step's tool calls", async () => {
    const queued = [{ id: 7, mode: "followUp", content: "and then this" }];
    const { fetchImpl } = server({
      c1: {
        messages: [user(1, "go")],
        queue: queued,
        nextBefore: null,
        liveCursor: at(1),
      } as never,
    });
    vi.stubGlobal("fetch", fetchImpl);
    const client = new PimClient();
    client.handlers = {};
    client.open("c1");
    await flush();
    expect(client.getState().view.queue).toEqual([
      { id: 7, text: "and then this", images: 0, steer: false },
    ]);
    const socket = LiveSocket.at(0);
    socket.open();
    socket.say({
      type: "event",
      topic: "chat:c1",
      cursor: at(2),
      kind: "queue",
      data: { items: [{ ...queued[0], mode: "steer" }] },
    });
    expect(client.getState().view.queue).toEqual([
      { id: 7, text: "and then this", images: 0, steer: true },
    ]);
    socket.say({
      type: "event",
      topic: "chat:c1",
      cursor: at(3),
      kind: "queue",
      data: { items: [] },
    });
    expect(client.getState().view.queue).toEqual([]);
    // What the agent is doing, said of the calls of its step, for the chat on screen alone.
    socket.say({
      type: "notice",
      kind: "progress",
      data: { session: "c2", calls: ["call-1"], text: "Elsewhere" },
    });
    expect(client.getState().view.lines).toEqual({});
    socket.say({
      type: "notice",
      kind: "progress",
      data: {
        session: "c1",
        calls: ["call-1", "call-2"],
        text: "Comparing flight prices",
      },
    });
    expect(client.getState().view.lines).toEqual({
      "call-1": "Comparing flight prices",
      "call-2": "Comparing flight prices",
    });
  });

  it("wipes what was kept when access ends: 4003 stops the connection and tells the app", async () => {
    const { fetchImpl } = server({
      c1: { messages: [], nextBefore: null, liveCursor: null },
    });
    vi.stubGlobal("fetch", fetchImpl);
    const onUnauthorized = vi.fn();
    const client = new PimClient();
    client.handlers = { onUnauthorized };
    client.open("c1");
    await flush();
    LiveSocket.at(0).open();
    LiveSocket.at(0).drop(4003);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(client.getState().connection).toBe("closed");
  });

  it("hears what the Live service says happened: a notification, an approval, a setting, the computer, tasks, a visit", async () => {
    const { fetchImpl } = server({
      c1: { messages: [], nextBefore: null, liveCursor: null },
    });
    vi.stubGlobal("fetch", fetchImpl);
    const handlers = {
      onNotification: vi.fn(),
      onApproval: vi.fn(),
      onSettings: vi.fn(),
      onComputer: vi.fn(),
      onTasks: vi.fn(),
      onVisits: vi.fn(),
    };
    const client = new PimClient();
    client.handlers = handlers;
    client.open("c1");
    await flush();
    const socket = LiveSocket.at(0);
    socket.open();
    const notification = {
      id: "n1",
      kind: "mention",
      title: "Ada",
      body: "hi",
    };
    const approval = { id: "ap1", action: "http_request", status: "pending" };
    socket.say({ type: "notice", kind: "notification", data: notification });
    socket.say({ type: "notice", kind: "approval", data: approval });
    socket.say({ type: "notice", kind: "settings" });
    socket.say({ type: "notice", kind: "computer" });
    socket.say({ type: "notice", kind: "tasks", data: { session: "c1" } });
    socket.say({ type: "notice", kind: "visits" });
    expect(handlers.onNotification).toHaveBeenCalledWith(notification);
    expect(handlers.onApproval).toHaveBeenCalledWith(approval);
    expect(handlers.onSettings).toHaveBeenCalledTimes(1);
    expect(handlers.onComputer).toHaveBeenCalledTimes(1);
    expect(handlers.onTasks).toHaveBeenCalledWith("c1");
    expect(handlers.onVisits).toHaveBeenCalledTimes(1);
  });

  it("asks the server to watch a file, hears of its changes, answers an agent's canvas question, and asks again after a reconnect", async () => {
    const { fetchImpl } = server({
      c1: { messages: [], nextBefore: null, liveCursor: null },
    });
    vi.stubGlobal("fetch", fetchImpl);
    const client = new PimClient();
    const onSessions = vi.fn();
    client.handlers = { onSessions };
    client.open("c1");
    await flush();
    const socket = LiveSocket.at(0);
    const changes: unknown[] = [];
    // Watching before the socket is up is asked for as it comes up.
    const stop = client.watchFile("/workspace/a.md", (change) =>
      changes.push(change),
    );
    socket.open();
    const said = () => socket.sent.filter((frame) => frame.type === "say");
    expect(said()).toEqual([
      { type: "say", kind: "watch_file", data: { path: "/workspace/a.md" } },
    ]);
    socket.say({
      type: "notice",
      kind: "file_changed",
      data: {
        path: "/workspace/a.md",
        kind: "modified",
        sha256: "abc",
        size: 3,
      },
    });
    expect(changes).toEqual([{ kind: "modified", sha256: "abc", size: 3 }]);
    // An agent asks what the canvas shows; the app answers on the same socket.
    const requests: unknown[] = [];
    client.listenCanvas((request) => requests.push(request));
    socket.say({
      type: "notice",
      kind: "canvas_query",
      data: { session: "c1", request: "r1", what: "tabs" },
    });
    expect(requests).toEqual([{ type: "query", request: "r1", what: "tabs" }]);
    client.answerCanvas("r1", { tabs: [], active: null } as never);
    expect(said().at(-1)).toMatchObject({
      kind: "canvas_answer",
      data: { request: "r1" },
    });
    // The socket drops and comes back as a new connection: what it held is asked for again, and what notices said meanwhile is read again.
    vi.useFakeTimers();
    try {
      socket.drop();
      expect(onSessions).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20_000);
    } finally {
      vi.useRealTimers();
    }
    const again = LiveSocket.at(LiveSocket.all.length - 1);
    again.open();
    expect(again.sent.filter((frame) => frame.type === "say")).toEqual([
      { type: "say", kind: "watch_file", data: { path: "/workspace/a.md" } },
    ]);
    expect(onSessions).toHaveBeenCalledTimes(1);
    stop();
    expect(again.sent.filter((frame) => frame.type === "say").at(-1)).toEqual({
      type: "say",
      kind: "unwatch_file",
      data: { path: "/workspace/a.md" },
    });
  });
});

describe("opening a chat before the server's generation is known", () => {
  it("awaits the probe and opens no v1 socket against a v2 server", async () => {
    resetServerGeneration();
    const { fetchImpl } = server({
      c1: { messages: [user(1, "hello")], nextBefore: null, liveCursor: at(1) },
    });
    // The probe asks for the sidebar's first snapshot, which only v2 serves.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/api/snapshot/sidebar")) {
          return {
            ok: true,
            status: 200,
            type: "basic",
            json: async () => ({
              sessions: [],
              coding: [],
              nextAfter: null,
              liveCursor: null,
            }),
          } as Response;
        }
        void init;
        return fetchImpl(input);
      }),
    );
    const client = new PimClient();
    client.open("c1");
    // While the probe is in flight, no socket of either kind has been opened.
    expect(LiveSocket.all).toEqual([]);
    await flush();
    await flush();
    // The one socket is the Live service's, never a v1 chat socket.
    expect(LiveSocket.all.map((socket) => socket.url)).toEqual([
      "ws://pim.test/api/ws",
    ]);
    expect(client.getState()).toMatchObject({ session: "c1", loaded: true });
  });

  it("prewarms a chat on v2, opens it in 0ms from liveCursor without a duplicate HTTP fetch, and bypasses cache on snapshot_required", async () => {
    setServerGeneration("v2");
    const { fetchImpl, requests } = server({
      c1: { messages: [user(1, "one")], nextBefore: null, liveCursor: at(1) },
      c2: { messages: [user(2, "two")], nextBefore: null, liveCursor: at(2) },
    });
    vi.stubGlobal("fetch", fetchImpl);
    const client = new PimClient();
    client.open("c1");
    await flush();
    const socket = LiveSocket.at(0);
    socket.open();
    expect(requests).toEqual(["/api/snapshot/chat/c1?limit=100"]);

    // Hover-warming c2 prefetches it ahead of clicking.
    client.warm("c2");
    await flush();
    expect(requests).toEqual([
      "/api/snapshot/chat/c1?limit=100",
      "/api/snapshot/chat/c2?limit=100",
    ]);

    // Opening c2 uses the warmed snapshot + liveCursor immediately with zero extra HTTP fetch.
    client.open("c2");
    await flush();
    expect(requests).toHaveLength(2);
    expect(client.getState()).toMatchObject({ session: "c2", loaded: true });
    expect(client.getState().view.entries).toHaveLength(1);
    expect(socket.subs.at(-1)).toEqual({
      type: "subscribe",
      topic: "chat:c2",
      cursor: at(2),
    });

    // If Live reports snapshot_required (e.g. cursor expired), the cache is bypassed for a fresh snapshot.
    socket.say({
      type: "snapshot_required",
      topic: "chat:c2",
      reason: "expired",
    });
    await flush();
    expect(requests).toEqual([
      "/api/snapshot/chat/c1?limit=100",
      "/api/snapshot/chat/c2?limit=100",
      "/api/snapshot/chat/c2?limit=100",
    ]);
  });

  it("does not open a v1 socket or flip to Connecting when sending a message on a newly started v2 chat", async () => {
    setServerGeneration("v2");
    const { fetchImpl } = server({
      "new-1": { messages: [], nextBefore: null, liveCursor: null },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/messages") && init?.method === "POST") {
          return {
            ok: true,
            status: 202,
            json: async () => ({ ok: true }),
          } as Response;
        }
        return fetchImpl(input);
      }),
    );
    const client = new PimClient();
    client.open("new-1", { knownEmpty: true });
    await flush();
    const socket = LiveSocket.at(0);
    socket.open();
    expect(client.getState().connection).toBe("open");

    await client.send("hello");
    // Only the single v2 /api/ws socket was ever opened — never a v1 /api/ws?session=... socket.
    expect(LiveSocket.all.map((s) => s.url)).toEqual(["ws://pim.test/api/ws"]);
    expect(client.getState().connection).toBe("open");
  });
});
