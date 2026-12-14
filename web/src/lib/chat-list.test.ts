import { describe, expect, it } from "vitest";
import {
  attentionChats,
  chatAge,
  flatChats,
  isInactive,
  nestChats,
} from "~/lib/chat-list";
import type { Session } from "~/lib/pim-api";

const chat = (
  id: string,
  updatedAt: number | null,
  overrides: Partial<Session> = {},
): Session => ({
  id,
  title: id,
  createdAt: 1,
  updatedAt,
  busy: false,
  responseAt: null,
  unread: false,
  agent: { id: "a_pim", name: "Pim" },
  ...overrides,
});
const sessions = [
  chat("older unread", 20, {
    unread: true,
    agent: { id: "coach", name: "Coach" },
  }),
  chat("never used", null),
  chat("newest read", 90),
  chat("newer unread", 50, { unread: true }),
  chat("shared space", 70, {
    agent: null,
    visit: { username: "ada", available: true },
  }),
  chat("legacy default", 40, { agent: undefined }),
];
const ids = (list: Session[]) => list.map((session) => session.id);

describe("flatChats", () => {
  it("lists every chat, visits included, by activity with unused ones last", () => {
    expect(ids(flatChats(sessions, "", "New chat"))).toEqual([
      "newest read",
      "shared space",
      "newer unread",
      "legacy default",
      "older unread",
      "never used",
    ]);
    expect(sessions[0]?.id).toBe("older unread");
  });

  it("searches titles case-insensitively, including unnamed chats", () => {
    expect(ids(flatChats(sessions, "UNREAD", "New chat"))).toEqual([
      "newer unread",
      "older unread",
    ]);
    expect(
      ids(flatChats([chat("untitled", 5, { title: null })], "New", "New chat")),
    ).toEqual(["untitled"]);
  });
});

describe("chatAge", () => {
  const now = new Date(2026, 9, 22, 0, 30).getTime();
  const at = (day: number, hour = 12) => new Date(2026, 9, day, hour).getTime();
  it("divides by calendar day, not by hours elapsed", () => {
    expect(chatAge(at(22, 0), now)).toBe("today");
    expect(chatAge(at(21, 23), now)).toBe("yesterday");
    expect(chatAge(at(20), now)).toBe("lastWeek");
    expect(chatAge(at(15, 0), now)).toBe("lastWeek");
    expect(chatAge(at(14, 23), now)).toBe("last14Days");
    expect(chatAge(null, now)).toBe("today");
  });
});

