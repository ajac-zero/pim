import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { useI18n } from "~/components/i18n";
import { ChatNew, ChevronDown, Tag } from "~/components/icons";
import { DROP_HIGHLIGHT, useDropTarget } from "~/lib/drag-drop";
import { saveCachedSidebar } from "~/lib/live-cache";
import { pim, type Session } from "~/lib/pim-api";
import { pimClient } from "~/lib/pim-client";
import { serverGeneration } from "~/lib/server-capabilities";
import { newChatSearch } from "~/lib/start-chat";
import { CHAT_DRAG_TYPE } from "~/lib/tabs";
import {
  buildTagTree,
  normalizeTags,
  setTagOpen,
  type TagNode,
  tagNodeContainsChat,
  useCollapsedTags,
} from "~/lib/tags";
import { cn } from "~/lib/utils";

/**
 * Simulated nested tag tree view over all non-Done tagged chats.
 * Slash-delimited tags (e.g. "MS/AI") render as collapsible branches;
 * dragging a chat onto any tag branch adds that tag to the chat.
 */
export function ChatTags({
  sessions,
  allSessions,
  searching,
  activeId,
  awaitingApproval,
  renderChat,
  onNavigate,
}: {
  sessions: Session[];
  allSessions: Session[];
  searching: boolean;
  activeId?: string;
  awaitingApproval: ReadonlySet<string>;
  renderChat: (session: Session) => ReactNode;
  onNavigate?: () => void;
}) {
  const { t } = useI18n();
  const tree = buildTagTree(sessions, awaitingApproval);

  if (tree.length === 0) {
    return (
      <p className="px-2 py-6 text-center text-muted-foreground text-sm">
        {searching ? t("noChatsMatch") : t("noTaggedChats")}
      </p>
    );
  }

  return (
    <ul className="space-y-0.5" aria-label={t("tags")}>
      {tree.map((node) => (
        <TagBranch
          key={node.path.toLowerCase()}
          node={node}
          allSessions={allSessions}
          searching={searching}
          activeId={activeId}
          renderChat={renderChat}
          onNavigate={onNavigate}
        />
      ))}
    </ul>
  );
}

function TagBranch({
  node,
  allSessions,
  searching,
  activeId,
  renderChat,
  onNavigate,
}: {
  node: TagNode;
  allSessions: Session[];
  searching: boolean;
  activeId?: string;
  renderChat: (session: Session) => ReactNode;
  onNavigate?: () => void;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const collapsed = useCollapsedTags();
  const hasActive = tagNodeContainsChat(node, activeId);
  const open =
    !collapsed.has(node.path.toLowerCase()) || searching || hasActive;

  const addTag = useMutation<
    { id: string; tags: string[] },
    Error,
    { sessionId: string; nextTags: string[] },
    { previous: Session[] | undefined }
  >({
    mutationFn: ({ sessionId, nextTags }) =>
      pim.setSessionTags(sessionId, nextTags),
    onMutate: ({ sessionId, nextTags }) => {
      void queryClient.cancelQueries({ queryKey: ["sessions"] });
      const previous = queryClient.getQueryData<Session[]>(["sessions"]);
      const updated = (previous ?? []).map((item) =>
        item.id === sessionId ? { ...item, tags: nextTags } : item,
      );
      queryClient.setQueryData<Session[]>(["sessions"], updated);
      if (serverGeneration() === "v2") {
        void saveCachedSidebar({
          sessions: updated,
          liveCursor: pimClient.sidebarCursor,
        });
      }
      setTagOpen(node.path, true);
      return { previous };
    },
    onError: (error, _vars, ctx) => {
      if (ctx?.previous !== undefined) {
        queryClient.setQueryData(["sessions"], ctx.previous);
      }
      toast.error(error.message);
    },
    onSettled: () => {
      if (serverGeneration() !== "v2") {
        void queryClient.invalidateQueries({ queryKey: ["sessions"] });
      }
    },
  });

  const drop = useDropTarget(
    (type) => type === CHAT_DRAG_TYPE,
    (_, sessionId) => {
      const chat = allSessions.find((s) => s.id === sessionId);
      if (!chat) return;
      const existing = chat.tags ?? [];
      if (
        existing.some((tag) => tag.toLowerCase() === node.path.toLowerCase())
      ) {
        return;
      }
      const nextTags = normalizeTags([...existing, node.path]);
      addTag.mutate({ sessionId, nextTags });
    },
  );

  return (
    <li
      className={cn("rounded-lg", drop.over && DROP_HIGHLIGHT)}
      {...drop.props}
    >
      <div
        className="group/tag relative flex items-center"
        style={{ paddingLeft: `${Math.min(node.depth, 5) * 0.75}rem` }}
      >
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-sm transition-colors hover:bg-sidebar-accent"
          aria-expanded={open}
          onClick={() => setTagOpen(node.path, !open)}
        >
          <Tag className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium">{node.name}</span>
          <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
            {node.totalChats}
          </span>
          {!open && node.attention && (
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                node.attention === "approval" ? "bg-primary" : "bg-link",
              )}
              aria-hidden="true"
            />
          )}
          <span
            className="ml-auto shrink-0 transition-[width] group-focus-within/tag:w-6 group-hover/tag:w-6 pointer-coarse:w-6"
            aria-hidden="true"
          />
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              !open && "-rotate-90",
            )}
          />
        </button>
        <button
          type="button"
          aria-label={t("newChatWithTag", { tag: node.path })}
          title={t("newChatWithTag", { tag: node.path })}
          className="-translate-y-1/2 absolute top-1/2 right-7 rounded-md p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-sidebar-accent hover:text-foreground focus:opacity-100 group-focus-within/tag:opacity-100 group-hover/tag:opacity-100 pointer-coarse:opacity-100"
          onClick={() => {
            void navigate({
              to: ".",
              search: (prev) => ({
                ...newChatSearch()(prev),
                tag: node.path,
              }),
            });
            onNavigate?.();
          }}
        >
          <ChatNew className="size-3.5" />
        </button>
      </div>
      {open && (
        <ul className="space-y-px pl-3">
          {node.children.map((child) => (
            <TagBranch
              key={child.path.toLowerCase()}
              node={child}
              allSessions={allSessions}
              searching={searching}
              activeId={activeId}
              renderChat={renderChat}
              onNavigate={onNavigate}
            />
          ))}
          {node.directChats.map((chat) => renderChat(chat))}
        </ul>
      )}
    </li>
  );
}
