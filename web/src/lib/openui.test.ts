import { describe, expect, it, vi } from "vitest";
import {
  discoverOpenUiComponents,
  fileValueOf,
  type OpenUiFileOps,
  workspacePathArg,
  workspaceToolProvider,
} from "~/lib/openui";

function fakeOps(files: Record<string, string>): OpenUiFileOps {
  return {
    readText: async (path) => {
      const text = files[path];
      if (text === undefined) throw new Error("missing");
      return text;
    },
    writeText: async (path, text) => {
      files[path] = text;
    },
    list: async (path) =>
      Object.keys(files)
        .filter((candidate) => candidate.startsWith(`${path}/`))
        .map((candidate) => ({
          name: candidate.slice(path.length + 1),
          path: candidate,
          type: "file",
        })),
  };
}

describe("workspace paths in a .openui canvas", () => {
  it("holds every path strictly inside /workspace", () => {
    expect(workspacePathArg("/workspace/data.json")).toBe(
      "/workspace/data.json",
    );
    for (const bad of [
      "/etc/passwd",
      "/workspace/../secret",
      "/workspace",
      "data.json",
      42,
      undefined,
    ]) {
      expect(() => workspacePathArg(bad), String(bad)).toThrow(
        /not a file under \/workspace/,
      );
    }
  });

  it("parses JSON query results and keeps other files as text", () => {
    expect(fileValueOf("/workspace/a.json", '{"v":1}')).toEqual({ v: 1 });
    expect(fileValueOf("/workspace/a.txt", "hi")).toEqual({
      path: "/workspace/a.txt",
      text: "hi",
    });
    expect(fileValueOf("/workspace/a.json", "not json")).toEqual({
      path: "/workspace/a.json",
      text: "not json",
    });
  });
});

describe("the Query/Mutation tool provider", () => {
  it("reads, writes and lists workspace files, remembering what it read", async () => {
    const files: Record<string, string> = {
      "/workspace/data.json": '{"value": 3}',
    };
    const seen: string[] = [];
    const provider = workspaceToolProvider(
      { kind: "owner" },
      fakeOps(files),
      (path) => seen.push(path),
    );
    await expect(
      provider.workspace_read({ path: "/workspace/data.json" }),
    ).resolves.toEqual({
      value: 3,
    });
    expect(provider.queriedPaths()).toEqual(["/workspace/data.json"]);
    expect(seen).toEqual(["/workspace/data.json"]);
    await expect(
      provider.workspace_write({
        path: "/workspace/out.txt",
        content: "done",
      }),
    ).resolves.toEqual({ path: "/workspace/out.txt", written: true });
    expect(files["/workspace/out.txt"]).toBe("done");
    await expect(
      provider.workspace_list({ path: "/workspace" }),
    ).resolves.toHaveLength(2);
    await expect(
      provider.workspace_read({ path: "/etc/passwd" }),
    ).rejects.toThrow(/not a file/);
    await expect(
      provider.workspace_write({ path: "/workspace/../x", content: "no" }),
    ).rejects.toThrow(/not a file/);
  });

  it("refuses every write and out-of-scope read in a share, in both modes", async () => {
    for (const mode of ["view", "interactive"] as const) {
      const provider = workspaceToolProvider({
        kind: "shared",
        owner: "o_1",
        link: "lnk",
        path: "/workspace/board.openui",
        roots: ["/workspace"],
        mode,
      });
      await expect(
        provider.workspace_write({
          path: "/workspace/board.openui",
          content: "x",
        }),
      ).rejects.toThrow(/may not write/);
      await expect(
        provider.workspace_read({ path: "/etc/passwd" }),
      ).rejects.toThrow(/not a file/);
    }
    const scoped = workspaceToolProvider({
      kind: "shared",
      owner: "o_1",
      link: "lnk",
      path: "/workspace/board.openui",
      roots: ["/workspace/boards"],
      mode: "interactive",
    });
    await expect(
      scoped.workspace_read({ path: "/workspace/private/notes.md" }),
    ).rejects.toThrow(/outside what this link shares/);
  });
});

describe("discovering custom components", () => {
  it("reads and validates manifests, skipping folders that are not components", async () => {
    const list = vi.fn(async () => [
      { name: "Gauge", type: "directory" },
      { name: "Broken", type: "directory" },
      { name: "notes.txt", type: "file" },
    ]);
    const read = vi.fn(async (path: string) => {
      if (path.includes("Broken")) throw new Error("missing");
      return JSON.stringify({
        name: "Gauge",
        description: "A gauge.",
        props: { label: { type: "string" } },
      });
    });
    const found = await discoverOpenUiComponents(list, read);
    expect(found.map((manifest) => manifest.name)).toEqual(["Gauge"]);
  });

  it("answers no components when the folder is not there", async () => {
    const found = await discoverOpenUiComponents(
      async () => {
        throw new Error("404");
      },
      async () => "",
    );
    expect(found).toEqual([]);
  });
});
