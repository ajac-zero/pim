import { type DragEvent, useEffect, useId, useSyncExternalStore } from "react";

/** How a place that takes a drop looks while something it accepts is over it. */
export const DROP_HIGHLIGHT =
  "rounded-md bg-sidebar-accent ring-2 ring-primary ring-inset";

// Only one place is the drop target at a time: the innermost one the drag is over.
let hovered: { id: string; type: string } | null = null;
const listeners = new Set<() => void>();

function hover(next: typeof hovered) {
  if (hovered?.id === next?.id && hovered?.type === next?.type) return;
  hovered = next;
  for (const listener of listeners) listener();
}

/**
 * Makes an element a place to drop what a drag carries. `accepts` says which
 * of the drag's data types it takes, and `onDrop` gets that type and its
 * data. `over` is the accepted type while the drag is over the element, and
 * null otherwise; a place inside another takes the drop and the highlight
 * from the one around it.
 */
export function useDropTarget(
  accepts: (type: string) => boolean,
  onDrop: (type: string, data: string) => void,
) {
  const id = useId();
  const over = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (hovered?.id === id ? hovered.type : null),
    () => null,
  );
  // An element removed under the pointer never sends its dragleave.
  useEffect(() => {
    const reset = () => hover(null);
    window.addEventListener("dragend", reset);
    return () => window.removeEventListener("dragend", reset);
  }, []);
  const accepted = (event: DragEvent) =>
    Array.from(event.dataTransfer.types).find(accepts);
  return {
    over,
    props: {
      onDragOver: (event: DragEvent) => {
        const type = accepted(event);
        if (!type) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "move";
        hover({ id, type });
      },
      onDragLeave: (event: DragEvent) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
          return;
        }
        if (hovered?.id === id) hover(null);
      },
      onDrop: (event: DragEvent) => {
        const type = accepted(event);
        if (!type) return;
        event.preventDefault();
        event.stopPropagation();
        hover(null);
        const data = event.dataTransfer.getData(type);
        if (data) onDrop(type, data);
      },
    },
  };
}
