import { expect, it, vi } from "vitest";
import { fetchSidebar } from "~/lib/v2-link";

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
