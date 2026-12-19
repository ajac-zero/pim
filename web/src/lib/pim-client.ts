import type { AgentEvent } from "@earendil-works/pi-durable";
import { useSyncExternalStore } from "react";
import { rememberCanvasTab } from "~/lib/canvas";
import { wipeV2Cache } from "~/lib/live-cache";
import { type V2Chat, type V2Handlers, V2Link } from "~/lib/live-link";
import { type MessageItem, messageText } from "~/lib/openresponses";
import {
  ApiError,
  type Approval,
  type PimNotification,
  pim,
  type ServerMessage,
  type UserContent,
} from "~/lib/pim-api";
import {
  EMPTY_STREAM,
  reduce,
  reduceAll,
  type SessionView,
  type StreamState,
} from "~/lib/pim-view";
import { type PimOsOpen, parsePimOsOpen, pimOsAction } from "~/lib/pimos-links";
import {
  onServerGeneration,
  probeServer,
  resetServerGeneration,
  serverGeneration,
} from "~/lib/server-capabilities";

/**
 * The live connection to the session on screen. It lives outside React so
 * it survives route changes, and reconnects with backoff: Pim's socket
 * starts every connection with a snapshot, so there is nothing to resume.
 * A socket can look open long after the network under it is gone, so it is
 * pinged, and one that stops answering is replaced; coming back online or
 * to the page checks it at once.
 * Opening another chat moves the open socket to it rather than connecting
 * again, and a chat opened before shows as it was left until its snapshot
 * arrives, so switching between chats doesn't wait on the network. A chat
 * about to be opened is warmed: its snapshot is fetched without following
 * it, so it opens as it is now rather than as it was left.
 */

/** `stale`: open, but a ping has gone unanswered for a while. */
export type ConnectionState = "connecting" | "open" | "stale" | "closed";

/** A message the person sent that the chat doesn't show yet. */
export type PendingSend = {
  content: UserContent;
  /** Pim places a message sent again under the same id only once. */
  operationId: string;
  /**
   * `sending`: on its way. `sent`: Pim has it, and it is about to show.
   * `failed`: it didn't go, and waits for the person to retry or discard it.
   */
  status: "sending" | "sent" | "failed";
  /** The chat's last entry when it was sent: anything after it is newer. */
  after: string | null;
  /** The queue when it was sent, by id: the messages in it then aren't this one. */
  queued: readonly number[];
};

export type ClientState = {
  session: string | null;
  connection: ConnectionState;
  view: SessionView;
  /** Whether `view` shows the followed session: as its snapshot has it, or as it was left. */
  loaded: boolean;
  /** Whether the followed session's snapshot has arrived, so `view` is current. */
  synced: boolean;
  /** The followed session's messages sent but not yet in the transcript, oldest first. */
  pending: readonly PendingSend[];
  /** Pim v2 only: it holds older messages than the view has, and `loadEarlier` fetches the next page. */
  earlier: boolean;
};

export type ClientHandlers = {
  onNotification?: (notification: PimNotification) => void;
  onApproval?: (approval: Approval) => void;
  /** Someone shared their space with you, or took it back. */
  onVisits?: () => void;
  /** A run started or ended, so lists (titles, order) may have changed. */
  onActivity?: (session: string) => void;
  /** The session list changed outside a run: a chat got its title. */
  onSessions?: () => void;
  /** The tasks a chat led to changed. */
  onTasks?: (session: string) => void;
  /** Your computer was connected or removed, came online or went offline. */
  onComputer?: () => void;
  onSettings?: () => void;
  /** PimOS asks to show something outside a chat's canvas: an app in a browser tab, the computer's terminal or desktop. Canvas opens never reach it: they go to the canvas of the chat they name, or are kept for that chat. */
  onPimOsOpen?: (open: PimOsOpen) => void;
  /** Pim v2: reads the sidebar's snapshot into the lists, and says where to follow it from. */
  loadSidebar?: V2Handlers["loadSidebar"];
  /** Pim v2: a chat's line in the sidebar changed. */
  onSidebarSummary?: V2Handlers["onSidebarSummary"];
  /** Pim v2: a chat was deleted and leaves the sidebar. */
  onSidebarDeleted?: V2Handlers["onSidebarDeleted"];
  onCodingSummary?: () => void;
  /** Pim v2: access ended. */
  onUnauthorized?: () => void;
};

/** A change to a file the app watches, as Pim reports it. */
export type FileChange = {
  kind: "modified" | "created" | "deleted" | "renamed" | "unwatched";
  sha256: string | null;
  size: number | null;
};

