import { useSyncExternalStore } from "react";

/** The sidebar's lists the person can collapse. */
export type SidebarSection = "folders" | "chats";

const STORAGE_KEY = "pim-sidebar-sections-collapsed";
const EMPTY: ReadonlySet<SidebarSection> = new Set();

let raw: string | null = null;
let collapsed: ReadonlySet<SidebarSection> = EMPTY;
const listeners = new Set<() => void>();

/** The sections the person has collapsed, kept in this browser; every other section shows open. */
function read(): ReadonlySet<SidebarSection> {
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
      const names: unknown = JSON.parse(stored ?? "[]");
      collapsed = Array.isArray(names)
        ? new Set(names.filter((n) => n === "folders" || n === "chats"))
        : EMPTY;
    } catch {
      collapsed = EMPTY;
    }
  }
  return collapsed;
}

/** Shows a section open or collapsed, and every open tab of this browser follows. */
export function setSectionOpen(section: SidebarSection, open: boolean) {
  const next = new Set(read());
  if (open) next.delete(section);
  else next.add(section);
  raw = JSON.stringify([...next]);
  collapsed = next;
  try {
    localStorage.setItem(STORAGE_KEY, raw);
  } catch {
    // Without storage the choice lasts until the page reloads.
  }
  for (const listener of listeners) listener();
}

export function useCollapsedSections() {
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

/** Whether a section shows its list: open unless collapsed, and `forced` opens it whatever was chosen. */
export function useSectionOpen(section: SidebarSection, forced = false) {
  return !useCollapsedSections().has(section) || forced;
}
