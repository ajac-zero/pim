import { describe, expect, it } from "vitest";
import {
  configuration,
  injectedBridge,
  NotesFiles,
  withinRoot,
} from "../src/bridge";
import { mockFiles } from "./support";

describe("launcher and path boundary", () => {
  it("has a documented default and accepts relative or absolute initial paths", () => {
    expect(configuration("")).toEqual({
      root: "/workspace/documents/notes",
      path: undefined,
    });
    expect(
      configuration("?root=%2Fnotes%2F&path=ideas%2FHello%20there.md"),
    ).toEqual({ root: "/notes", path: "/notes/ideas/Hello there.md" });
    expect(configuration("?root=/notes&path=/notes/a.md").path).toBe(
      "/notes/a.md",
    );
    expect(configuration("?root=/&path=/a.md").path).toBe("/a.md");
  });
  it.each([
    "?root=relative",
    "?root=/notes&path=../a.md",
    "?root=/notes&path=/notes-other/a.md",
    "?root=/notes&path=/a.md",
    "?root=/notes&path=a.txt",
    "?root=/notes&path=a%5Cb.md",
    "?root=/notes&path=a%00.md",
  ])("rejects invalid configuration %s", (search) => {
    expect(() => configuration(search)).toThrow();
  });
  it("validates every call and ignores watch events outside the requested path", async () => {
    const { files, external } = mockFiles();
    const safe = new NotesFiles(files, "/notes");
    expect(() => safe.read({ path: "/other/a.md" })).toThrow();
    expect(() =>
      safe.write({
        path: "/notes2/a.md",
        text: "bad",
        expectedRevision: "absent",
      }),
    ).toThrow();
    expect(() => safe.list({ path: "/" })).toThrow();
    expect(() => withinRoot("/notes", "../a.md")).toThrow();
    let calls = 0;
    const stop = await safe.watch({ path: "/notes/a.md" }, () => {
      calls++;
    });
    files.watch.mock.calls[0]?.[1]({ path: "/notes/b.md" });
    files.watch.mock.calls[0]?.[1]({ path: "/outside/a.md" });
    external("/notes/a.md", "updated");
    expect(calls).toBe(1);
    stop();
    expect(files.read).not.toHaveBeenCalled();
    expect(files.write).not.toHaveBeenCalled();
  });
  it("requires the injected contract", () => {
    window.pim = undefined;
    expect(injectedBridge()).toBeUndefined();
    const { files } = mockFiles();
    window.pim = { files };
    expect(injectedBridge()).toBe(files);
    window.pim = undefined;
  });
});
