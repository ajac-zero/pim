import { expect, it, vi } from "vitest";
import {
  fetchSidebar,
  fetchSidebarFirst,
  mergeSidebarRest,
} from "~/lib/live-link";
import type { Session } from "~/lib/pim-api";

it("loads project chats beyond the recent limit without consuming Conversations pages or duplicating rows", async () => {
  const row = (chatId: string, projectId: string | null = null) => ({
    chatId,
    title: chatId,
    busy: false,
    unread: false,
    stalled: false,
    updatedAt: 1,
    summary: { projectId },
  });
  const projects = Array.from({ length: 305 }, (_, index) =>
    row(`project-${index}`, "p"),
  );
  const get = vi.fn<typeof fetch>();
  get.mockResolvedValueOnce(
    Response.json({
      sessions: [...projects, row("recent")],
      liveCursor: "cursor",
      nextAfter: "older",
    }),
  );
  get.mockResolvedValueOnce(
    Response.json({
      sessions: [row("older"), projects[0]],
      liveCursor: "later-cursor",
      nextAfter: null,
    }),
  );
  const loaded = await fetchSidebar(get);
  expect(get).toHaveBeenCalledTimes(2);
  expect(loaded.liveCursor).toBe("cursor");
  expect(loaded.sessions).toHaveLength(307);
  expect(
    loaded.sessions.filter((session) => session.id === "project-0"),
  ).toHaveLength(1);
  expect(
    loaded.sessions.find((session) => session.id === "older"),
  ).toBeTruthy();
  expect(
    loaded.sessions.find((session) => session.id === "project-304")?.projectId,
  ).toBe("p");
});

it("gives the first page and its cursor while older pages are still loading, then the whole list", async () => {
  const row = (chatId: string) => ({
    chatId,
    title: chatId,
    busy: false,
    unread: false,
    stalled: false,
    updatedAt: 1,
    summary: {},
  });
  let landSecond: (response: Response) => void = () => {};
  const second = new Promise<Response>((resolve) => {
    landSecond = resolve;
  });
  const get = vi.fn<typeof fetch>();
  get.mockResolvedValueOnce(
    Response.json({
      sessions: [row("recent-1"), row("recent-2")],
      liveCursor: "cursor-1",
      nextAfter: "older",
    }),
  );
  get.mockImplementationOnce(() => second);
  const first = await fetchSidebarFirst(get);
  // Only the first page has arrived, and its cursor is the one to follow the sidebar from.
  expect(first.liveCursor).toBe("cursor-1");
  expect(first.sessions.map((session) => session.id)).toEqual([
    "recent-1",
    "recent-2",
  ]);
  landSecond(
    Response.json({
      sessions: [row("older-1"), row("recent-2")],
      liveCursor: "later-cursor",
      nextAfter: null,
    }),
  );
  const rest = await first.rest;
  expect(rest.map((session) => session.id)).toEqual([
    "recent-1",
    "recent-2",
    "older-1",
  ]);
});

it("merges older pages without undoing newer live rows or bringing back a deleted chat", () => {
  const session = (id: string, updatedAt: number, title = id): Session =>
    ({ id, updatedAt, title }) as Session;
  const current = [
    session("newer-live", 30, "live title"),
    session("same", 10),
  ];
  const rest = [
    session("newer-live", 20, "stale title"),
    session("same", 10),
    session("older-page", 5),
    session("deleted", 5),
    session("rest-newer", 40, "from the page"),
  ];
  const merged = mergeSidebarRest(
    [...current, session("rest-newer", 1, "stale on screen")],
    rest,
    new Set(["deleted"]),
  );
  expect(merged.find((s) => s.id === "newer-live")?.title).toBe("live title");
  expect(merged.find((s) => s.id === "rest-newer")?.title).toBe(
    "from the page",
  );
  expect(merged.find((s) => s.id === "older-page")).toBeTruthy();
  expect(merged.find((s) => s.id === "deleted")).toBeUndefined();
  expect(merged.map((s) => s.id)).toEqual([
    "newer-live",
    "same",
    "rest-newer",
    "older-page",
  ]);
});
