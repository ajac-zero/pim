import { createContext, useContext } from "react";

export interface ThreadScrollController {
  /** Releases bottom auto-follow until the person scrolls back to the bottom or sends a message. */
  stopScroll: () => void;
  /** Scrolls the conversation to the latest message. */
  scrollToBottom: (behavior?: "auto" | "smooth") => void;
  /** Scrolls to a row carrying the given anchor id (even if currently virtualized off-screen). */
  scrollToAnchor: (id: string) => boolean;
}

const NOOP_CONTROLLER: ThreadScrollController = {
  stopScroll: () => {},
  scrollToBottom: () => {},
  scrollToAnchor: () => false,
};

export const ThreadScrollContext =
  createContext<ThreadScrollController>(NOOP_CONTROLLER);

export function useThreadScroll(): ThreadScrollController {
  return useContext(ThreadScrollContext);
}
