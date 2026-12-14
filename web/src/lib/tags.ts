import {
  normalizeTag,
  normalizeTags,
  tagAncestors,
  tagSegments,
} from "@pim/shared/tags";
import { useSyncExternalStore } from "react";
import type { Session } from "~/lib/pim-api";

export { normalizeTag, normalizeTags, tagAncestors, tagSegments };

/**
 * A node in the simulated nested tag tree built from slash-delimited chat tags
 * (for example "MS/AI" creates "MS" -> "AI"). Chats with multiple tags appear
 * under each of their tags; ancestor counts deduplicate chats across subtags.
 */
export type TagNode = {
  /** Full canonical path, e.g. "MS/AI". */
  path: string;
  /** Leaf display name, e.g. "AI". */
  name: string;
  /** Nesting level (0 for top-level). */
  depth: number;
  children: TagNode[];
  /** Non-Done chats directly tagged with path, newest first. */
  directChats: Session[];
  /** Unique non-Done chats directly on path or any descendant tag. */
  totalChats: number;
  /** Highest attention level among chats in this subtree. */
  attention: "approval" | "unread" | null;
};

type MutableNode = {
  path: string;
  name: string;
  depth: number;
  children: Map<string, MutableNode>;
  directChats: Session[];
  chatIds: Set<string>;
  hasApproval: boolean;
  hasUnread: boolean;
};

const compareNames = (a: string, b: string) =>
  a.localeCompare(b, undefined, { sensitivity: "base" });

/** Builds the simulated nested tag tree over all non-Done sessions that carry tags. */
export function buildTagTree(
  sessions: readonly Session[],
  awaitingApproval: ReadonlySet<string> = new Set(),
): TagNode[] {
  const roots = new Map<string, MutableNode>();

  for (const session of sessions) {
    if (session.done) continue;
    const tags = session.tags ?? [];
    if (tags.length === 0) continue;
    const isApproval = awaitingApproval.has(session.id);
    const isUnread = session.unread;

    for (const raw of tags) {
      const segments = tagSegments(raw);
      if (segments.length === 0) continue;
      let level = roots;
      let current: MutableNode | undefined;
      for (let i = 0; i < segments.length; i++) {
        const name = segments[i];
        if (!name) continue;
        const key = name.toLowerCase();
        const path = segments.slice(0, i + 1).join("/");
        let node = level.get(key);
        if (!node) {
          node = {
            path,
            name,
            depth: i,
            children: new Map(),
            directChats: [],
            chatIds: new Set(),
            hasApproval: false,
            hasUnread: false,
          };
          level.set(key, node);
        }
        node.chatIds.add(session.id);
        if (isApproval) node.hasApproval = true;
        if (isUnread) node.hasUnread = true;
        current = node;
        level = node.children;
      }
      if (current && !current.directChats.some((c) => c.id === session.id)) {
        current.directChats.push(session);
      }
    }
  }

  const finalize = (map: Map<string, MutableNode>): TagNode[] =>
    [...map.values()]
      .sort((a, b) => compareNames(a.name, b.name))
      .map((node) => ({
        path: node.path,
        name: node.name,
        depth: node.depth,
        children: finalize(node.children),
        directChats: [...node.directChats].sort(
          (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
        ),
        totalChats: node.chatIds.size,
        attention: node.hasApproval
          ? "approval"
          : node.hasUnread
            ? "unread"
            : null,
      }));

  return finalize(roots);
}

/** Distinct canonical tag paths across all sessions, sorted alphabetically. */
export function allTagPaths(sessions: readonly Session[]): string[] {
  const seen = new Map<string, string>();
  for (const session of sessions) {
    for (const tag of session.tags ?? []) {
      const key = tag.toLowerCase();
      if (!seen.has(key)) seen.set(key, tag);
    }
  }
  return [...seen.values()].sort(compareNames);
}

/** Whether a tag node or any descendant holds chatId. */
export function tagNodeContainsChat(node: TagNode, chatId?: string): boolean {
  if (!chatId) return false;
  if (node.directChats.some((chat) => chat.id === chatId)) return true;
  return node.children.some((child) => tagNodeContainsChat(child, chatId));
}

const STORAGE_KEY = "pim-tags-collapsed";
const EMPTY: ReadonlySet<string> = new Set();

let raw: string | null = null;
let collapsed: ReadonlySet<string> = EMPTY;
const listeners = new Set<() => void>();

function read(): ReadonlySet<string> {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(STORAGE_KEY);
  } catch {
    return collapsed;
  }
  if (stored !== raw) {
    raw = stored;
    try {
      const ids: unknown = JSON.parse(stored ?? "[]");
      collapsed = Array.isArray(ids)
        ? new Set(ids.filter((id): id is string => typeof id === "string"))
        : EMPTY;
    } catch {
      collapsed = EMPTY;
    }
  }
  return collapsed;
}

/** Shows a tag branch open or collapsed, synced across tabs in this browser. */
export function setTagOpen(path: string, open: boolean) {
  const key = path.toLowerCase();
  const next = new Set(read());
  if (open) next.delete(key);
  else next.add(key);
  raw = JSON.stringify([...next]);
  collapsed = next;
  try {
    localStorage.setItem(STORAGE_KEY, raw);
  } catch {
    // Without storage the choice lasts until reload.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export function useCollapsedTags() {
  return useSyncExternalStore(subscribe, read, () => EMPTY);
}
