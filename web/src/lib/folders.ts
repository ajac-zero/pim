import { useSyncExternalStore } from "react";

/**
 * Folders hold chats and other folders. The server calls a folder a project
 * and sends each with the folder it sits in, `parentId`, which is null at the
 * top level.
 */
export type Project = { id: string; name: string; parentId: string | null };

/** How many levels folders nest, the top level being the first; the server enforces the same limit. */
export const MAX_FOLDER_DEPTH = 8;

export type FolderNode = {
  folder: Project;
  /** 0 at the top level. */
  depth: number;
  children: FolderNode[];
};

/**
 * The folders as a tree, in the order given. A folder whose parent is not in
 * the list stands at the top level, so a folder is never lost from view.
 */
export function folderTree(folders: readonly Project[]): FolderNode[] {
  const known = new Set(folders.map((folder) => folder.id));
  const under = new Map<string | null, Project[]>();
  for (const folder of folders) {
    const key =
      folder.parentId && known.has(folder.parentId) ? folder.parentId : null;
    under.set(key, [...(under.get(key) ?? []), folder]);
  }
  const build = (key: string | null, depth: number): FolderNode[] =>
    (under.get(key) ?? []).map((folder) => ({
      folder,
      depth,
      children: build(folder.id, depth + 1),
    }));
  return build(null, 0);
}

/** A node and everything under it, top to bottom. */
export function flattenFolders(nodes: readonly FolderNode[]): FolderNode[] {
  return nodes.flatMap((node) => [node, ...flattenFolders(node.children)]);
}

/** How many levels a node's own subtree has, itself included. */
export function folderHeight(node: FolderNode): number {
  return 1 + Math.max(0, ...node.children.map(folderHeight));
}

/**
 * The places a folder can be moved to, as nodes of the tree in display order:
 * not itself or anything inside it, and not where the subtree would go deeper
 * than folders may.
 */
export function moveTargets(
  tree: readonly FolderNode[],
  node: FolderNode,
): FolderNode[] {
  const inside = new Set(flattenFolders([node]).map((n) => n.folder.id));
  const height = folderHeight(node);
  return flattenFolders(tree).filter(
    (target) =>
      !inside.has(target.folder.id) &&
      target.depth + 1 + height <= MAX_FOLDER_DEPTH,
  );
}

const STORAGE_KEY = "pim-folders-collapsed";
const EMPTY: ReadonlySet<string> = new Set();

let raw: string | null = null;
let collapsed: ReadonlySet<string> = EMPTY;
const listeners = new Set<() => void>();

/** The folders the person has collapsed, kept in this browser; every other folder shows open. */
function read(): ReadonlySet<string> {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(STORAGE_KEY);
  } catch {
    // Without storage the choice lasts until the page reloads.
    return collapsed;
  }
  if (stored !== raw) {
    raw = stored;
    try {
      const ids: unknown = JSON.parse(stored ?? "[]");
      collapsed = Array.isArray(ids)
        ? new Set(ids.filter((id) => typeof id === "string"))
        : EMPTY;
    } catch {
      collapsed = EMPTY;
    }
  }
  return collapsed;
}

/** Shows a folder open or collapsed, and every open tab of this browser follows. */
export function setFolderOpen(id: string, open: boolean) {
  const next = new Set(read());
  if (open) next.delete(id);
  else next.add(id);
  raw = JSON.stringify([...next]);
  collapsed = next;
  try {
    localStorage.setItem(STORAGE_KEY, raw);
  } catch {
    // Without storage the choice lasts until the page reloads.
  }
  for (const listener of listeners) listener();
}

export function useCollapsedFolders() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      window.addEventListener("storage", listener);
      return () => {
        listeners.delete(listener);
        window.removeEventListener("storage", listener);
      };
    },
    read,
    () => EMPTY,
  );
}
