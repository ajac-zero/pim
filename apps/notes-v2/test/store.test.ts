import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotesStore } from "../src/store";
import { deferred, mockFiles, tick } from "./support";

let stores: NotesStore[] = [];
function setup(initial?: Record<string, string>) {
  const mock = mockFiles(initial);
  const store = new NotesStore(mock.files, 20);
  stores.push(store);
  return { ...mock, store };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const store of stores) store.dispose();
  stores = [];
  vi.useRealTimers();
});

describe("conditional autosave and reconciliation", () => {
  it("loads clean external changes immediately and ignores own revision events", async () => {
    const { store, external, files, notify } = setup();
    await store.open("/notes/a.md");
    external("/notes/a.md", "from agent\n");
    await tick();
    expect(store.note?.text).toBe("from agent\n");
    store.edit("from user\n");
    await vi.advanceTimersByTimeAsync(21);
    expect(store.note?.status).toBe("saved");
    const reads = files.read.mock.calls.length;
    notify("/notes/a.md");
    await tick();
    expect(files.read.mock.calls.length).toBe(reads);
    expect(files.write).toHaveBeenCalledTimes(1);
  });
  it("merges nonoverlapping user and agent changes and saves against the remote revision", async () => {
    const { store, external, docs, files } = setup();
    await store.open("/notes/a.md");
    store.edit("ONE\ntwo\nthree\n");
    external("/notes/a.md", "one\ntwo\nTHREE\n");
    await tick();
    expect(store.note?.text).toBe("ONE\ntwo\nTHREE\n");
    await vi.advanceTimersByTimeAsync(21);
    expect(files.write.mock.calls[0]?.[0].expectedRevision).toBe("2");
    expect(docs.get("/notes/a.md")?.text).toBe("ONE\ntwo\nTHREE\n");
  });
  it("preserves original, local, and remote on overlap, even after further remote edits", async () => {
    const { store, external, files } = setup();
    await store.open("/notes/a.md");
    store.edit("LOCAL\ntwo\nthree\n");
    external("/notes/a.md", "REMOTE\ntwo\nthree\n");
    await tick();
    expect(store.note?.conflict).toEqual({
      original: "one\ntwo\nthree\n",
      remote: "REMOTE\ntwo\nthree\n",
    });
    store.edit("LOCAL edited\ntwo\nthree\n");
    external("/notes/a.md", "REMOTE again\n");
    await tick();
    await vi.advanceTimersByTimeAsync(100);
    expect(files.write).not.toHaveBeenCalled();
    expect(store.note?.text).toBe("LOCAL edited\ntwo\nthree\n");
    expect(store.note?.conflict?.original).toBe("one\ntwo\nthree\n");
    store.resolve("local");
    await vi.advanceTimersByTimeAsync(21);
    expect(files.write.mock.calls[0]?.[0]).toMatchObject({
      expectedRevision: "3",
      text: "LOCAL edited\ntwo\nthree\n",
    });
  });
  it.each([
    "original",
    "remote",
  ] as const)("requires an explicit %s conflict choice", async (choice) => {
    const { store, external } = setup();
    await store.open("/notes/a.md");
    store.edit("local");
    external("/notes/a.md", "remote");
    await tick();
    store.resolve(choice);
    expect(store.note?.text).toBe(
      choice === "original" ? "one\ntwo\nthree\n" : "remote",
    );
    expect(store.note?.conflict).toBeUndefined();
  });
  it("rebases on a missed watch / revision mismatch instead of overwriting", async () => {
    const { store, docs, files } = setup();
    await store.open("/notes/a.md");
    store.edit("ONE\ntwo\nthree\n");
    docs.set("/notes/a.md", { text: "one\ntwo\nTHREE\n", revision: "unseen" });
    await store.saveNow();
    expect(files.write).toHaveBeenCalledTimes(2);
    expect(files.write.mock.calls[1]?.[0]).toMatchObject({
      expectedRevision: "unseen",
      text: "ONE\ntwo\nTHREE\n",
    });
    expect(store.note?.status).toBe("saved");
  });
  it("bounds retries when the file keeps changing", async () => {
    const { store, files } = setup();
    await store.open("/notes/a.md");
    store.edit("local");
    files.write.mockRejectedValue({ code: "conflict" });
    await store.saveNow();
    await vi.advanceTimersByTimeAsync(500);
    expect(files.write).toHaveBeenCalledTimes(3);
    expect(store.note?.status).toBe("error");
    expect(store.note?.text).toBe("local");
  });
  it("retains edits after rejected save and reconnects before retrying", async () => {
    const { store, files, docs } = setup();
    await store.open("/notes/a.md");
    files.write.mockRejectedValueOnce({ code: "unavailable" });
    store.edit("draft");
    await store.saveNow();
    expect(store.note?.status).toBe("error");
    expect(store.hasUnsaved).toBe(true);
    store.edit("newer draft");
    await vi.advanceTimersByTimeAsync(100);
    expect(files.write).toHaveBeenCalledTimes(1);
    await store.retry();
    await vi.advanceTimersByTimeAsync(21);
    expect(docs.get("/notes/a.md")?.text).toBe("newer draft");
    expect(store.note?.status).toBe("saved");
  });
  it("shows read-only and retains unsaved text", async () => {
    const { store, files } = setup();
    await store.open("/notes/a.md");
    store.edit("draft");
    files.write.mockRejectedValue({ code: "read_only" });
    await store.saveNow();
    expect(store.note?.status).toBe("readonly");
    expect(store.note?.text).toBe("draft");
    store.edit("ignored");
    expect(store.note?.text).toBe("draft");
  });
  it("uses atomic absent creation and preserves existing files on create conflict", async () => {
    const { store, files, docs } = setup();
    await expect(store.create("/notes/a.md")).rejects.toMatchObject({
      code: "conflict",
    });
    expect(docs.get("/notes/a.md")?.text).toBe("one\ntwo\nthree\n");
    await store.create("/notes/new.md");
    expect(docs.get("/notes/new.md")?.text).toBe("# new\n\n");
    expect(files.write.mock.calls[1]?.[0].expectedRevision).toBe("absent");
    expect(store.note?.path).toBe("/notes/new.md");
    expect(store.note?.status).toBe("saved");
  });
});

