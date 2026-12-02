import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  configuration,
  type Entry,
  errorCode,
  injectedBridge,
  invalidPathCharacters,
  NotesFiles,
  withinRoot,
} from "./bridge";
import { NotesStore } from "./store";

const labels = {
  loading: "Opening…",
  saved: "Saved to computer",
  unsaved: "Unsaved changes",
  saving: "Saving…",
  error: "Disconnected · unsaved work stays here",
  readonly: "Read-only",
  conflict: "Conflicting changes",
};

export function App() {
  const [environment] = useState(() => {
    try {
      const config = configuration(window.location.search);
      const bridge = injectedBridge();
      const files = bridge ? new NotesFiles(bridge, config.root) : undefined;
      return {
        ...config,
        files,
        store: files ? new NotesStore(files) : undefined,
        error: undefined,
      };
    } catch (error) {
      return {
        root: "",
        error: String(error),
        files: undefined,
        store: undefined,
        path: undefined,
      };
    }
  });
  const { store, files, root } = environment;
  useSyncExternalStore(
    store?.subscribe ?? (() => () => {}),
    store?.version ?? (() => 0),
  );
  const note = store?.note;
  const [folder, setFolder] = useState(root);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [listError, setListError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [filter, setFilter] = useState("");
  const [view, setView] = useState<"split" | "edit" | "preview">("split");
  const [showList, setShowList] = useState(!environment.path);
  const [creating, setCreating] = useState(false);
  const [pendingNavigation, setPendingNavigation] = useState<() => void>();
  const [name, setName] = useState("");
  const [createError, setCreateError] = useState("");
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!creating && !pendingNavigation) return;
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLElement>("input, button")?.focus();
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        setCreating(false);
        setPendingNavigation(undefined);
      }
      if (event.key !== "Tab") return;
      const controls = [
        ...(dialog.current?.querySelectorAll<HTMLElement>(
          "input:not(:disabled), button:not(:disabled)",
        ) ?? []),
      ];
      const first = controls[0];
      const last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", keyboard);
    return () => {
      document.removeEventListener("keydown", keyboard);
      previous?.focus();
    };
  }, [creating, pendingNavigation, busy]);

  useEffect(() => {
    if (environment.path) void store?.open(environment.path);
    return () => store?.dispose();
  }, [environment, store]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh explicitly reloads this folder.
  useEffect(() => {
    if (!files) return;
    let current = true;
    setListError("");
    setEntries([]);
    void files
      .list({ path: folder })
      .then((result) => {
        if (!current) return;
        const safe = result.entries.filter((entry) => {
          try {
            const path = withinRoot(root, entry.path);
            return (
              path !== folder &&
              path.slice(0, path.lastIndexOf("/")) ===
                (folder === "/" ? "" : folder) &&
              (entry.type === "directory" || /\.md$/i.test(path))
            );
          } catch {
            return false;
          }
        });
        setEntries(
          safe.sort((a, b) =>
            a.type === b.type
              ? a.name.localeCompare(b.name)
              : a.type === "directory"
                ? -1
                : 1,
          ),
        );
      })
      .catch(() => {
        if (current)
          setListError(
            "Could not open this folder. Check the computer connection and access.",
          );
      });
    return () => {
      current = false;
    };
  }, [files, root, folder, refresh]);
  useEffect(() => {
    const unload = (event: BeforeUnloadEvent) => {
      if (store?.hasUnsaved) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const keyboard = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "s") {
        event.preventDefault();
        void store?.saveNow();
      }
    };
    window.addEventListener("beforeunload", unload);
    window.addEventListener("keydown", keyboard);
    return () => {
      window.removeEventListener("beforeunload", unload);
      window.removeEventListener("keydown", keyboard);
    };
  }, [store]);
  const navigate = (action: () => void) => {
    if (store?.hasUnsaved) setPendingNavigation(() => action);
    else action();
  };
  const startCreating = () =>
    navigate(() => {
      setCreating(true);
      setCreateError("");
    });
  const open = (path: string) => {
    if (path === note?.path) {
      setShowList(false);
      return;
    }
    navigate(() => {
      void store?.open(path);
      setShowList(false);
    });
  };
  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!store || busy) return;
    setCreateError("");
    const trimmed = name.trim();
    if (
      !trimmed ||
      trimmed.includes("/") ||
      invalidPathCharacters(trimmed) ||
      trimmed === "." ||
      trimmed === ".."
    ) {
      setCreateError(
        "Choose a file name without slashes or control characters.",
      );
      return;
    }
    setBusy(true);
    try {
      const path = withinRoot(
        root,
        `${folder}/${trimmed.replace(/\.md$/i, "")}.md`,
      );
      await store.create(path);
      setCreating(false);
      setName("");
      setRefresh((x) => x + 1);
      setShowList(false);
    } catch (error) {
      setCreateError(
        errorCode(error) === "conflict"
          ? "A file with this name already exists. Choose another name."
          : "Could not create the note. Check connection and folder access, then try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  if (!store)
    return (
      <main className="unavailable">
        <div className="empty-mark">N</div>
        <h1>Notes is waiting for your computer</h1>
        <p>
          {environment.error ||
            "The Pim files bridge is unavailable. Open Notes from a connected Pim computer to read and save Markdown files."}
        </p>
        <p className="muted">
          No documents have been loaded. Notes needs the host-provided
          window.pim.files bridge.
        </p>
        <button type="button" onClick={() => window.location.reload()}>
          Try again
        </button>
      </main>
    );

  return (
    <div className={`app ${showList ? "list-open" : ""}`}>
      <aside className="sidebar" aria-label="Documents">
        <header className="brand">
          <span className="mark" aria-hidden="true">
            N
          </span>
          <h1>
            Notes <span>V2</span>
          </h1>
          <button
            className="mobile"
            type="button"
            aria-label="Close document list"
            onClick={() => setShowList(false)}
          >
            ×
          </button>
        </header>
        <div className="sidebar-tools">
          <button type="button" className="primary" onClick={startCreating}>
            + New note
          </button>
          <button
            type="button"
            aria-label="Refresh document list"
            title="Refresh document list"
            onClick={() => setRefresh((x) => x + 1)}
          >
            ↻
          </button>
        </div>
        <label className="search">
          <span className="sr-only">Find a note</span>
          <input
            placeholder="Find a note…"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        </label>
        <div className="folder-label">
          <span title={folder}>
            {folder === root ? "YOUR NOTES" : folder.slice(root.length) || "/"}
          </span>
          {folder !== root && (
            <button
              type="button"
              onClick={() =>
                setFolder(folder.slice(0, folder.lastIndexOf("/")) || "/")
              }
            >
              ↑ Up
            </button>
          )}
        </div>
        <nav className="documents" aria-label="Files and folders">
          {listError ? (
            <div className="list-error" role="alert">
              <p>{listError}</p>
              <button type="button" onClick={() => setRefresh((x) => x + 1)}>
                Retry
              </button>
            </div>
          ) : entries.length === 0 ? (
            <p className="list-hint">
              No Markdown notes here yet.
              <br />
              Make room for your next idea.
            </p>
          ) : (
            entries
              .filter((entry) =>
                entry.name.toLowerCase().includes(filter.toLowerCase()),
              )
              .map((entry) => (
                <button
                  type="button"
                  key={entry.path}
                  className={`document ${note?.path === entry.path ? "selected" : ""}`}
                  aria-current={note?.path === entry.path ? "page" : undefined}
                  onClick={() =>
                    entry.type === "directory"
                      ? setFolder(entry.path)
                      : open(entry.path)
                  }
                >
                  <span className="file-symbol" aria-hidden="true">
                    {entry.type === "directory" ? "▱" : "≡"}
                  </span>
                  <span>{entry.name.replace(/\.md$/i, "")}</span>
                  {entry.type === "directory" && (
                    <span aria-hidden="true">›</span>
                  )}
                </button>
              ))
          )}
        </nav>
        <footer className="sidebar-footer">
          <span className="connection-dot" /> Markdown on your computer
          <p title={root}>{root}</p>
          <small>Unsaved drafts stay in this tab only.</small>
        </footer>
      </aside>
      <main className="workspace">
        <header className="toolbar">
          <button
            className="mobile"
            type="button"
            aria-label="Open document list"
            onClick={() => setShowList(true)}
          >
            ☰
          </button>
          <div className="document-title">
            <strong>
              {note?.path.split("/").pop()?.replace(/\.md$/i, "") ||
                "Your next idea starts here"}
            </strong>
            <span>{note ? "Markdown document" : "A quiet place to think"}</span>
          </div>
          {note && (
            <fieldset className="view-switch" aria-label="Editor view">
              {(["edit", "split", "preview"] as const).map((mode) => (
                <button
                  type="button"
                  key={mode}
                  aria-pressed={view === mode}
                  onClick={() => setView(mode)}
                >
                  {mode.charAt(0).toUpperCase() + mode.slice(1)}
                </button>
              ))}
            </fieldset>
          )}
        </header>
        {note ? (
          <>
            <div className={`save-bar ${note.status}`}>
              <span role="status" aria-live="polite">
                {labels[note.status]}
                {!note.watching && note.status !== "loading"
                  ? " · live updates disconnected"
                  : ""}
              </span>
              <button type="button" onClick={() => void store.retry()}>
                {note.status === "error" ||
                !note.watching ||
                note.status === "readonly"
                  ? "Reconnect"
                  : "Check for changes"}
              </button>
            </div>
            {note.message && (
              <div className="notice" role="alert">
                {note.message}{" "}
                {note.status === "error" &&
                  "Copy your text before closing this tab."}
              </div>
            )}
            {note.conflict && (
              <section
                className="conflict-panel"
                aria-label="Resolve conflicting changes"
              >
                <h2>This note changed in the same place</h2>
                <p>
                  Your draft is intact. Compare the versions below and choose a
                  starting point. You can copy text between them before
                  choosing.
                </p>
                <div className="conflict-versions">
                  <details>
                    <summary>Original</summary>
                    <pre>{note.conflict.original}</pre>
                  </details>
                  <details>
                    <summary>Your draft</summary>
                    <pre>{note.text}</pre>
                  </details>
                  <details>
                    <summary>Computer version</summary>
                    <pre>{note.conflict.remote}</pre>
                  </details>
                </div>
                <div className="conflict-actions">
                  <button type="button" onClick={() => store.resolve("local")}>
                    Keep my draft
                  </button>
                  <button type="button" onClick={() => store.resolve("remote")}>
                    Use computer version
                  </button>
                  <button
                    type="button"
                    onClick={() => store.resolve("original")}
                  >
                    Restore original
                  </button>
                </div>
                <small>
                  The chosen text will be saved with a revision check. Further
                  changes can conflict again.
                </small>
              </section>
            )}
            <div className={`editor-layout view-${view}`}>
              <section className="editor-pane" aria-label="Markdown editor">
                <div className="pane-label">MARKDOWN</div>
                <textarea
                  aria-label="Markdown text"
                  spellCheck
                  value={note.text}
                  disabled={
                    note.status === "loading" ||
                    (note.status === "error" && !note.base)
                  }
                  readOnly={note.status === "readonly"}
                  onChange={(event) => store.edit(event.target.value)}
                  placeholder="Start with a thought…"
                />
              </section>
              <section className="preview-pane" aria-label="Markdown preview">
                <div className="pane-label">PREVIEW</div>
                <article className="prose">
                  <Markdown
                    remarkPlugins={[remarkGfm]}
                    components={{
                      img: ({ alt }) => (
                        <span className="image-placeholder">
                          [Image: {alt || "image"} · external images are not
                          loaded]
                        </span>
                      ),
                      a: ({ children, href }) => (
                        <a
                          href={href}
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          {children}
                        </a>
                      ),
                    }}
                  >
                    {note.text || "*A little space for your words.*"}
                  </Markdown>
                </article>
              </section>
            </div>
            <footer className="editor-footer">
              <span>
                {note.text.trim() ? note.text.trim().split(/\s+/).length : 0}{" "}
                words <span aria-hidden="true">·</span> {note.text.length}{" "}
                characters
              </span>
              <span title={note.path}>
                {note.path.slice(root.length).replace(/^\//, "")}
              </span>
            </footer>
          </>
        ) : (
          <div className="welcome">
            <div className="empty-mark">≡</div>
            <p className="eyebrow">A NOTE, A PLAN, A SMALL BEGINNING</p>
            <h2>
              Give your thoughts
              <br />a place to land.
            </h2>
            <p>
              Simple Markdown, saved as ordinary files.
              <br />
              Open a note, or start a fresh page.
            </p>
            <button type="button" onClick={startCreating}>
              Create your first note <span aria-hidden="true">↗</span>
            </button>
          </div>
        )}
      </main>
      {pendingNavigation && (
        <div className="modal-backdrop">
          <section
            className="modal"
            ref={dialog}
            role="dialog"
            aria-modal="true"
            aria-labelledby="unsaved-title"
          >
            <h2 id="unsaved-title">Keep your unsaved draft?</h2>
            <p>
              Some changes are not saved to the computer. You can keep those
              drafts in this tab and continue. Closing or reloading this tab
              will lose unsaved drafts.
            </p>
            <div className="modal-actions">
              <button
                type="button"
                onClick={() => setPendingNavigation(undefined)}
              >
                Stay here
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  const action = pendingNavigation;
                  setPendingNavigation(undefined);
                  action();
                }}
              >
                Keep drafts and continue
              </button>
            </div>
          </section>
        </div>
      )}
      {creating && (
        <div className="modal-backdrop">
          <section
            className="modal"
            ref={dialog}
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-note-title"
          >
            <h2 id="new-note-title">A fresh page</h2>
            <p>Choose a name for your Markdown file.</p>
            <form onSubmit={(event) => void create(event)}>
              <label htmlFor="note-name">File name</label>
              <input
                id="note-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Something worth keeping"
                required
                disabled={busy}
              />
              <small>Saved in {folder} with a .md extension.</small>
              {createError && (
                <p role="alert" className="error-text">
                  {createError}
                </p>
              )}
              <div className="modal-actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setCreating(false)}
                >
                  Cancel
                </button>
                <button className="primary" type="submit" disabled={busy}>
                  {busy ? "Creating…" : "Create note"}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </div>
  );
}
