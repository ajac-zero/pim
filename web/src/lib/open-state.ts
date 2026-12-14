import { useCallback, useState } from "react";

/**
 * Expanded-or-not flags that survive a row unmounting: the thread virtualizes
 * its rows, so a row scrolled off-screen unmounts and its local state would
 * reset on return. Flags are kept for this page's lifetime, by a stable key
 * the row's owner chooses (a call id, a notice id, a card id).
 */
const flags = new Map<string, boolean>();
const MAX_FLAGS = 1000;

/** An expanded flag kept across unmounts, keyed within the page. */
export function usePersistedFlag(
  key: string | undefined,
): [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const [value, setValue] = useState(() =>
    key ? (flags.get(key) ?? false) : false,
  );
  const set = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setValue((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        if (key) {
          if (resolved) {
            if (flags.size >= MAX_FLAGS) {
              const oldest = flags.keys().next().value;
              if (oldest !== undefined) flags.delete(oldest);
            }
            flags.set(key, true);
          } else {
            flags.delete(key);
          }
        }
        return resolved;
      });
    },
    [key],
  );
  return [value, set];
}
