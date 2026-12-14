/**
 * Which Pim answers: the one this app was built for (v1: the Worker, one socket to a chat) or Pim v2 (HTTP snapshots under `/api/snapshot/*` and the Live
 * service's cursor protocol). It is learned by asking for the sidebar's first snapshot, which only v2 serves, once someone is signed in; until then, and on
 * any Pim that doesn't serve it, the app behaves as it always has.
 *
 * The probe asks for a full first sidebar page (`limit=50`) and hands that response off once to `fetchSidebarFirst`, eliminating the duplicate startup
 * round-trip. Once learned as `v2`, it is also remembered in `sessionStorage` for this tab so reloads start in v2 mode immediately without waiting on a probe.
 */
export type ServerGeneration = "unknown" | "v1" | "v2";

const STORAGE_KEY = "pim:server-generation";
export const PROBE_SIDEBAR_LIMIT = 50;

function readStoredGeneration(): ServerGeneration {
  try {
    if (typeof sessionStorage !== "undefined") {
      const saved = sessionStorage.getItem(STORAGE_KEY);
      if (saved === "v2") return "v2";
    }
  } catch {
    // Private mode or non-browser test runtime.
  }
  return "unknown";
}

function writeStoredGeneration(next: ServerGeneration): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    if (next === "v2") sessionStorage.setItem(STORAGE_KEY, "v2");
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

let generation: ServerGeneration = readStoredGeneration();
let probing: Promise<ServerGeneration> | null = null;
let probedSidebarPage: unknown = null;
const listeners = new Set<() => void>();

export const serverGeneration = () => generation;

export function setServerGeneration(next: ServerGeneration): void {
  if (next === generation) return;
  generation = next;
  writeStoredGeneration(next);
  for (const listener of [...listeners]) listener();
}

export function onServerGeneration(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether a response is v2's sidebar snapshot: a page of sessions with the topic's cursor. */
export function isSidebarSnapshot(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    Array.isArray((body as { sessions?: unknown }).sessions) &&
    "liveCursor" in body
  );
}

/** Takes (and clears) the first sidebar snapshot page fetched by `probeServer`, so `fetchSidebarFirst` reuses it without a duplicate HTTP request. */
export function consumeProbedSidebarPage<T>(): T | null {
  const page = probedSidebarPage as T | null;
  probedSidebarPage = null;
  return page;
}

/**
 * Asks once. Not decided while signed out (the answer is 401 either way); a Pim that answers anything but a sidebar snapshot is v1, and a network
 * failure decides nothing, so the next ask tries again.
 */
export function probeServer(
  fetchImpl: typeof fetch = fetch,
): Promise<ServerGeneration> {
  if (generation !== "unknown") return Promise.resolve(generation);
  probing ??= (async () => {
    try {
      const response = await fetchImpl(
        `/api/snapshot/sidebar?limit=${PROBE_SIDEBAR_LIMIT}`,
        {
          redirect: "manual",
          headers: { accept: "application/json" },
        },
      );
      if (response.type === "opaqueredirect" || response.status === 401) {
        return generation;
      }
      const body =
        response.status === 200
          ? await response.json().catch(() => null)
          : null;
      if (isSidebarSnapshot(body)) {
        if (fetchImpl === fetch) probedSidebarPage = body;
        setServerGeneration("v2");
      } else {
        setServerGeneration("v1");
      }
    } catch {
      // Offline: asked again next time.
    }
    return generation;
  })().finally(() => {
    probing = null;
  });
  return probing;
}

/** For sign-out / unauthorized / tests: forget what was learned. */
export function resetServerGeneration(): void {
  generation = "unknown";
  probing = null;
  probedSidebarPage = null;
  writeStoredGeneration("unknown");
}
