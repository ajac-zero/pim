import { describe, expect, it } from "vitest";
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
