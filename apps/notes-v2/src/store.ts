import { type Document, errorCode, type FilesBridge } from "./bridge";
import { mergeText } from "./merge";

export type Conflict = { original: string; remote: string };
export type Note = {
  path: string;
  text: string;
  base?: Document;
  conflict?: Conflict;
  status:
    | "loading"
    | "saved"
    | "unsaved"
    | "saving"
    | "error"
    | "readonly"
    | "conflict";
  message?: string;
  watching: boolean;
};
type Session = {
  note: Note;
  timer?: ReturnType<typeof setTimeout>;
  running: boolean;
  refresh: boolean;
  save: boolean;
  loaded: boolean;
};

// A session owns its revisions and in-flight work. Switching the visible note
// never changes the target of an already queued read or conditional write.
export class NotesStore {
  private sessions = new Map<string, Session>();
  private listeners = new Set<() => void>();
  private active?: Session;
  private stopWatch?: () => void;
  private watchGeneration = 0;
  private disposed = false;
  private snapshot = 0;
  constructor(
    private files: FilesBridge,
    private delay = 650,
  ) {}
  subscribe = (callback: () => void) => {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  };
  version = () => this.snapshot;
  get note() {
    return this.active?.note;
  }
  get hasUnsaved() {
    return [...this.sessions.values()].some(
      (s) => this.dirty(s) || s.note.status === "saving",
    );
  }
  private emit() {
    this.snapshot++;
    for (const callback of this.listeners) callback();
  }
  private dirty(s: Session) {
    return s.loaded && s.note.text !== s.note.base?.text;
  }
  private schedule(s: Session) {
    clearTimeout(s.timer);
    if (
      this.active !== s ||
      this.disposed ||
      s.note.conflict ||
      !this.dirty(s) ||
      s.note.status === "readonly" ||
      s.note.status === "error"
    )
      return;
    s.timer = setTimeout(() => {
      s.save = true;
      void this.pump(s);
    }, this.delay);
  }
  async open(path: string) {
    if (this.disposed) return;
    if (this.active) {
      clearTimeout(this.active.timer);
      this.active.save = false;
      this.active.note.watching = false;
    }
    this.stopWatch?.();
    this.stopWatch = undefined;
    const generation = ++this.watchGeneration;
    let s = this.sessions.get(path);
    if (!s) {
      s = {
        note: { path, text: "", status: "loading", watching: false },
        running: false,
        refresh: false,
        save: false,
        loaded: false,
      };
      this.sessions.set(path, s);
    }
    this.active = s;
    this.emit();
    await this.connect(s, generation);
  }
  private async connect(s: Session, generation: number) {
    try {
      const stop = await this.files.watch({ path: s.note.path }, (event) => {
        if (
          this.disposed ||
          generation !== this.watchGeneration ||
          this.active !== s
        )
          return;
        if (event.revision && event.revision === s.note.base?.revision) return;
        s.refresh = true;
        void this.pump(s);
      });
      if (
        this.disposed ||
        generation !== this.watchGeneration ||
        this.active !== s
      ) {
        stop();
        return;
      }
      this.stopWatch = stop;
      s.note.watching = true;
      s.refresh = true;
      await this.pump(s);
      this.schedule(s);
    } catch (error) {
      if (this.disposed || generation !== this.watchGeneration) return;
      this.fail(
        s,
        error,
        "Live connection unavailable. Reconnect to check the file before saving.",
      );
    }
  }
  edit(text: string) {
    const s = this.active;
    if (!s?.loaded || s.note.status === "readonly") return;
    s.note.text = text;
    if (
      !s.note.conflict &&
      s.note.status !== "error" &&
      s.note.status !== "saving"
    )
      s.note.status = this.dirty(s) ? "unsaved" : "saved";
    this.emit();
    this.schedule(s);
  }
  async retry() {
    const s = this.active;
    if (!s) return;
    this.stopWatch?.();
    this.stopWatch = undefined;
    s.note.watching = false;
    s.note.message = undefined;
    s.note.status = s.loaded
      ? this.dirty(s)
        ? "unsaved"
        : "saved"
      : "loading";
    await this.connect(s, ++this.watchGeneration);
  }
  async saveNow() {
    const s = this.active;
    if (
      !s?.loaded ||
      s.note.conflict ||
      s.note.status === "readonly" ||
      !s.note.watching
    )
      return;
    clearTimeout(s.timer);
    s.save = true;
    await this.pump(s);
  }
  resolve(choice: "original" | "local" | "remote") {
    const s = this.active;
    if (!s?.note.conflict) return;
    const conflict = s.note.conflict;
    s.note.text = choice === "local" ? s.note.text : conflict[choice];
    s.note.conflict = undefined;
    s.note.message = undefined;
    s.note.status = this.dirty(s) ? "unsaved" : "saved";
    this.emit();
    this.schedule(s);
  }
  private integrate(s: Session, remote: Document) {
    const n = s.note;
    if (!s.loaded) {
      n.text = remote.text;
      n.base = remote;
      s.loaded = true;
    } else if (n.conflict) {
      // Keep the original common ancestor and the entire draft while refreshing
      // the remote choice. Resolution always writes against the latest revision.
      n.conflict.remote = remote.text;
      n.base = remote;
    } else {
      const original = n.base?.text ?? "";
      const merged = mergeText(original, n.text, remote.text);
      n.base = remote;
      if (merged === null) n.conflict = { original, remote: remote.text };
      else n.text = merged;
    }
    n.status = n.conflict ? "conflict" : this.dirty(s) ? "unsaved" : "saved";
    n.message = undefined;
    this.emit();
  }
  private fail(
    s: Session,
    error: unknown,
    message = "Could not save or refresh. Your unsaved text is kept in this tab.",
  ) {
    const code = errorCode(error);
    s.note.status = [
      "readonly",
      "read_only",
      "permission_denied",
      "forbidden",
    ].includes(code)
      ? "readonly"
      : "error";
    s.note.message =
      s.note.status === "readonly"
        ? "This file is read-only. Any unsaved text is still kept in this tab."
        : message;
    s.save = false;
    this.emit();
  }
  private async pump(s: Session) {
    if (s.running || this.disposed) return;
    s.running = true;
    let retries = 0;
    try {
      while (!this.disposed) {
        if (s.refresh) {
          s.refresh = false;
          this.integrate(s, await this.files.read({ path: s.note.path }));
        }
        if (s.refresh) continue;
        if (
          !s.save ||
          !s.loaded ||
          s.note.conflict ||
          this.active !== s ||
          !s.note.watching
        )
          break;
        s.save = false;
        if (!this.dirty(s)) break;
        const text = s.note.text;
        const expectedRevision = s.note.base?.revision;
        if (expectedRevision === undefined) break;
        s.note.status = "saving";
        this.emit();
        try {
          const result = await this.files.write({
            path: s.note.path,
            text,
            expectedRevision,
          });
          s.note.base = { text, revision: result.revision };
          s.note.status = this.dirty(s) ? "unsaved" : "saved";
          s.note.message = undefined;
          this.emit();
        } catch (error) {
          if (errorCode(error) !== "conflict") throw error;
          this.integrate(s, await this.files.read({ path: s.note.path }));
          if (++retries >= 3 && !s.note.conflict && this.dirty(s)) {
            this.fail(
              s,
              error,
              "The file keeps changing. Your draft is safe in this tab. Reconnect to try again.",
            );
            break;
          }
          s.save = !s.note.conflict && this.dirty(s);
        }
      }
    } catch (error) {
      this.fail(s, error);
    } finally {
      s.running = false;
      this.emit();
      this.schedule(s);
    }
  }
  async create(path: string) {
    // 'absent' must be implemented atomically by the host. Never open and
    // overwrite an existing file as a fallback for a failed creation.
    const text = `# ${path.split("/").pop()?.replace(/\.md$/i, "") ?? "Untitled"}\n\n`;
    const result = await this.files.write({
      path,
      text,
      expectedRevision: "absent",
    });
    this.sessions.set(path, {
      note: {
        path,
        text,
        base: { text, revision: result.revision },
        status: "saved",
        watching: false,
      },
      loaded: true,
      running: false,
      refresh: false,
      save: false,
    });
    await this.open(path);
  }
  dispose() {
    this.disposed = true;
    this.watchGeneration++;
    this.stopWatch?.();
    for (const s of this.sessions.values()) clearTimeout(s.timer);
    this.listeners.clear();
  }
}
