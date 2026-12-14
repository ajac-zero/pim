import { describe, expect, it } from "vitest";
import {
  adoptV2CacheOwner,
  deleteCachedChat,
  loadCachedChat,
  loadCachedSidebar,
  saveCachedChat,
  saveCachedSidebar,
  type V2CacheStorage,
  wipeV2Cache,
} from "~/lib/live-cache";
import type { Session } from "~/lib/pim-api";

function memoryStorage(): V2CacheStorage {
  const map = new Map<string, unknown>();
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value);
    },
    del: async (key) => {
      map.delete(key);
    },
    keys: async () => [...map.keys()],
  };
}

describe("live-cache", () => {
  it("persists sidebar and recent chats with liveCursor, evicting beyond 20 chats", async () => {
    const store = memoryStorage();
    await adoptV2CacheOwner("alice", store);
    await saveCachedSidebar(
      { sessions: [{ id: "c1" } as Session], liveCursor: "p:1:10" },
      store,
    );
    const sidebar = await loadCachedSidebar(store);
    expect(sidebar?.liveCursor).toBe("p:1:10");
    expect(sidebar?.sessions.map((s) => s.id)).toEqual(["c1"]);

    for (let i = 0; i < 22; i++) {
      await saveCachedChat(
        `c${i}`,
        {
          messages: [],
          queue: [],
          nextBefore: null,
          liveCursor: `p:1:${i + 1}`,
        },
        store,
      );
    }
    expect(await loadCachedChat("c0", store)).toBeNull();
    expect(await loadCachedChat("c1", store)).toBeNull();
    expect((await loadCachedChat("c2", store))?.liveCursor).toBe("p:1:3");
    expect((await loadCachedChat("c21", store))?.liveCursor).toBe("p:1:22");
  });

  it("wipes everything when another owner signs in or on explicit wipe", async () => {
    const store = memoryStorage();
    await adoptV2CacheOwner("alice", store);
    await saveCachedSidebar(
      { sessions: [{ id: "a1" } as Session], liveCursor: "p:1:5" },
      store,
    );
    await saveCachedChat(
      "a1",
      { messages: [], queue: [], nextBefore: null, liveCursor: "p:1:5" },
      store,
    );

    await adoptV2CacheOwner("bob", store);
    expect(await loadCachedSidebar(store)).toBeNull();
    expect(await loadCachedChat("a1", store)).toBeNull();

    await saveCachedSidebar(
      { sessions: [{ id: "b1" } as Session], liveCursor: "p:1:9" },
      store,
    );
    await wipeV2Cache(store);
    expect(await loadCachedSidebar(store)).toBeNull();
    expect(await store.keys()).toEqual([]);
  });

  it("deletes a single cached chat and removes it from the index without touching others", async () => {
    const store = memoryStorage();
    await adoptV2CacheOwner("alice", store);
    await saveCachedChat(
      "c1",
      { messages: [], queue: [], nextBefore: null, liveCursor: "p:1:1" },
      store,
    );
    await saveCachedChat(
      "c2",
      { messages: [], queue: [], nextBefore: null, liveCursor: "p:1:2" },
      store,
    );

    await deleteCachedChat("c1", store);
    expect(await loadCachedChat("c1", store)).toBeNull();
    expect((await loadCachedChat("c2", store))?.liveCursor).toBe("p:1:2");
  });
});
