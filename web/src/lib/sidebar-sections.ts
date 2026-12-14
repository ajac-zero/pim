import { type DragEvent, useSyncExternalStore } from "react";
import { useDropTarget } from "~/lib/drag-drop";

/** The sidebar's sections the person can collapse and reorder. */
export type SidebarSection = "chats" | "connectors" | "terminal";

/** The sections that are in the sidebar only when the person docks them from its footer. */
export type DockableSection = "connectors" | "terminal";

const SECTIONS: readonly SidebarSection[] = ["chats", "connectors", "terminal"];
const isSection = (value: unknown): value is SidebarSection =>
  SECTIONS.includes(value as SidebarSection);
export const isDockable = (value: unknown): value is DockableSection =>
  value === "connectors" || value === "terminal";

const STORAGE_KEY = "pim-sidebar-sections-collapsed";
const ORDER_KEY = "pim-sidebar-sections-order";
type SectionOrder = readonly SidebarSection[];
/** Chats is always docked; Connectors and Terminal join it when the person docks them. */
const DEFAULT_ORDER: SectionOrder = ["chats"];
/** What a dragged section header carries; it is not a chat's drag type, so a chat never drops as a section. */
export const SECTION_DRAG_TYPE = "application/x-pim-sidebar-section";
/** What a dragged footer icon carries: the section it docks into the sidebar. */
export const DOCK_DRAG_TYPE = "application/x-pim-sidebar-dock";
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
        ? new Set(names.filter(isSection))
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

/** The docked sections from top to bottom, kept in this browser; anything but each section at most once with Folders and Chats among them is the default. */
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
      const parsed: unknown = JSON.parse(stored ?? "null");
      if (Array.isArray(parsed)) {
        const names = parsed.filter((item) => item !== "folders");
        if (
          names.every(isSection) &&
          new Set(names).size === names.length &&
          DEFAULT_ORDER.every((section) => names.includes(section))
        ) {
          order = names;
        }
      }
    } catch {
      // The default order stands.
    }
  }
  return order;
}

/** Keeps the sections in this order, and every open tab of this browser follows. */
function writeOrder(next: SectionOrder) {
  order = next;
  rawOrder = JSON.stringify(next);
  try {
    localStorage.setItem(ORDER_KEY, rawOrder);
  } catch {
    // Without storage the choice lasts until the page reloads.
  }
  for (const listener of listeners) listener();
}

/** Puts a docked section where another is: the others make room, as in a list whose item is dragged. */
function moveSection(section: SidebarSection, onto: SidebarSection) {
  const current = readOrder();
  if (!current.includes(section) || !current.includes(onto)) return;
  const without = current.filter((other) => other !== section);
  without.splice(current.indexOf(onto), 0, section);
  writeOrder(without);
}

/**
 * Docks Connectors or Terminal in the sidebar, above `before` when given and at
 * the bottom otherwise. One that is docked already moves there instead of
 * appearing twice, and a docked section is shown open.
 */
export function dockSection(section: DockableSection, before?: SidebarSection) {
  const current = readOrder();
  if (current.includes(section)) {
    if (before && before !== section) moveSection(section, before);
    return;
  }
  const next = [...current];
  const at = before ? next.indexOf(before) : -1;
  next.splice(at < 0 ? next.length : at, 0, section);
  writeOrder(next);
  if (read().has(section)) setSectionOpen(section, true);
}

/** Takes Connectors or Terminal out of the sidebar; its footer icon is how it comes back. */
export function undockSection(section: DockableSection) {
  const current = readOrder();
  if (current.includes(section)) {
    writeOrder(current.filter((other) => other !== section));
  }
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

/** Props that make a footer icon a handle to drag its section into the sidebar by. */
export function dockDragHandle(section: DockableSection) {
  return {
    draggable: true,
    onDragStart: (event: DragEvent) => {
      dragged = section;
      // The icon is a link, which would otherwise carry its address to wherever it is dropped.
      event.dataTransfer.clearData();
      event.dataTransfer.setData(DOCK_DRAG_TYPE, section);
      event.dataTransfer.effectAllowed = "move";
    },
    onDragEnd: () => {
      dragged = null;
    },
  };
}

/**
 * Makes a section a place to drop another section's header, which moves it
 * here, or a footer icon, which docks its section here.
 */
export function useSectionDrop(section: SidebarSection) {
  return useDropTarget(
    (type) =>
      type === DOCK_DRAG_TYPE ||
      (type === SECTION_DRAG_TYPE && dragged !== section),
    (type, from) => {
      if (type === DOCK_DRAG_TYPE) {
        if (isDockable(from)) dockSection(from, section);
      } else if (isSection(from) && from !== section)
        moveSection(from, section);
    },
  );
}

/** Makes the footer a place to drop a docked Connectors or Terminal header, which undocks it. */
export function useDockDrop() {
  return useDropTarget(
    (type) => type === SECTION_DRAG_TYPE && isDockable(dragged),
    (_, from) => {
      if (isDockable(from)) undockSection(from);
    },
  );
}

/** Whether a section shows its list: open unless collapsed, and `forced` opens it whatever was chosen. */
export function useSectionOpen(section: SidebarSection, forced = false) {
  return !useCollapsedSections().has(section) || forced;
}
