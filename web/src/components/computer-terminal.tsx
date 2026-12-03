import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Plus, X } from "~/components/icons";
import { Button } from "~/components/ui/button";
import { decodeOsc52 } from "~/lib/osc52";
import { pim } from "~/lib/pim-api";
import { parseTerminalSearch, tmuxAttachCommand } from "~/lib/pimos-links";
import { cn } from "~/lib/utils";
import "@xterm/xterm/css/xterm.css";

/** The session a terminal opens, which cannot be left out of the switcher. */
const MAIN = "main";

/** What a session of a computer that keeps them may be called (the computer's own rule, services/computer/pimos-runtime.ts). */
const OPENABLE_SESSION = /^[A-Za-z0-9_-]{1,32}$/;

/** The terminal a link asks for (`?dialog=computer&terminal=1&session=<name>[&pane=%3]`), read once when the terminal is first shown. */
function linkedTerminal() {
  const { session, pane } = parseTerminalSearch(
    Object.fromEntries(new URLSearchParams(location.search)),
  );
  return { session, pane };
}

/**
 * A real PTY on the managed computer. Where the computer keeps sessions (PimOS, in tmux) a switcher chooses among them and
 * closing this view only detaches, so what runs in a session goes on; elsewhere closing it hangs up the shell.
 * Temporary read failures resume at the acknowledged byte offset.
 */
