import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeCanvasTab,
  codemodeReplTab,
  codemodeTab,
  computerAppTab,
  isCodemodeReplTab,
  isCodemodeTab,
  isOpenUiFileTab,
  openCanvasTab,
  parseCodemodeTab,
  parseComputerAppTab,
  readLeftCanvas,
  rememberCanvasTab,
  writeLeftCanvas,
} from "~/lib/canvas";
import { previewOf } from "~/lib/files";

describe("a .openui file in the canvas", () => {
  it("is a file tab with the openui preview, reusing the same tabs as any file", () => {
    expect(isOpenUiFileTab("/workspace/board.openui")).toBe(true);
    expect(isOpenUiFileTab("/workspace/board.md")).toBe(false);
    expect(isOpenUiFileTab("/computer-apps/a1")).toBe(false);
    expect(previewOf("board.openui")).toEqual({ kind: "openui" });
    expect(openCanvasTab({}, "/workspace/board.openui")).toEqual({
      file: "/workspace/board.openui",
    });
  });
});

describe("a static computer app in the canvas", () => {
  it("names a tab by the app's address, with its document when it has one, and reads it back", () => {
    const tab = computerAppTab("a1", "/workspace/my docs/a&b.md");
    expect(tab).toBe(
      "/computer-apps/a1?document=%2Fworkspace%2Fmy%20docs%2Fa%26b.md",
    );
    expect(parseComputerAppTab(tab)).toEqual({
      appId: "a1",
      document: "/workspace/my docs/a&b.md",
    });
    expect(parseComputerAppTab(computerAppTab("a1"))).toEqual({ appId: "a1" });
  });

  it("takes no other tab for an app's", () => {
    for (const other of [
      "/workspace/a.md",
      "9f1c2d3e-0000-4000-8000-000000000000",
      "/computer-apps/",
      "/computer-apps/a/b",
      "/computer-apps/%E0%A4%A",
      undefined,
    ]) {
      expect(parseComputerAppTab(other), String(other)).toBeNull();
    }
  });

  it("opens beside the files and apps already open, and closes to a neighbor", () => {
    const tab = computerAppTab("a1", "/workspace/a.md");
    expect(openCanvasTab({}, tab)).toEqual({ app: tab });
    const search = openCanvasTab({ tabs: ["/workspace/b.ts"] }, tab);
    expect(search).toEqual({ app: tab, tabs: ["/workspace/b.ts", tab] });
    // The same tab twice is one tab.
    expect(openCanvasTab(search, tab)).toEqual(search);
    expect(openCanvasTab(search, "/workspace/b.ts")).toEqual({
      file: "/workspace/b.ts",
      tabs: ["/workspace/b.ts", tab],
    });
    expect(closeCanvasTab(["/workspace/b.ts", tab], tab)).toEqual({
      file: "/workspace/b.ts",
    });
    expect(closeCanvasTab([tab], tab)).toEqual({});
  });
});

describe("a codemode call in the canvas", () => {
  it("names a tab by the call's id, encoded, and reads it back", () => {
    const tab = codemodeTab("cm 1/x");
    expect(tab).toBe("/codemode/cm%201%2Fx");
    expect(parseCodemodeTab(tab)).toEqual({ callId: "cm 1/x" });
    expect(parseCodemodeTab(codemodeTab("cm_1"))).toEqual({ callId: "cm_1" });
    expect(isCodemodeTab(tab)).toBe(true);
  });

  it("takes no other tab for a codemode call's", () => {
    for (const other of [
      "/workspace/a.md",
      "/computer-apps/a1",
      "9f1c2d3e-0000-4000-8000-000000000000",
      "/codemode/",
      "/codemode/a/b",
      "/codemode/%E0%A4%A",
      "/codemode/repl",
      undefined,
    ]) {
      expect(parseCodemodeTab(other), String(other)).toBeNull();
      expect(isCodemodeTab(other), String(other)).toBe(false);
    }
  });

  it("opens beside the files and apps already open, and closes to a neighbor", () => {
    const tab = codemodeTab("cm_1");
    expect(openCanvasTab({}, tab)).toEqual({ codemode: tab });
    const search = openCanvasTab({ tabs: ["/workspace/b.ts"] }, tab);
    expect(search).toEqual({ codemode: tab, tabs: ["/workspace/b.ts", tab] });
    // The same tab twice is one tab.
    expect(openCanvasTab(search, tab)).toEqual(search);
    expect(openCanvasTab(search, "/workspace/b.ts")).toEqual({
      file: "/workspace/b.ts",
      tabs: ["/workspace/b.ts", tab],
    });
    expect(closeCanvasTab(["/workspace/b.ts", tab], tab)).toEqual({
      file: "/workspace/b.ts",
    });
    expect(closeCanvasTab([tab], tab)).toEqual({});
  });
});

describe("the codemode REPL in the canvas", () => {
  it("is one tab per chat, and no codemode call's tab", () => {
    const tab = codemodeReplTab();
    expect(tab).toBe("/codemode/repl");
    expect(isCodemodeReplTab(tab)).toBe(true);
    expect(isCodemodeReplTab(codemodeTab("cm_1"))).toBe(false);
    expect(isCodemodeReplTab("/codemode/repl/extra")).toBe(false);
    expect(parseCodemodeTab(tab)).toBeNull();
    expect(isCodemodeTab(tab)).toBe(false);
  });

  it("opens and closes beside the files and calls already open, under the codemode search", () => {
    const tab = codemodeReplTab();
    expect(openCanvasTab({}, tab)).toEqual({ codemode: tab });
    const search = openCanvasTab(
      { tabs: ["/workspace/b.ts", codemodeTab("cm_1")] },
      tab,
    );
    expect(search).toEqual({
      codemode: tab,
      tabs: ["/workspace/b.ts", codemodeTab("cm_1"), tab],
    });
    expect(openCanvasTab(search, tab)).toEqual(search);
    expect(closeCanvasTab(["/workspace/b.ts", tab], tab)).toEqual({
      file: "/workspace/b.ts",
    });
    expect(closeCanvasTab([tab], tab)).toEqual({});
  });
});

describe("a canvas kept for a chat the person isn't viewing", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is remembered under its own chat alone, beside the tabs that chat already had", () => {
    // Chat A is on screen with its own canvas; chat B's agent asks for a file.
    writeLeftCanvas("a", { file: "/workspace/a.ts" });
    rememberCanvasTab("b", "/workspace/b.ts");

    expect(readLeftCanvas()).toEqual({
      a: { file: "/workspace/a.ts" },
      b: { file: "/workspace/b.ts" },
    });

    // A second background open for B joins B's tabs and shows; A's is untouched.
    const app = computerAppTab("planner");
    rememberCanvasTab("b", app);
    expect(readLeftCanvas()).toEqual({
      a: { file: "/workspace/a.ts" },
      b: { app, tabs: ["/workspace/b.ts", app] },
    });

    // The same tab again is still one tab, and a task B had open stays.
    writeLeftCanvas("b", {
      ...readLeftCanvas().b,
      task: "t1",
    });
    rememberCanvasTab("b", app);
    expect(readLeftCanvas().b).toEqual({
      app,
      tabs: ["/workspace/b.ts", app],
      task: "t1",
    });
  });

  it("keeps a chat's shown tab when its remembered canvas named no tab list", () => {
    writeLeftCanvas("b", { file: "/workspace/only.ts" });
    rememberCanvasTab("b", "/workspace/new.ts");
    expect(readLeftCanvas().b).toEqual({
      file: "/workspace/new.ts",
      tabs: ["/workspace/only.ts", "/workspace/new.ts"],
    });
  });
});
