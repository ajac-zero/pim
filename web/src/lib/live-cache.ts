import { del, get, keys, set } from "idb-keyval";
import type { V2Message, V2Queued } from "~/lib/live-view";
import type { Session } from "~/lib/pim-api";

/**
 * Per-owner IndexedDB cache of v2 sidebar + recent chat snapshots and their `liveCursor`s.
 *
 * Lets reloads and chat switches paint in 0ms and catch up over the Live WebSocket from
 * `liveCursor` (hiding both network RTT and database scale-to-zero cold wakes). Strictly
 * isolated per owner: adopting a different owner or wiping on sign-out / 401 deletes every
 * stored key. Degrades silently when IndexedDB is unavailable (private mode, test runtimes).
 */

export type CachedSidebar = {
  sessions: Session[];
  liveCursor: string | null;
  savedAt: number;
};

export type CachedChat = {
  messages: V2Message[];
  queue: V2Queued[];
  nextBefore: string | null;
  liveCursor: string | null;
  savedAt: number;
};

export type V2CacheStorage = {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  keys(): Promise<string[]>;
};

const PREFIX = "pim-v2-cache:";
const OWNER_KEY = `${PREFIX}owner`;
const SIDEBAR_KEY = `${PREFIX}sidebar`;
const INDEX_KEY = `${PREFIX}chat-index`;
const CHAT_PREFIX = `${PREFIX}chat:`;
const MAX_CHATS = 20;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const hasIndexedDb = () =>
  typeof globalThis !== "undefined" &&
  "indexedDB" in globalThis &&
  Boolean(globalThis.indexedDB);

const idbStorage: V2CacheStorage = {
  get: (key) => (hasIndexedDb() ? get(key) : Promise.resolve(undefined)),
  set: (key, value) => (hasIndexedDb() ? set(key, value) : Promise.resolve()),
  del: (key) => (hasIndexedDb() ? del(key) : Promise.resolve()),
  keys: async () => (hasIndexedDb() ? (await keys()).map(String) : []),
};

let currentOwner: string | null = null;

function isFresh(savedAt: unknown): boolean {
  return typeof savedAt === "number" && Date.now() - savedAt < MAX_AGE_MS;
}

/** Settles which account owns the device's v2 cache; wipes everything if another account was stored. */
export async function adoptV2CacheOwner(
  owner: string,
  storage: V2CacheStorage = idbStorage,
): Promise<void> {
  currentOwner = owner;
  try {
    const stored = await storage.get(OWNER_KEY);
    if (stored && stored !== owner) {
      await wipeV2Cache(storage);
    }
    await storage.set(OWNER_KEY, owner);
  } catch {
    // IndexedDB unavailable or blocked; fall back to memory only.
  }
}

/** Deletes all v2 cached sidebar and chat snapshots across every account. */
export async function wipeV2Cache(
  storage: V2CacheStorage = idbStorage,
): Promise<void> {
  currentOwner = null;
  try {
    const all = await storage.keys();
    for (const key of all) {
      if (key.startsWith(PREFIX)) await storage.del(key);
    }
  } catch {
    // Ignore storage errors on teardown.
  }
}

export async function loadCachedSidebar(
  storage: V2CacheStorage = idbStorage,
): Promise<CachedSidebar | null> {
  try {
    const raw = (await storage.get(SIDEBAR_KEY)) as CachedSidebar | undefined;
    if (!raw || !Array.isArray(raw.sessions) || !isFresh(raw.savedAt))
      return null;
    if (currentOwner) {
      const owner = await storage.get(OWNER_KEY);
      if (owner && owner !== currentOwner) return null;
    }
    return raw;
  } catch {
    return null;
  }
}

export async function saveCachedSidebar(
  entry: Omit<CachedSidebar, "savedAt">,
  storage: V2CacheStorage = idbStorage,
): Promise<void> {
  try {
    await storage.set(SIDEBAR_KEY, { ...entry, savedAt: Date.now() });
  } catch {
    // Ignore storage quota/availability errors.
  }
}

export async function loadCachedChat(
  chatId: string,
  storage: V2CacheStorage = idbStorage,
): Promise<CachedChat | null> {
  try {
    const raw = (await storage.get(`${CHAT_PREFIX}${chatId}`)) as
      | CachedChat
      | undefined;
    if (!raw || !Array.isArray(raw.messages) || !isFresh(raw.savedAt))
      return null;
    if (currentOwner) {
      const owner = await storage.get(OWNER_KEY);
      if (owner && owner !== currentOwner) return null;
    }
    return raw;
  } catch {
    return null;
  }
}

export async function saveCachedChat(
  chatId: string,
  entry: Omit<CachedChat, "savedAt">,
  storage: V2CacheStorage = idbStorage,
): Promise<void> {
  try {
    await storage.set(`${CHAT_PREFIX}${chatId}`, {
      ...entry,
      savedAt: Date.now(),
    });
    const prev = ((await storage.get(INDEX_KEY)) as string[] | undefined) ?? [];
    const next = [...prev.filter((id) => id !== chatId), chatId];
    while (next.length > MAX_CHATS) {
      const evicted = next.shift();
      if (evicted) await storage.del(`${CHAT_PREFIX}${evicted}`);
    }
    await storage.set(INDEX_KEY, next);
  } catch {
    // Ignore storage quota/availability errors.
  }
}

/** Removes one deleted chat from IndexedDB and the LRU index. */
export async function deleteCachedChat(
  chatId: string,
  storage: V2CacheStorage = idbStorage,
): Promise<void> {
  try {
    await storage.del(`${CHAT_PREFIX}${chatId}`);
    const prev = ((await storage.get(INDEX_KEY)) as string[] | undefined) ?? [];
    if (prev.includes(chatId)) {
      await storage.set(
        INDEX_KEY,
        prev.filter((id) => id !== chatId),
      );
    }
  } catch {
    // Ignore storage errors on cleanup.
  }
}
