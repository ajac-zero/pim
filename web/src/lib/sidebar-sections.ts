import { type DragEvent, useSyncExternalStore } from "react";
import { useDropTarget } from "~/lib/drag-drop";

/** The sidebar's lists the person can collapse. */
export type SidebarSection = "folders" | "chats";

const STORAGE_KEY = "pim-sidebar-sections-collapsed";
const ORDER_KEY = "pim-sidebar-sections-order";
type SectionOrder = readonly [SidebarSection, SidebarSection];
const DEFAULT_ORDER: SectionOrder = ["folders", "chats"];
/** What a dragged section header carries; it is not a chat's drag type, so a chat never drops as a section. */
export const SECTION_DRAG_TYPE = "application/x-pim-sidebar-section";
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

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export function useCollapsedSections() {
  return useSyncExternalStore(subscribe, read, () => EMPTY);
}

let rawOrder: string | null = null;
let order = DEFAULT_ORDER;

/** The sections from top to bottom, kept in this browser; anything but both sections once each is the default. */
function readOrder(): SectionOrder {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(ORDER_KEY);
  } catch {
    // Without storage the choice lasts until the page reloads.
    return order;
  }
  if (stored !== rawOrder) {
    rawOrder = stored;
    order = DEFAULT_ORDER;
    try {
      const names: unknown = JSON.parse(stored ?? "null");
      if (
        Array.isArray(names) &&
        names.length === 2 &&
        DEFAULT_ORDER.every((section) => names.includes(section))
      ) {
        order = names as unknown as SectionOrder;
      }
    } catch {
      // The default order stands.
    }
  }
  return order;
}

/** Puts the other section where this one is, and every open tab of this browser follows. */
function swapSections() {
  const [first, second] = readOrder();
  order = [second, first];
  rawOrder = JSON.stringify(order);
  try {
    localStorage.setItem(ORDER_KEY, rawOrder);
  } catch {
    // Without storage the choice lasts until the page reloads.
  }
  for (const listener of listeners) listener();
}

export function useSectionOrder() {
  return useSyncExternalStore(subscribe, readOrder, () => DEFAULT_ORDER);
}

let dragged: SidebarSection | null = null;

/** Props that make a section's header row a handle to drag the section by. */
export function sectionDragHandle(section: SidebarSection) {
  return {
    draggable: true,
    onDragStart: (event: DragEvent) => {
      // A drag that began on something inside the row is that thing's own.
      if (event.target !== event.currentTarget) return;
      dragged = section;
      event.dataTransfer.setData(SECTION_DRAG_TYPE, section);
      event.dataTransfer.effectAllowed = "move";
    },
    onDragEnd: () => {
      dragged = null;
    },
  };
}

/** Makes a section a place to drop the other section's header, which swaps them. */
export function useSectionDrop(section: SidebarSection) {
  return useDropTarget(
    (type) => type === SECTION_DRAG_TYPE && dragged !== section,
    (_, from) => {
      if (from !== section) swapSections();
    },
  );
}

/** Whether a section shows its list: open unless collapsed, and `forced` opens it whatever was chosen. */
export function useSectionOpen(section: SidebarSection, forced = false) {
  return !useCollapsedSections().has(section) || forced;
}
