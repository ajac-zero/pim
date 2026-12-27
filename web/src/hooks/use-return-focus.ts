import { useRef } from "react";

/**
 * For a dialog opened without a Radix trigger, such as one named in the URL:
 * closing it gives the focus back to what had it when it opened, or to
 * `fallback` when that is gone.
 */
export function useReturnFocus(fallback?: () => HTMLElement | null) {
  const opener = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus: () => {
      opener.current = document.activeElement as HTMLElement | null;
    },
    onCloseAutoFocus: (event: Event) => {
      const target = opener.current?.isConnected
        ? opener.current
        : fallback?.();
      if (!target) return;
      event.preventDefault();
      target.focus();
    },
  };
}
