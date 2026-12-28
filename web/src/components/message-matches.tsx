import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useI18n } from "~/components/i18n";
import { ApiError, pim } from "~/lib/pim-api";

/** Matching is asked for once typing pauses this long. */
const PAUSE_MS = 250;
/** While the index catches up, the answer is asked again this often. */
const CATCH_UP_MS = 5_000;

/**
 * Chats whose messages match what is searched for, below the chats whose titles
 * do, where this Pim has a message index (`/api/search`). It says when the
 * answer may be missing something: an index that is behind or unreachable, or
 * older chats it does not cover. Where there is no index, it shows nothing.
 */
export function MessageMatches({
  search,
  listed,
  activeId,
  onNavigate,
}: {
  search: string;
  /** Chats already listed by their title or tags: a match of only their title is not repeated. */
  listed: ReadonlySet<string>;
  activeId?: string;
  onNavigate?: () => void;
}) {
  const { t } = useI18n();
  const query = usePaused(search.trim(), PAUSE_MS);
  const { data, error } = useQuery({
    queryKey: ["message-search", query],
    queryFn: () => pim.searchMessages(query),
    enabled: query.length >= 2,
    retry: false,
    staleTime: 0,
    refetchInterval: ({ state }) =>
      state.data &&
      (Object.keys(state.data.index.behind).length > 0 ||
        state.data.index.changesPending)
        ? CATCH_UP_MS
        : false,
  });
  if (query.length < 2) return null;
  // This Pim keeps no index of messages.
  if (error instanceof ApiError && error.status === 501) return null;
  // One row a chat, in the index's order, with a message's snippet where there is one.
  const hits = new Map<string, NonNullable<typeof data>["hits"][number]>();
  for (const hit of data?.hits ?? []) {
    if (hit.messageId === undefined && listed.has(hit.chatId)) continue;
    const kept = hits.get(hit.chatId);
    if (!kept || (kept.messageId === undefined && hit.messageId !== undefined))
      hits.set(hit.chatId, hit);
  }
  const behind =
    data &&
    (Object.keys(data.index.behind).length > 0 || data.index.changesPending);
  const note = error
    ? t("messageSearchUnavailable")
    : behind
      ? t("messageSearchBehind")
      : data && data.index.unindexedChats > 0
        ? t("messageSearchPartial")
        : null;
  if (hits.size === 0 && !note) return null;
  return (
    <section aria-label={t("inMessages")} className="pt-1">
      {hits.size > 0 && (
        <>
          <div className="px-2 pt-2 pb-1 text-muted-foreground/70 text-xs">
            {t("inMessages")}
          </div>
          <ul className="space-y-px">
            {[...hits.values()].map((hit) => (
              <li key={hit.chatId}>
                <Link
                  to="/chat/$sessionId"
                  params={{ sessionId: hit.chatId }}
                  onClick={onNavigate}
                  aria-current={hit.chatId === activeId ? "page" : undefined}
                  className="block rounded-lg px-2 py-1.5 hover:bg-sidebar-accent aria-[current=page]:bg-sidebar-accent"
                >
                  <span className="block truncate text-sm">
                    {hit.title || t("newChat")}
                  </span>
                  {hit.snippet && (
                    <span className="block truncate text-muted-foreground text-xs">
                      {hit.snippet}
                    </span>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
      {note && (
        <p role="status" className="px-2 py-1.5 text-muted-foreground text-xs">
          {note}
        </p>
      )}
    </section>
  );
}

function usePaused(value: string, ms: number) {
  const [paused, setPaused] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setPaused(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return paused;
}
