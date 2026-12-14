// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import type { Session } from "~/lib/pim-api";
import {
  allTagPaths,
  buildTagTree,
  setTagOpen,
  tagNodeContainsChat,
} from "~/lib/tags";

const chat = (id: string, overrides: Partial<Session> = {}): Session => ({
  id,
  title: id,
  busy: false,
  createdAt: 1,
  updatedAt: 10,
  responseAt: null,
  unread: false,
  ...overrides,
});

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
      clear: () => store.clear(),
    },
  });
});

describe("buildTagTree", () => {
  it("builds a simulated nested tree from slash-delimited tags with deduplicated counts and multi-tag membership", () => {
    const c1 = chat("c1", { tags: ["MS/AI", "Pim"], updatedAt: 30 });
    const c2 = chat("c2", { tags: ["MS/HPML"], updatedAt: 20, unread: true });
    const c3 = chat("c3", { tags: ["MS/AI", "MS/HPML"], updatedAt: 40 });
    const cDone = chat("cDone", { tags: ["Pim"], done: true });

    const tree = buildTagTree([c1, c2, c3, cDone], new Set(["c1"]));
    expect(tree.map((n) => n.name)).toEqual(["MS", "Pim"]);

    const ms = tree[0];
    const pimNode = tree[1];
    expect(ms).toBeDefined();
    expect(pimNode).toBeDefined();
    if (!ms || !pimNode) return;
    expect(ms.path).toBe("MS");
    // c1, c2, c3 are 3 unique chats under MS even though c3 has both MS/AI and MS/HPML.
    expect(ms.totalChats).toBe(3);
    expect(ms.attention).toBe("approval");
    expect(ms.children.map((c) => [c.name, c.totalChats])).toEqual([
      ["AI", 2],
      ["HPML", 2],
    ]);
    expect(ms.children[0]?.directChats.map((c) => c.id)).toEqual(["c3", "c1"]);
    expect(ms.children[1]?.attention).toBe("unread");
    expect(pimNode.totalChats).toBe(1);
    expect(pimNode.directChats.map((c) => c.id)).toEqual(["c1"]);
    expect(tagNodeContainsChat(ms, "c2")).toBe(true);
    expect(tagNodeContainsChat(pimNode, "c2")).toBe(false);
  });

  it("lists distinct sorted tag paths across sessions and persists collapse state", () => {
    const paths = allTagPaths([
      chat("a", { tags: ["Pim", "MS/AI"] }),
      chat("b", { tags: ["ms/ai", "Amber"] }),
    ]);
    expect(paths).toEqual(["Amber", "MS/AI", "Pim"]);
    setTagOpen("MS/AI", false);
    expect(
      JSON.parse(localStorage.getItem("pim-tags-collapsed") ?? "[]"),
    ).toEqual(["ms/ai"]);
    setTagOpen("MS/AI", true);
    expect(
      JSON.parse(localStorage.getItem("pim-tags-collapsed") ?? "[]"),
    ).toEqual([]);
  });
});