describe("nestChats", () => {
  const started = (from: string, createdAt: number) => ({
    createdAt,
    startedBy: {
      session: from,
      agent: { id: "a_pim", name: "Pim" },
      task: `t-${createdAt}`,
      state: "completed" as const,
    },
  });
  it("puts each chat under the chat it was started from at any depth, oldest first, and keeps the others on their own", () => {
    const { top, children } = nestChats([
      chat("second task", 95, started("trip", 3)),
      chat("trip", 90),
      chat("grandchild", 80, started("first task", 4)),
      chat("great-grandchild", 70, started("grandchild", 5)),
      chat("first task", 60, started("trip", 2)),
      chat("orphan", 50, started("deleted", 1)),
      chat("solo", 40),
    ]);
    expect(ids(top)).toEqual(["trip", "orphan", "solo"]);
    expect(ids(children.get("trip") ?? [])).toEqual([
      "first task",
      "second task",
    ]);
    expect(ids(children.get("first task") ?? [])).toEqual(["grandchild"]);
    expect(ids(children.get("grandchild") ?? [])).toEqual(["great-grandchild"]);
    expect(children.has("orphan")).toBe(false);
  });
  it("nests a chat an agent started for itself under its own chat, as any task chat", () => {
    const selfStarted = (from: string, createdAt: number) => ({
      createdAt,
      startedBy: {
        session: from,
        agent: { id: "a_pim", name: "Pim" },
        task: `t-${createdAt}`,
        state: "working" as const,
      },
    });
    const { top, children } = nestChats([
      chat("self task two", 30, selfStarted("trip", 3)),
      chat("trip", 20),
      chat("self task one", 10, selfStarted("trip", 2)),
    ]);
    expect(ids(top)).toEqual(["trip"]);
    expect(ids(children.get("trip") ?? [])).toEqual([
      "self task one",
      "self task two",
    ]);
  });
  it("shows every chat even when two were started from each other", () => {
    const { top, children } = nestChats([
      chat("a", 2, started("b", 1)),
      chat("b", 1, started("a", 2)),
    ]);
    expect(ids(top)).toEqual(["b"]);
    expect(ids(children.get("b") ?? [])).toEqual(["a"]);
  });
  it("puts the chats an old chat started under the chat that carries it on, which is listed apart", () => {
    const old = chat("trip", 70, { done: true, createdAt: 1 });
    const second = chat("trip, continued", 80, {
      continuedFrom: "trip",
      done: true,
    });
    const third = chat("trip, continued twice", 95, {
      continuedFrom: "trip, continued",
    });
    const task = chat("task", 90, started("trip", 3));
    const open = [third, task, chat("solo", 50)];
    const { top, children } = nestChats(open, [...open, second, old]);
    expect(ids(top)).toEqual(["trip, continued twice", "solo"]);
    expect(ids(children.get("trip, continued twice") ?? [])).toEqual(["task"]);
    // The old chat stands on its own in its own list.
    expect(ids(nestChats([old], [...open, second, old]).top)).toEqual(["trip"]);
  });
  it("keeps the chats an old chat started under it once the person went on in it again", () => {
    const old = chat("trip", 100, { createdAt: 1 });
    const second = chat("trip, continued", 80, { continuedFrom: "trip" });
    const task = chat("task", 90, started("trip", 3));
    const open = [old, second, task];
    const { top, children } = nestChats(open, open);
    expect(ids(top)).toEqual(["trip"]);
    expect(ids(children.get("trip") ?? []).sort()).toEqual([
      "task",
      "trip, continued",
    ]);
  });
  it("puts a chat that carries on an unlisted task chat under the chat that started that task", () => {
    const old = chat("task", 1, { done: true, ...started("trip", 2) });
    const open = [
      chat("task, continued", 3, { continuedFrom: "task" }),
      chat("trip", 2),
    ];
    const { top, children } = nestChats(open, [...open, old]);
    expect(ids(top)).toEqual(["trip"]);
    expect(ids(children.get("trip") ?? [])).toEqual(["task, continued"]);
  });
  it("puts a chat whose parent is Done under the nearest listed chat above it", () => {
    const parent = chat("parent", 1, { done: true, ...started("trip", 2) });
    const open = [
      chat("child", 3, started("parent", 3)),
      chat("trip", 2),
      chat("lone", 1, started("gone", 1)),
    ];
    const { top, children } = nestChats(open, [...open, parent]);
    expect(ids(top)).toEqual(["trip", "lone"]);
    expect(ids(children.get("trip") ?? [])).toEqual(["child"]);
  });
  it("keeps a chat under the one it carries on when both are listed", () => {
    const { top, children } = nestChats([
      chat("new", 2, { continuedFrom: "old" }),
      chat("old", 1),
    ]);
    expect(ids(top)).toEqual(["old"]);
    expect(ids(children.get("old") ?? [])).toEqual(["new"]);
  });
});

describe("flatChats tag search", () => {
  it("matches chats by their tags as well as their titles", () => {
    const found = flatChats(
      [chat("notes", 1, { tags: ["MS/AI"] }), chat("other", 2)],
      "ms/ai",
      "New chat",
    );
    expect(found.map((c) => c.id)).toEqual(["notes"]);
  });
});

describe("isInactive", () => {
  const now = 1_000_000_000_000;
  const hours = (n: number) => now - n * 60 * 60 * 1000;

  it("folds a read, idle chat after 72 hours, not before", () => {
    expect(isInactive(chat("a", hours(73)), now)).toBe(true);
    expect(isInactive(chat("b", hours(71)), now)).toBe(false);
  });

  it("keeps old chats with unread replies, work running, or no activity yet", () => {
    expect(isInactive(chat("a", hours(200), { unread: true }), now)).toBe(
      false,
    );
    expect(isInactive(chat("b", hours(200), { busy: true }), now)).toBe(false);
    expect(isInactive(chat("c", null), now)).toBe(false);
  });

  it("leaves Done chats to Done", () => {
    expect(isInactive(chat("a", hours(200), { done: true }), now)).toBe(false);
  });
});

describe("attentionChats", () => {
  it("lists approvals first, then unread chats, each newest first, and never Done chats", () => {
    const list = [
      chat("read newest", 99),
      chat("unread new", 80, { unread: true }),
      chat("approval old", 10),
      chat("unread old", 20, { unread: true }),
      chat("approval new, also unread", 30, { unread: true }),
      chat("done approval", 95, { done: true }),
    ];
    expect(
      attentionChats(
        list,
        new Set(["approval old", "approval new, also unread", "done approval"]),
      ).map((session) => session.id),
    ).toEqual([
      "approval new, also unread",
      "approval old",
      "unread new",
      "unread old",
    ]);
  });

  it("is empty when nothing waits", () => {
    expect(attentionChats([chat("read", 1)], new Set())).toEqual([]);
  });
});