/** What an agent asks of the canvas of the chat on screen. An `open` names a file's path, or the tab of a computer app (`computerAppTab`). */
export type CanvasRequest =
  | { type: "open"; path: string; line?: number }
  | { type: "query"; request: string; what: "tabs" | "selection" };

/** What the canvas answers a query with: the file tabs, the one shown, and the selection in it when asked for. */
export type CanvasAnswer = {
  tabs: { path: string; dirty: boolean }[];
  active: string | null;
  selection?: {
    path: string;
    from: { line: number; column: number };
    to: { line: number; column: number };
    text: string;
  } | null;
};

/** A path as Pim names it in a file's events: dots resolved, no repeated slashes. */
export function canonicalPath(path: string) {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

const MAX_BACKOFF_MS = 15_000;
/** How often an open socket is pinged. Pim answers without waking. */
const HEARTBEAT_MS = 20_000;
/** A socket that says nothing this long after a ping is dead, however open it looks. */
const PING_TIMEOUT_MS = 10_000;
/** Back online or on the page again, the person is waiting: the check is quicker. */
const WAKE_TIMEOUT_MS = 4_000;
/** A ping unanswered this long shows the connection as stale. */
const STALE_MS = 3_000;
/** A socket that says nothing this long after connecting is given up and tried again. */
const CONNECT_TIMEOUT_MS = 15_000;
/** How long sending a message may take before it is tried again. */
const SEND_TIMEOUT_MS = 20_000;
/** The waits before each try again of a message that didn't go. */
const SEND_RETRY_MS = [1_000, 3_000];
/** How many chats' last views are kept, most recently followed first. */
const REMEMBERED_VIEWS = 10;
/** A chat warmed this recently, and not opened and left since, isn't fetched again: the pointer can pass over a tab many times. */
const WARM_INTERVAL_MS = 5_000;
/** Warming asks for a snapshot with this before the session as the command's id. */
const WARM_ID = "warm:";

export class PimClient {
  #state: ClientState = {
    session: null,
    connection: "closed",
    view: EMPTY_STREAM.view,
    loaded: false,
    synced: false,
    pending: [],
    earlier: false,
  };
  #stream: StreamState = EMPTY_STREAM;
  /** Pim v2's link, once the server is known to be v2: HTTP snapshots and the Live service in place of the chat's own socket. */
  #v2: V2Link | null = null;
  #sidebarLive = false;
  /** The last stream state of chats followed before, by session. */
  #remembered = new Map<string, StreamState>();
  /** When each chat was last warmed. */
  #warmed = new Map<string, number>();
  #socket: WebSocket | null = null;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #attempt = 0;
  #heartbeat: ReturnType<typeof setInterval> | null = null;
  /** Drops the socket unless it says something first; `#due` is when. */
  #deadline: ReturnType<typeof setTimeout> | null = null;
  #due = 0;
  #stale: ReturnType<typeof setTimeout> | null = null;
  #listening = false;
  /** Messages not yet in their chat's transcript, by session, so they wait there while another chat is open. */
  #pending = new Map<string, readonly PendingSend[]>();
  /** The request of each message on its way, by operation id. */
  #sending = new Map<string, AbortController>();
  #listeners = new Set<() => void>();
  /** Who hears of each watched file, by its canonical path; Pim is asked to watch a file while someone does. */
  #files = new Map<string, Set<(change: FileChange) => void>>();
  #canvas = new Set<(request: CanvasRequest) => void>();
  /** Canvas asks for the chat on screen that arrived before its canvas was listening, by session: delivered at once when one listens. */
  #canvasWaiting = new Map<string, CanvasRequest[]>();
  handlers: ClientHandlers = {};

  constructor() {
    // Learning the server is v2 while a chat is open: that chat moves to snapshots and the Live service.
    onServerGeneration(() => {
      if (serverGeneration() !== "v2") return;
      this.#v2Link().followSidebar(this.#sidebarLive);
      const session = this.#state.session;
      if (session && !this.#v2Following) {
        this.close();
        this.open(session);
      }
    });
  }

  #v2Following = false;

  #v2Link(): V2Link {
    this.#v2 ??= new V2Link({
      handlers: {
        loadSidebar: async (reason) =>
          (await this.handlers.loadSidebar?.(reason)) ?? {
            liveCursor: null,
            sessions: [],
          },
        onSidebarSummary: (row) => this.handlers.onSidebarSummary?.(row),
        onSidebarDeleted: (chatId) => this.handlers.onSidebarDeleted?.(chatId),
        onCodingSummary: () => this.handlers.onCodingSummary?.(),
        onUnauthorized: () => {
          this.#v2?.clearCache();
          void wipeV2Cache();
          resetServerGeneration();
          this.handlers.onUnauthorized?.();
        },
        onNotice: (kind, data) => this.#notice(kind, data),
        onReconnected: () => {
          // Notices said while the socket was down were missed: what they stand for is read again.
          this.handlers.onSessions?.();
          this.handlers.onSettings?.();
          this.handlers.onComputer?.();
          this.handlers.onVisits?.();
        },
      },
      onChat: (chat) => this.#chatArrived(chat),
      // The connection shown is the WebSocket's own, not whether every followed topic has synced:
      // switching chats syncs the new one over a socket that never dropped, and must not read as
      // connecting. A new connection holds none of the files this app asked to hear of, so they are
      // watched again when the socket itself opens, and only then.
      onConnection: (connected) => {
        if (connected) {
          this.#rewatch();
          this.#set({ connection: "open" });
        } else if (this.#v2?.status !== "offline") {
          this.#set({ connection: "connecting" });
        }
      },
      onStatus: (status) => {
        if (status === "offline") this.#set({ connection: "closed" });
      },
      persistCache: true,
    });
    return this.#v2;
  }

  /** Pim v2: what the Live service says happened (a notice) is handled as the chat's own socket's messages were. */
  #notice(kind: string, data: unknown) {
    const body = (
      typeof data === "object" && data !== null ? data : {}
    ) as Record<string, unknown>;
    const message =
      kind === "notification"
        ? { type: kind, notification: data }
        : kind === "approval"
          ? { type: kind, approval: data }
          : { ...body, type: kind };
    this.#receive(message as unknown as ServerMessage);
  }

  /** Pim v2: the sidebar follows the live service for as long as the app is open. */
  followSidebar(on: boolean) {
    this.#sidebarLive = on;
    if (serverGeneration() === "v2") this.#v2Link().followSidebar(on);
  }

  /** The session the last `open` asked for, so a probe resolving late opens only what is still wanted. */
  #openIntent: string | null = null;

  /** Pim v2: a chat's snapshot or a live update arrived: it shows at once, whatever the socket is doing. */
  #chatArrived(chat: V2Chat) {
    if (chat.session !== this.#state.session) return;
    const before = this.#stream.view;
    this.#stream = chat.stream;
    this.#remember(chat.session, chat.stream);
    this.#set({
      view: chat.stream.view,
      loaded: true,
      synced: true,
      earlier: chat.earlier,
      pending: this.#placed(chat.session, before),
    });
    if (before.running !== chat.stream.view.running) {
      this.handlers.onActivity?.(chat.session);
    }
  }

  /** Signing out: the Live connection and what it followed go, and so does everything this tab kept of chats. */
  stopLive() {
    this.#sidebarLive = false;
    this.#v2?.clearCache();
    this.#v2?.stop();
    this.#v2 = null;
    this.#v2Following = false;
    void wipeV2Cache();
    this.forget();
  }

  /**
   * Drops what was kept of chats in memory: the last views, the messages not yet in a transcript and the requests sending them. Access
   * ended or another account is signed in, and their chats are not for whoever comes next; what is on screen is empty until its own snapshot.
   */
  forget() {
    for (const controller of this.#sending.values()) controller.abort();
    this.#sending.clear();
    this.#remembered.clear();
    this.#warmed.clear();
    this.#pending.clear();
    this.#canvasWaiting.clear();
    this.#v2?.clearCache();
    void wipeV2Cache();
    this.#stream = EMPTY_STREAM;
    this.#set({
      view: EMPTY_STREAM.view,
      loaded: false,
      synced: false,
      pending: [],
      earlier: false,
    });
  }

  /** Pim v2: fetches the next page of older messages. */
  async loadEarlier() {
    await this.#v2?.loadEarlier();
  }

  #openV2(session: string, knownEmpty = false) {
    if (this.#state.session === session && this.#v2Following) return;
    if (this.#state.session) this.#warmed.delete(this.#state.session);
    // Whatever chat socket there was is let go: this one is not a socket of its own.
    if (this.#retry) clearTimeout(this.#retry);
    this.#retry = null;
    this.#drop();
    const remembered = this.#remembered.get(session);
    this.#stream = remembered ?? EMPTY_STREAM;
    this.#v2Following = true;
    const link = this.#v2Link();
    this.#set({
      session,
      view: this.#stream.view,
      // A chat just made here is known empty, so it shows at once instead of waiting on its snapshot.
      loaded: remembered !== undefined || knownEmpty,
      synced: false,
      earlier: false,
      pending: this.#pending.get(session) ?? [],
      connection: link.connected
        ? "open"
        : link.status === "offline"
          ? "closed"
          : "connecting",
    });
    link.followSidebar(this.#sidebarLive);
    link.followChat(session);
  }

  /**
   * Hears of changes to a file of yours, and of how it is as soon as the
   * watch starts. Pim watches the file for as long as anyone here does, and
   * the watch comes back after a reconnect. Returns how to stop.
   */
  watchFile(path: string, listener: (change: FileChange) => void) {
    const key = canonicalPath(path);
    let heard = this.#files.get(key);
    if (!heard) {
      heard = new Set();
      this.#files.set(key, heard);
      this.#sendFile("watch_file", key);
    }
    heard.add(listener);
    return () => {
      heard.delete(listener);
      if (heard.size > 0 || this.#files.get(key) !== heard) return;
      this.#files.delete(key);
      this.#sendFile("unwatch_file", key);
    };
  }

  #sendFile(type: "watch_file" | "unwatch_file", path: string) {
    if (serverGeneration() === "v2") {
      this.#v2?.say(type, { path });
      return;
    }
    if (this.#socket?.readyState === WebSocket.OPEN) {
      this.#socket.send(JSON.stringify({ type, path }));
    }
  }

  /** Asks Pim to watch every file listened for again: it has a new connection, or lost track of the old. */
  #rewatch() {
    for (const path of this.#files.keys()) this.#sendFile("watch_file", path);
  }

  /** Hears of what agents ask of the canvas of the chat on screen. Returns how to stop. */
  listenCanvas(listener: (request: CanvasRequest) => void) {
    this.#canvas.add(listener);
    const session = this.#state.session;
    const waiting = session ? this.#canvasWaiting.get(session) : undefined;
    if (session && waiting?.length) {
      this.#canvasWaiting.delete(session);
      for (const request of waiting)
        for (const current of [...this.#canvas]) current(request);
    }
    return () => {
      this.#canvas.delete(listener);
    };
  }

  /**
   * Gives an agent's canvas ask to the chat it names: live to its canvas when
   * that chat is on screen and listening, kept for that chat when no canvas is
   * listening for it yet (delivered when one listens, line included), and
   * remembered under that chat when another chat is on screen. A background
   * ask never switches the person's chat or touches the canvas on screen.
   */
  #deliverCanvas(session: string, request: CanvasRequest) {
    if (session !== this.#state.session) {
      // The remembered canvas names no line, so a kept file opens at its start.
      if (request.type === "open") rememberCanvasTab(session, request.path);
      return;
    }
    if (this.#canvas.size > 0) {
      for (const listener of [...this.#canvas]) listener(request);
      return;
    }
    const waiting = this.#canvasWaiting.get(session) ?? [];
    waiting.push(request);
    this.#canvasWaiting.set(session, waiting);
  }

  answerCanvas(request: string, answer: CanvasAnswer) {
    if (serverGeneration() === "v2") {
      this.#v2?.say("canvas_answer", { request, ...answer });
      return;
    }
    if (this.#socket?.readyState !== WebSocket.OPEN) return;
    this.#socket.send(
      JSON.stringify({ type: "canvas_answer", request, ...answer }),
    );
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getState = () => this.#state;

  #set(patch: Partial<ClientState>) {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener();
  }

  /**
   * Follows `session`, dropping whatever was followed before. `knownEmpty`: the chat was just made
   * (by `useStartChat`), so on Pim v2 it shows as loaded and empty at once rather than waiting for
   * its snapshot; the snapshot still arrives and is drawn over it.
   */
  open(session: string, options?: { knownEmpty?: boolean }) {
    this.#listen();
    this.#openIntent = session;
    if (serverGeneration() === "v2")
      return this.#openV2(session, options?.knownEmpty ?? false);
    if (serverGeneration() === "unknown") {
      // Not yet known whether this Pim speaks v1 or v2: opening the v1 socket now would hand a v2
      // server a chat socket it cannot serve (it waits, times out, and reconnects). Ask first; the
      // generation listener (or this continuation, if the probe decided nothing) opens the right way.
      void probeServer().then(() => {
        if (this.#openIntent !== session) return;
        if (serverGeneration() === "v2")
          this.#openV2(session, options?.knownEmpty ?? false);
        else if (serverGeneration() === "v1") this.#openV1(session);
        else if (!this.#v2Following) this.#openV1(session);
      });
      return;
    }
    return this.#openV1(session);
  }

  /** The v1 path of `open`: one socket to the chat's own session. */
  #openV1(session: string) {
    if (this.#state.session === session && this.#socket) return;
    // The chat left behind starts to age: it can be warmed again at once.
    if (this.#state.session) this.#warmed.delete(this.#state.session);
    const remembered = this.#remembered.get(session);
    this.#stream = remembered ?? EMPTY_STREAM;
    const following = {
      session,
      view: this.#stream.view,
      loaded: remembered !== undefined,
      synced: false,
      pending: this.#pending.get(session) ?? [],
    };
    const socket = this.#socket;
    if (socket?.readyState === WebSocket.OPEN) {
      // The old session's events still on their way are dropped: they name it.
      this.#set(following);
      socket.send(JSON.stringify({ type: "follow", session }));
      return;
    }
    this.close();
    this.#set({ ...following, connection: "connecting" });
    this.#connect();
  }

  /**
   * Fetches a chat's snapshot ahead of opening it, as the pointer rests on
   * a link to it, over the socket that's already open.
   */
  warm(session: string) {
    if (session === this.#state.session) return;
    if (serverGeneration() === "v2") {
      this.#v2Link().warmChat(session);
      return;
    }
    const socket = this.#socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    if (Date.now() - (this.#warmed.get(session) ?? 0) < WARM_INTERVAL_MS) {
      return;
    }
    this.#warmed.set(session, Date.now());
    socket.send(
      JSON.stringify({ type: "snapshot", id: `${WARM_ID}${session}`, session }),
    );
  }

  /** Pim v2: gently prefetches a short list of recent chats in the background. */
  warmRecent(sessions: readonly string[]) {
    if (serverGeneration() === "v2") this.#v2Link().warmChats(sessions);
  }

  /** Drops one deleted chat from local memory and v2 caches immediately. */
  forgetChat(session: string) {
    this.#remembered.delete(session);
    this.#warmed.delete(session);
    this.#pending.delete(session);
    this.#v2?.forgetChat(session);
  }

  /** Pim v2: newest cursor applied to the sidebar topic. */
  get sidebarCursor(): string | null {
    return this.#v2?.sidebarCursor ?? null;
  }

  #remember(session: string, stream: StreamState) {
    this.#remembered.delete(session);
    this.#remembered.set(session, stream);
    if (this.#remembered.size > REMEMBERED_VIEWS) {
      const [oldest] = this.#remembered.keys();
      if (oldest !== undefined) this.#remembered.delete(oldest);
    }
  }

  close() {
    this.#openIntent = null;
    if (this.#retry) clearTimeout(this.#retry);
    this.#retry = null;
    this.#drop();
    if (this.#v2Following) {
      this.#v2Following = false;
      this.#v2?.followChat(null);
    }
    this.#set({ session: null, connection: "closed" });
  }

  #connect() {
    // Pim v2 speaks through V2Link's single /api/ws socket; never open a v1 per-session socket.
    if (this.#v2Following || serverGeneration() === "v2") return;
    const session = this.#state.session;
    if (!session) return;
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(
      `${scheme}://${location.host}/api/ws?session=${encodeURIComponent(session)}`,
    );
    this.#socket = socket;
    // Until the new socket's snapshot, its events could land on an older view.
    this.#set({ connection: "connecting", synced: false });
    this.#expect(socket, CONNECT_TIMEOUT_MS);
    socket.addEventListener("open", () => {
      if (this.#socket !== socket) return;
      this.#attempt = 0;
      this.#set({ connection: "open" });
      this.#rewatch();
      this.#heartbeat = setInterval(
        () => this.#check(PING_TIMEOUT_MS),
        HEARTBEAT_MS,
      );
    });
    socket.addEventListener("message", (event) => {
      if (this.#socket !== socket) return;
      this.#heard();
      if (event.data === "pong") return;
      this.#receive(JSON.parse(String(event.data)) as ServerMessage);
    });
    socket.addEventListener("close", () => this.#lost(socket));
  }

  /** The socket closed or went quiet: it is let go, and another connects after a backoff. */
  #lost(socket: WebSocket) {
    if (this.#socket !== socket) return;
    this.#drop();
    this.#set({ connection: "connecting" });
    const delay = Math.min(1000 * 2 ** this.#attempt, MAX_BACKOFF_MS);
    this.#attempt++;
    // Jittered, so the sockets one deploy dropped don't all come back at once.
    this.#retry = setTimeout(
      () => {
        this.#retry = null;
        this.#connect();
      },
      delay / 2 + (Math.random() * delay) / 2,
    );
  }

  /** Lets the socket go, with its timers; its events are ignored from now on. */
  #drop() {
    const socket = this.#socket;
    this.#socket = null;
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    if (this.#deadline) clearTimeout(this.#deadline);
    if (this.#stale) clearTimeout(this.#stale);
    this.#heartbeat = this.#deadline = this.#stale = null;
    socket?.close();
  }

  /** Gives `socket` until `timeout` from now to say something, or it is dropped as dead. */
  #expect(socket: WebSocket, timeout: number) {
    const due = Date.now() + timeout;
    if (this.#deadline && this.#due <= due) return;
    if (this.#deadline) clearTimeout(this.#deadline);
    this.#due = due;
    this.#deadline = setTimeout(() => this.#lost(socket), timeout);
  }

  /** Anything the socket says shows it is alive. */
  #heard() {
    if (this.#deadline) clearTimeout(this.#deadline);
    if (this.#stale) clearTimeout(this.#stale);
    this.#deadline = this.#stale = null;
    if (this.#state.connection === "stale") this.#set({ connection: "open" });
  }

  /** Pings an open socket, which must answer within `timeout`. */
  #check(timeout: number) {
    const socket = this.#socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    socket.send("ping");
    this.#expect(socket, timeout);
    this.#stale ??= setTimeout(
      () => {
        if (this.#socket === socket) this.#set({ connection: "stale" });
      },
      Math.min(STALE_MS, timeout),
    );
  }

  /**
   * Checks the socket when it may have died unseen: back online, on the
   * page again, or about to be needed. An open one is pinged; without one,
   * the next waits for no backoff.
   */
  #wake() {
    // Pim v2 manages its own /api/ws socket in LiveClient; v1 wake/connect must never run.
    if (this.#v2Following || serverGeneration() === "v2") return;
    if (!this.#state.session) return;
    const socket = this.#socket;
    if (socket?.readyState === WebSocket.OPEN) {
      this.#check(WAKE_TIMEOUT_MS);
      return;
    }
    // A connection on its way has its own deadline.
    if (socket?.readyState === WebSocket.CONNECTING) return;
    this.#drop();
    if (this.#retry) clearTimeout(this.#retry);
    this.#retry = null;
    this.#attempt = 0;
    this.#connect();
  }

  #listen() {
    if (this.#listening || typeof window === "undefined") return;
    this.#listening = true;
    window.addEventListener("online", () => this.#wake());
    // Shown again, or brought back from the back-forward cache.
    window.addEventListener("pageshow", () => this.#wake());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") this.#wake();
    });
  }

  #receive(message: ServerMessage) {
    switch (message.type) {
      case "events": {
        if (message.session !== this.#state.session) return;
        // Until the snapshot, events may be from an earlier follow of this session.
        if (!this.#state.synced && message.events[0]?.type !== "snapshot") {
          return;
        }
        const before = this.#stream.view;
        this.#stream = reduceAll(this.#stream, message.events);
        const view = this.#stream.view;
        this.#remember(message.session, this.#stream);
        this.#set({
          view,
          loaded: true,
          synced: true,
          pending: this.#placed(message.session, before),
        });
        // A run held for the person to try again isn't at work, though it is still running.
        const held = (state: SessionView) => state.retry?.at === 0;
        if (before.running !== view.running || held(before) !== held(view)) {
          this.handlers.onActivity?.(message.session);
        }
        return;
      }
      case "progress": {
        if (message.session !== this.#state.session) return;
        const lines = { ...this.#stream.view.lines };
        for (const call of message.calls) lines[call] = message.text;
        this.#stream = {
          ...this.#stream,
          view: { ...this.#stream.view, lines },
        };
        this.#remember(message.session, this.#stream);
        this.#set({ view: this.#stream.view });
        return;
      }
      case "result": {
        if (!message.id.startsWith(WARM_ID)) return;
        const session = message.id.slice(WARM_ID.length);
        // Onto what was remembered, so the lines written while it was open stay.
        const stream = reduce(
          this.#remembered.get(session) ?? EMPTY_STREAM,
          message.result as AgentEvent,
        );
        // The live stream of the chat on screen is newer than any snapshot.
        if (session === this.#state.session && this.#state.synced) return;
        this.#remember(session, stream);
        // Opened before its own snapshot came: show the warm one meanwhile.
        if (session === this.#state.session) {
          this.#stream = stream;
          this.#set({ view: stream.view, loaded: true });
        }
        return;
      }
      case "notification":
        this.handlers.onNotification?.(message.notification);
        return;
      case "approval":
        this.handlers.onApproval?.(message.approval);
        return;
      case "visits":
        this.handlers.onVisits?.();
        return;
      case "sessions":
        this.handlers.onSessions?.();
        return;
      case "tasks":
        this.handlers.onTasks?.(message.session);
        return;
      case "computer":
        this.handlers.onComputer?.();
        return;
      case "settings":
        this.handlers.onSettings?.();
        return;
      case "file_changed": {
        const { type: _type, path, ...change } = message;
        for (const listener of [...(this.#files.get(path) ?? [])]) {
          listener(change);
        }
        return;
      }
      case "file_resync":
        this.#rewatch();
        return;
      case "pimos_open": {
        const open = parsePimOsOpen(message);
        if (!open) return;
        const action = pimOsAction(open);
        if (action.kind !== "canvas") {
          // An app in a browser tab, or the computer's terminal or desktop: the app's to show, over whatever is on screen.
          this.handlers.onPimOsOpen?.(open);
          return;
        }
        // A file or a computer app opens in the canvas of the chat it names, or of the chat on
        // screen when it names none (see `#deliverCanvas`).
        const target = open.chatId ?? this.#state.session;
        if (!target) return;
        this.#deliverCanvas(target, { type: "open", path: action.tab });
        return;
      }
      case "canvas_open": {
        this.#deliverCanvas(message.session, {
          type: "open",
          path: message.path,
          ...(message.line !== undefined && { line: message.line }),
        });
        return;
      }
      case "canvas_query": {
        // Only the canvas on screen can answer; another chat's tabs are not this one's.
        if (message.session !== this.#state.session) return;
        this.#deliverCanvas(message.session, {
          type: "query",
          request: message.request,
          what: message.what,
        });
        return;
      }
      default:
        return;
    }
  }

  /**
   * Takes the messages the chat now shows, in its transcript or its queue,
   * out of its pending ones, and returns the rest.
   */
  #placed(session: string, before: SessionView): readonly PendingSend[] {
    const sends = this.#pending.get(session) ?? [];
    if (sends.length === 0) return sends;
    const view = this.#stream.view;
    // A message Pim has is taken to be in the longer transcript, or the run it started.
    const grew = view.entries.length > before.entries.length || view.running;
    const claimed = new Set<string>();
    const left = sends.filter((send) => {
      if (!shows(view, send, claimed) && !(send.status === "sent" && grew)) {
        return true;
      }
      this.#sending.get(send.operationId)?.abort();
      return false;
    });
    if (left.length === sends.length) return sends;
    this.#pending.set(session, left);
    return left;
  }

  #setPending(session: string, sends: readonly PendingSend[]) {
    this.#pending.set(session, sends);
    if (session === this.#state.session) this.#set({ pending: sends });
  }

  #findPending(session: string, operationId: string) {
    return this.#pending
      .get(session)
      ?.find((send) => send.operationId === operationId);
  }

  #updatePending(
    session: string,
    operationId: string,
    patch: Partial<PendingSend>,
  ) {
    const sends = this.#pending.get(session) ?? [];
    this.#setPending(
      session,
      sends.map((send) =>
        send.operationId === operationId ? { ...send, ...patch } : send,
      ),
    );
  }

  /** Sends a message to the session on screen; it shows at once, until Pim places it. When `waitFor` is given (optimistic new chat), the message renders immediately while HTTP delivery waits for session creation to finish. */
  async send(content: UserContent, options?: { waitFor?: Promise<unknown> }) {
    const session = this.#state.session ?? this.#openIntent;
    if (!session) return;
    const send: PendingSend = {
      content,
      operationId: crypto.randomUUID(),
      status: "sending",
      ...this.#position(),
    };
    this.#setPending(session, [...(this.#pending.get(session) ?? []), send]);
    await this.#deliver(session, send, options?.waitFor);
  }

  /** Sends a message that didn't go again, as the person asked, wherever the chat is now. */
  async retry(operationId: string) {
    const session = this.#state.session;
    if (
      !session ||
      this.#findPending(session, operationId)?.status !== "failed"
    ) {
      return;
    }
    this.#updatePending(session, operationId, {
      status: "sending",
      ...this.#position(),
    });
    const send = this.#findPending(session, operationId);
    if (send) await this.#deliver(session, send);
  }

  /** Gives up on a pending message, and returns what it said, to be written again. */
  discard(operationId: string): UserContent | null {
    const session = this.#state.session;
    const send = session && this.#findPending(session, operationId);
    if (!session || !send) return null;
    this.#sending.get(operationId)?.abort();
    this.#setPending(
      session,
      (this.#pending.get(session) ?? []).filter((other) => other !== send),
    );
    return send.content;
  }

  /**
   * Sends a message over HTTP, trying again under the same operation id when
   * it times out or doesn't reach Pim, so it is placed once. It isn't tried
   * again after the chat moved on without it: the person decides then, as it
   * would land after what came since.
   */
  async #deliver(
    session: string,
    send: PendingSend,
    waitFor?: Promise<unknown>,
  ) {
    const { operationId } = send;
    if (waitFor) {
      try {
        await waitFor;
      } catch (error) {
        if (this.#findPending(session, operationId)) {
          this.#updatePending(session, operationId, { status: "failed" });
        }
        throw error;
      }
      if (!this.#findPending(session, operationId)) return;
    }
    // The reply comes over the socket, so a socket not known to be well is checked.
    this.#wake();
    let failure: unknown;
    for (let attempt = 0; attempt <= SEND_RETRY_MS.length; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, SEND_RETRY_MS[attempt - 1]),
        );
        const now = this.#findPending(session, operationId);
        // Placed or discarded meanwhile.
        if (!now) return;
        if (this.#movedOn(session, now)) break;
      }
      const controller = new AbortController();
      this.#sending.set(operationId, controller);
      const timer = setTimeout(
        () => controller.abort(new SendTimeout()),
        SEND_TIMEOUT_MS,
      );
      try {
        await pim.send(session, send.content, {
          operationId,
          signal: controller.signal,
        });
        const now = this.#findPending(session, operationId);
        // Pim has it: in a chat that went on or is at work, it is already there or queued.
        if (now && (this.#movedOn(session, now) || this.#state.view.running)) {
          this.#setPending(
            session,
            (this.#pending.get(session) ?? []).filter((other) => other !== now),
          );
        } else if (now) {
          this.#updatePending(session, operationId, { status: "sent" });
        }
        this.handlers.onActivity?.(session);
        return;
      } catch (error) {
        if (!this.#findPending(session, operationId)) return;
        failure = error;
        if (!retryable(error)) break;
        this.#wake();
      } finally {
        clearTimeout(timer);
        if (this.#sending.get(operationId) === controller) {
          this.#sending.delete(operationId);
        }
      }
    }
    this.#updatePending(session, operationId, { status: "failed" });
    throw failure;
  }

  /** Where the chat on screen is now, for a message sent from here. */
  #position(): Pick<PendingSend, "after" | "queued"> {
    const { entries, queue } = this.#stream.view;
    return {
      after: entries.at(-1)?.key ?? null,
      queued: queue.map((item) => item.id),
    };
  }

  /** Whether the chat has entries after where `send` was sent, or isn't on screen to tell. */
  #movedOn(session: string, send: PendingSend) {
    if (session !== this.#state.session) return true;
    const entries = this.#stream.view.entries;
    if (send.after === null) return entries.length > 0;
    const at = entries.findIndex((entry) => entry.key === send.after);
    return at === -1 || at < entries.length - 1;
  }

  async stop() {
    const session = this.#state.session;
    if (session) await pim.abort(session);
  }
}

/** Sending took too long: Pim, or the network to it, didn't answer. */
class SendTimeout extends Error {
  constructor() {
    super("Pim didn't answer in time. Check your connection and try again.");
  }
}

/** Whether a send that failed this way may have failed for the network, so trying again can help. */
function retryable(error: unknown) {
  return (
    error instanceof SendTimeout ||
    // fetch's network failure.
    error instanceof TypeError ||
    (error instanceof ApiError && error.status >= 500)
  );
}

/** The text of what a person sends, without its images. */
export function textOf(content: UserContent): string {
  if (typeof content === "string") return content;
  return content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
}

/**
 * Whether the view shows `send`: one of the person's messages with its text,
 * in the transcript after where it was sent, or in the queue and not there
 * before, that no other pending message has `claimed`. When where it was
 * sent is gone, as after a reset, the transcript isn't searched: a false
 * match would drop a message that was never placed, while a miss only
 * leaves it to be sent again under its id, which Pim places once.
 */
function shows(view: SessionView, send: PendingSend, claimed: Set<string>) {
  const text = textOf(send.content);
  const at =
    send.after === null
      ? -1
      : view.entries.findIndex((entry) => entry.key === send.after);
  const entry =
    send.after !== null && at === -1
      ? undefined
      : view.entries
          .slice(at + 1)
          .find(
            (entry) =>
              entry.kind === "item" &&
              entry.source === "user" &&
              entry.item.type === "message" &&
              !claimed.has(entry.key) &&
              messageText(entry.item as MessageItem) === text,
          );
  const queued = view.queue.find(
    (item) =>
      !send.queued.includes(item.id) &&
      !claimed.has(`queue:${item.id}`) &&
      item.text === text,
  );
  const key = entry?.key ?? (queued ? `queue:${queued.id}` : undefined);
  if (key === undefined) return false;
  claimed.add(key);
  return true;
}

export const pimClient = new PimClient();

export function usePimClient<T>(select: (state: ClientState) => T): T {
  return useSyncExternalStore(pimClient.subscribe, () =>
    select(pimClient.getState()),
  );
}