export function ComputerTerminal({
  tabsHost = null,
}: {
  /** Where the session tabs are shown, in the header of the dialog that holds the terminal. */
  tabsHost?: HTMLElement | null;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [generation, setGeneration] = useState(0);
  const [persistent, setPersistent] = useState(false);
  const [sessions, setSessions] = useState<string[]>([MAIN]);
  // A linked session is opened by name; the link is used up when its session has been shown, so choosing another tab is not undone.
  const link = useRef(linkedTerminal());
  const [session, setSession] = useState(
    link.current.session && OPENABLE_SESSION.test(link.current.session)
      ? link.current.session
      : MAIN,
  );
  const [status, setStatus] = useState("Connecting…");
  const [ended, setEnded] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: New shell explicitly starts a fresh PTY, and a session is opened when it is chosen.
  useEffect(() => {
    const abort = new AbortController();
    let id: string | undefined;
    let dispose: (() => void) | undefined;
    let stopped = false;
    const close = () => {
      stopped = true;
      abort.abort();
      if (id) void pim.closeComputerTerminal(id).catch(() => {});
    };
    window.addEventListener("pagehide", close);
    const fail = (error: unknown) => {
      if (stopped) return;
      setStatus(
        error instanceof Error ? error.message : "Terminal disconnected",
      );
      setEnded(true);
      close();
    };
    setEnded(false);
    setStatus("Connecting…");
    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
      ]);
      if (stopped || !container.current) return;
      const colors = getComputedStyle(container.current);
      const terminal = new Terminal({
        cursorBlink: true,
        scrollback: 10000,
        fontSize: 14,
        fontFamily:
          colors.getPropertyValue("--theme-font-code").trim() || "monospace",
        theme: { background: colors.backgroundColor, foreground: colors.color },
      });
      const fit = new FitAddon();
      terminal.loadAddon(fit);
      terminal.open(container.current);
      // tmux (mouse on, set-clipboard on) sends a selection as OSC 52, so dragging text copies it with no modifier key.
      const copy = terminal.parser.registerOscHandler(52, (data) => {
        const text = decodeOsc52(data);
        if (text) void navigator.clipboard?.writeText(text).catch(() => {});
        return true;
      });
      const fitTerminal = () => {
        fit.fit();
        // The relay accepts 2–500 in both dimensions; keep xterm and the guest in sync even in a tiny viewport.
        terminal.resize(
          Math.max(2, Math.min(500, terminal.cols)),
          Math.max(2, Math.min(500, terminal.rows)),
        );
      };
      fitTerminal();
      let queue = Promise.resolve();
      let pending = 0;
      let sequence = 0;
      const send = (data: string) => {
        if (!id || stopped) return;
        if (pending + data.length > 32768) {
          fail(new Error("Terminal input queue full"));
          return;
        }
        // Small chunks also keep multi-byte pasted input below the relay's input limit.
        const characters = Array.from(data);
        for (
          let start = 0;
          start < characters.length || (start === 0 && !data);
          start += 2048
        ) {
          const chunk = characters.slice(start, start + 2048).join("");
          pending += chunk.length;
          queue = queue
            .then(async () => {
              if (stopped || !id) return;
              await pim.inputComputerTerminal(
                id,
                ++sequence,
                chunk,
                terminal.cols,
                terminal.rows,
              );
              pending -= chunk.length;
            })
            .catch(fail);
        }
      };
      const input = terminal.onData(send);
      const resize = new ResizeObserver(() => {
        fitTerminal();
        send("");
      });
      resize.observe(container.current);
      dispose = () => {
        resize.disconnect();
        input.dispose();
        copy.dispose();
        terminal.dispose();
      };
      // An older or unmanaged computer has no sessions call, or none that are kept: it gets a plain shell, as before.
      const kept = await pim.computerTerminalSessions().catch(() => null);
      if (stopped) return;
      const keeps = kept?.persistent === true;
      setPersistent(keeps);
      if (keeps) setSessions(withSession(kept.sessions, session));
      const opened = keeps
        ? await pim.openComputerTerminal(terminal.cols, terminal.rows, session)
        : await pim.openComputerTerminal(terminal.cols, terminal.rows);
      id = opened.id;
      if (stopped) {
        void pim.closeComputerTerminal(id).catch(() => {});
        return;
      }
      setStatus("Connected · managed computer");
      terminal.focus();
      send("");
      // A link to a tmux session (`?terminal=1&session=<name>`, `pim open tmux:<name>`) lands in it: opened by name where the computer
      // keeps sessions, with a pane chosen by tmux's own prefix command, and elsewhere by typing tmux's attach into the shell.
      const wanted = link.current.session;
      if (wanted) {
        const { pane } = link.current;
        link.current = { session: undefined, pane: undefined };
        if (keeps && OPENABLE_SESSION.test(wanted)) {
          if (pane && wanted === session)
            send(`\u0002:select-pane -t ${pane}\r`);
        } else send(tmuxAttachCommand(wanted, pane));
      }
      let offset = 0;
      let failedAt = 0;
      while (!stopped) {
        try {
          const read = await pim.readComputerTerminal(id, offset, abort.signal);
          if (stopped) return;
          const bytes = Uint8Array.from(atob(read.data), (c) =>
            c.charCodeAt(0),
          );
          await new Promise<void>((resolve) => terminal.write(bytes, resolve));
          offset = read.offset;
          failedAt = 0;
          setStatus(
            read.ended ? "Shell ended" : "Connected · managed computer",
          );
          if (read.ended) {
            setEnded(true);
            close();
            // A shell that exited took its session with it.
            if (keeps) {
              void pim
                .computerTerminalSessions()
                .then((now) => setSessions(withSession(now.sessions, session)))
                .catch(() => {});
            }
            return;
          }
        } catch (error) {
          if (stopped) return;
          failedAt ||= Date.now();
          if (Date.now() - failedAt > 15000) throw error;
          setStatus("Reconnecting…");
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 1000);
            abort.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
        }
      }
    })().catch(fail);
    return () => {
      window.removeEventListener("pagehide", close);
      close();
      dispose?.();
    };
  }, [generation, session]);
  const newSession = () => {
    let n = 2;
    while (sessions.includes(`shell-${n}`)) n++;
    setSession(`shell-${n}`);
  };
  const kill = async (name: string) => {
    try {
      await pim.killComputerTerminalSession(name);
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : "Could not end the session",
      );
      return;
    }
    setSessions((now) => now.filter((other) => other !== name));
    if (name === session) {
      // The view of it has ended; main is opened again, made if it was the one ended.
      setSession(MAIN);
      setGeneration((n) => n + 1);
    }
  };
  // The tabs scroll when there are many; New stays beside them.
  const tabs = persistent && (
    <div className="flex min-w-0 items-center gap-1">
      <div
        role="tablist"
        aria-label="Terminal sessions"
        className="flex min-w-0 items-center gap-1 overflow-x-auto"
      >
        {sessions.map((name) => (
          <div
            key={name}
            className={cn(
              "flex shrink-0 items-center rounded-none text-xs",
              name === session
                ? "bg-secondary text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
            )}
          >
            <button
              type="button"
              role="tab"
              aria-selected={name === session}
              className="h-7 rounded-none px-3 outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
              onClick={() => setSession(name)}
            >
              {name}
            </button>
            {(name !== MAIN || name === session) && (
              <button
                type="button"
                aria-label={`End session ${name}`}
                title="End this session and what runs in it"
                className="mr-1 grid size-5 place-items-center rounded-none hover:bg-background"
                onClick={() => void kill(name)}
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        ))}
      </div>
      <Button
        variant="ghost"
        size="xs"
        className="shrink-0 rounded-none"
        aria-label="New session"
        onClick={newSession}
      >
        <Plus />
        New
      </Button>
    </div>
  );
  return (
    <div className="relative flex h-full w-full min-w-0 flex-col">
      {/* The shell tabs sit in the dialog's header, beside its title. */}
      {tabs && tabsHost && createPortal(tabs, tabsHost)}
      <div
        ref={container}
        role="region"
        aria-label="Managed computer terminal"
        className="min-h-0 flex-1 rounded-none bg-background p-2 text-foreground"
      />
      {/* The connection's state is for screen readers, and shown on the terminal once its shell has ended. */}
      <div
        className={
          ended
            ? "absolute inset-x-0 bottom-0 z-10 flex items-center gap-3 border-t bg-background px-4 py-2 text-muted-foreground text-xs"
            : "sr-only"
        }
      >
        <span role="status" className="min-w-0 flex-1 truncate">
          {status}
        </span>
        {ended && (
          <Button
            variant="secondary"
            size="sm"
            className="rounded-none"
            onClick={() => setGeneration((n) => n + 1)}
          >
            New shell
          </Button>
        )}
      </div>
    </div>
  );
}

/** The sessions as the switcher lists them: `main` first, then the rest, and the chosen one even before the computer has made it. */
function withSession(sessions: string[], chosen: string) {
  const all = new Set([MAIN, ...sessions, chosen]);
  return [MAIN, ...[...all].filter((name) => name !== MAIN)];
}
