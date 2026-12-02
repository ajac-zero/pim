import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { handle } from "../../../services/computer/pim-computer.ts";
import {
  computerBridge,
  injectComputerBridge,
} from "../../../packages/server/src/compat/computer-apps.ts";
import { configuration, NotesFiles } from "../src/bridge.ts";
import { NotesStore } from "../src/store.ts";

it("opens, saves, watches and protects Notes drafts through the production bridge and computer filesystem", async () => {
  const root = await mkdtemp(join(tmpdir(), "pim-notes-integration-"));
  const dataRoot = "/workspace/documents/notes";
  const path = `${dataRoot}/welcome.md`;
  const file = join(root, "documents/notes/welcome.md");
  const machine = {
    root,
    exec: async () => ({
      exitCode: 0,
      signal: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      truncated: false,
    }),
  };
  const listeners = new Map<string, (event: any) => void>();
  const polls = new Set<() => void>();
  const window: any = {};
  let online = true;
  const parent = {
    postMessage: async (message: any) => {
      let value, error;
      try {
        if (!online)
          throw Object.assign(new Error("Computer offline"), {
            code: "unavailable",
          });
        const result: any = await handle(machine, `static_${message.op}`, {
          ...message.args,
          root: dataRoot,
          path:
            message.args.path === dataRoot
              ? ""
              : message.args.path.slice(dataRoot.length + 1),
        });
        value =
          message.op === "read"
            ? {
                text: Buffer.from(result.data, "base64").toString(),
                revision: result.revision,
              }
            : message.op === "list"
              ? {
                  entries: result.entries.map((e: any) => ({
                    ...e,
                    path: `${dataRoot}/${e.path}`,
                  })),
                }
              : result;
      } catch (e: any) {
        error = { code: e.code, message: e.message };
      }
      listeners.get("message")!({
        source: parent,
        data: { type: "pim:files:reply", id: message.id, value, error },
      });
    },
  };
  let store: NotesStore | undefined;
  try {
    await mkdir(join(root, "documents/notes"), { recursive: true });
    await writeFile(file, "# Welcome\n\nOriginal\n");
    const html = injectComputerBridge(
      await readFile("apps/notes-v2/dist/index.html", "utf8"),
    );
    expect(html.indexOf("window.pim")).toBeLessThan(
      html.indexOf('type="module"'),
    );
    runInNewContext(computerBridge.slice(8, -9), {
      window,
      parent,
      addEventListener: (name: string, fn: any) => listeners.set(name, fn),
      setTimeout,
      clearTimeout,
      setInterval: (fn: () => void) => {
        polls.add(fn);
        return fn;
      },
      clearInterval: (fn: () => void) => polls.delete(fn),
    });
    const config = configuration(
      "?root=%2Fworkspace%2Fdocuments%2Fnotes&path=welcome.md",
    );
    expect(config.path).toBe(path);
    const files = new NotesFiles(window.pim.files, config.root);
    expect((await files.list({ path: config.root })).entries[0]?.path).toBe(
      path,
    );
    store = new NotesStore(files, 60_000);
    await store.open(config.path!);
    await expect.poll(() => store?.note?.status).toBe("saved");
    store.edit("# Welcome\n\nSaved through RPC\n");
    await store.saveNow();
    await expect.poll(() => store?.note?.status).toBe("saved");
    expect(await readFile(file, "utf8")).toBe(
      "# Welcome\n\nSaved through RPC\n",
    );
    await writeFile(file, "# Welcome\n\nExternal agent edit\n");
    for (const poll of polls) poll();
    await expect
      .poll(() => store?.note?.text)
      .toBe("# Welcome\n\nExternal agent edit\n");
    store.edit("# Welcome\n\nLocal draft\n");
    await writeFile(file, "# Welcome\n\nCompeting edit\n");
    await store.saveNow();
    await expect.poll(() => store?.note?.status).toBe("conflict");
    expect(store.note?.text).toBe("# Welcome\n\nLocal draft\n");
    expect(await readFile(file, "utf8")).toBe("# Welcome\n\nCompeting edit\n");
    online = false;
    for (const poll of polls) poll();
    await expect.poll(() => store?.note?.status).toBe("error");
    expect(store.note?.text).toContain("Local draft");
    online = true;
    await store.retry();
    await expect.poll(() => store?.note?.status).toBe("conflict");
    store.resolve("local");
    await store.saveNow();
    await expect.poll(() => store?.note?.status).toBe("saved");
    expect(await readFile(file, "utf8")).toContain("Local draft");
    await store.create(`${dataRoot}/new.md`);
    expect(await readFile(join(root, "documents/notes/new.md"), "utf8")).toBe(
      "# new\n\n",
    );
    store.dispose();
    expect(polls.size).toBe(0);
    listeners.get("pagehide")!({});
  } finally {
    store?.dispose();
    listeners.get("pagehide")?.({});
    await rm(root, { recursive: true, force: true });
  }
});