describe("in-flight work and watch lifetimes", () => {
  it("does not let a late read replace the newly opened document", async () => {
    const { store, files } = setup({ "/notes/a.md": "A", "/notes/b.md": "B" });
    const read = deferred<{ text: string; revision: string }>();
    files.read.mockImplementationOnce(() => read.promise);
    const first = store.open("/notes/a.md");
    await tick();
    await store.open("/notes/b.md");
    read.resolve({ text: "late A", revision: "1" });
    await first;
    expect(store.note?.text).toBe("B");
    expect(store.note?.path).toBe("/notes/b.md");
  });
  it("keeps an in-flight save bound to its document and cancels trailing autosave on switch", async () => {
    const { store, files } = setup({ "/notes/a.md": "A", "/notes/b.md": "B" });
    await store.open("/notes/a.md");
    const save = deferred<{ revision: string }>();
    files.write.mockImplementationOnce(() => save.promise);
    store.edit("A1");
    const pending = store.saveNow();
    await tick();
    store.edit("A2");
    await store.open("/notes/b.md");
    save.resolve({ revision: "new" });
    await pending;
    await vi.advanceTimersByTimeAsync(100);
    expect(store.note?.text).toBe("B");
    expect(files.write).toHaveBeenCalledTimes(1);
    expect(files.write.mock.calls[0]?.[0].path).toBe("/notes/a.md");
    expect(store.hasUnsaved).toBe(true);
  });
  it("serializes saves, keeping edits typed during an acknowledged write", async () => {
    const { store, files, docs } = setup();
    await store.open("/notes/a.md");
    const gate = deferred<void>();
    const write = files.write.getMockImplementation();
    if (!write) throw new Error("Missing mock writer");
    files.write.mockImplementationOnce(async (input) => {
      await gate.promise;
      return write(input);
    });
    store.edit("first");
    const pending = store.saveNow();
    await tick();
    store.edit("second");
    await vi.advanceTimersByTimeAsync(21);
    expect(files.write).toHaveBeenCalledTimes(1);
    expect(store.note?.status).toBe("saving");
    gate.resolve();
    await pending;
    expect(files.write).toHaveBeenCalledTimes(2);
    expect(files.write.mock.calls[1]?.[0]).toMatchObject({
      text: "second",
      expectedRevision: "2",
    });
    expect(docs.get("/notes/a.md")?.text).toBe("second");
    expect(store.note?.status).toBe("saved");
    expect(store.hasUnsaved).toBe(false);
  });
  it("drains a watch event arriving while the initial read is pending", async () => {
    const { store, files, external } = setup();
    const read = deferred<{ text: string; revision: string }>();
    files.read.mockImplementationOnce(() => read.promise);
    const pending = store.open("/notes/a.md");
    await tick();
    external("/notes/a.md", "latest");
    read.resolve({ text: "stale", revision: "1" });
    await pending;
    expect(store.note?.text).toBe("latest");
    expect(files.read).toHaveBeenCalledTimes(2);
  });
  it("preserves typing during a conflict recovery read", async () => {
    const { store, files, docs } = setup();
    await store.open("/notes/a.md");
    store.edit("ONE\ntwo\nthree\n");
    docs.set("/notes/a.md", { text: "one\ntwo\nTHREE\n", revision: "agent" });
    const read = deferred<{ text: string; revision: string }>();
    files.read.mockImplementationOnce(() => read.promise);
    const pending = store.saveNow();
    await tick();
    store.edit("ONE edited\ntwo\nthree\n");
    read.resolve({ text: "one\ntwo\nTHREE\n", revision: "agent" });
    await pending;
    expect(docs.get("/notes/a.md")?.text).toBe("ONE edited\ntwo\nTHREE\n");
    expect(store.note?.status).toBe("saved");
  });
  it("coalesces a burst of edits and does not save after disposal", async () => {
    const { store, files } = setup();
    await store.open("/notes/a.md");
    store.edit("first");
    store.edit("second");
    store.edit("third");
    await vi.advanceTimersByTimeAsync(21);
    expect(files.write).toHaveBeenCalledTimes(1);
    expect(files.write.mock.calls[0]?.[0].text).toBe("third");
    store.edit("discarded only when this tab closes");
    store.dispose();
    await vi.advanceTimersByTimeAsync(100);
    expect(files.write).toHaveBeenCalledTimes(1);
  });
  it("reconciles watch feedback received while a save is pending", async () => {
    const { store, files, docs, external } = setup();
    await store.open("/notes/a.md");
    const save = deferred<{ revision: string }>();
    files.write.mockImplementationOnce(() => save.promise);
    store.edit("ONE\ntwo\nthree\n");
    const pending = store.saveNow();
    await tick();
    external("/notes/a.md", "ONE\ntwo\nTHREE\n");
    save.resolve({ revision: "write-revision" });
    await pending;
    expect(store.note?.text).toBe(docs.get("/notes/a.md")?.text);
    expect(store.note?.status).toBe("saved");
  });
  it("unsubscribes watches on switch, reconnect, disposal, and late subscription", async () => {
    const { store, files, watchers } = setup({
      "/notes/a.md": "A",
      "/notes/b.md": "B",
    });
    const late = deferred<() => void>();
    const stop = vi.fn();
    files.watch.mockImplementationOnce(() => late.promise);
    const first = store.open("/notes/a.md");
    await store.open("/notes/b.md");
    late.resolve(stop);
    await first;
    expect(stop).toHaveBeenCalledOnce();
    expect(watchers.get("/notes/b.md")?.size).toBe(1);
    await store.retry();
    expect(watchers.get("/notes/b.md")?.size).toBe(1);
    store.dispose();
    expect(watchers.get("/notes/b.md")?.size).toBe(0);
  });
  it("preserves the draft when watch reconnection fails", async () => {
    const { store, files } = setup();
    await store.open("/notes/a.md");
    store.edit("draft");
    files.watch.mockRejectedValueOnce({ code: "unavailable" });
    await store.retry();
    await vi.advanceTimersByTimeAsync(100);
    expect(store.note?.text).toBe("draft");
    expect(store.note?.watching).toBe(false);
    expect(store.note?.status).toBe("error");
    expect(files.write).not.toHaveBeenCalled();
  });
});
