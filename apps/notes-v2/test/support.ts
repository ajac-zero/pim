import { vi } from "vitest";
import type { Change, Document, FilesBridge } from "../src/bridge";

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
export const tick = async () => {
  for (let i = 0; i < 25; i++) await Promise.resolve();
};
export function mockFiles(
  initial: Record<string, string> = { "/notes/a.md": "one\ntwo\nthree\n" },
) {
  let revision = 0;
  const docs = new Map<string, Document>(
    Object.entries(initial).map(([path, text]) => [
      path,
      { text, revision: String(++revision) },
    ]),
  );
  const watchers = new Map<string, Set<(event: Change) => void>>();
  const notify = (path: string) => {
    for (const callback of watchers.get(path) ?? [])
      callback({ path, revision: docs.get(path)?.revision });
  };
  const external = (path: string, text: string) => {
    docs.set(path, { text, revision: String(++revision) });
    notify(path);
  };
  const files = {
    list: vi.fn<FilesBridge["list"]>(async ({ path }) => ({
      entries: [...docs.keys()]
        .filter((p) => p.startsWith(`${path}/`))
        .map((p) => ({
          path: p,
          name: p.split("/").pop() ?? p,
          type: "file" as const,
        })),
    })),
    read: vi.fn<FilesBridge["read"]>(async ({ path }) => {
      const doc = docs.get(path);
      if (!doc) throw { code: "not_found" };
      return { ...doc };
    }),
    write: vi.fn<FilesBridge["write"]>(
      async ({ path, text, expectedRevision }) => {
        if ((docs.get(path)?.revision ?? "absent") !== expectedRevision)
          throw { code: "conflict" };
        docs.set(path, { text, revision: String(++revision) });
        notify(path);
        return { revision: String(revision) };
      },
    ),
    watch: vi.fn<FilesBridge["watch"]>(async ({ path }, callback) => {
      const set = watchers.get(path) ?? new Set();
      watchers.set(path, set);
      set.add(callback);
      return () => {
        set.delete(callback);
      };
    }),
  };
  return { files, docs, watchers, external, notify };
}
