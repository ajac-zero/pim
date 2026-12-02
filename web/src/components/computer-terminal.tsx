import { useEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { pim } from "~/lib/pim-api";
import { parseTerminalSearch, tmuxAttachCommand } from "~/lib/pimos-links";
import "@xterm/xterm/css/xterm.css";

/** A real guest PTY. Closing this view hangs up the shell; temporary read failures resume at the acknowledged byte offset. */
export function ComputerTerminal() {
  const container = useRef<HTMLDivElement>(null);
  const [generation, setGeneration] = useState(0);
  const [status, setStatus] = useState("Connecting…");
  const [ended, setEnded] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: New shell explicitly starts a fresh PTY.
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
        scrollback: 3000,
        fontSize: 14,
        fontFamily:
          colors.getPropertyValue("--theme-font-code").trim() || "monospace",
        theme: { background: colors.backgroundColor, foreground: colors.color },
      });
      const fit = new FitAddon();
      terminal.loadAddon(fit);
      terminal.open(container.current);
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
        terminal.dispose();
      };
      const opened = await pim.openComputerTerminal(
        terminal.cols,
        terminal.rows,
      );
      id = opened.id;
      if (stopped) {
        void pim.closeComputerTerminal(id).catch(() => {});
        return;
      }
      setStatus("Connected · managed computer");
      terminal.focus();
      send("");
      // A link to a tmux session (`?terminal=1&session=<name>`, `pim open tmux:<name>`) lands in it.
      const { session, pane } = parseTerminalSearch(
        Object.fromEntries(new URLSearchParams(location.search)),
      );
      if (session) send(tmuxAttachCommand(session, pane));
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
  }, [generation]);
  return (
    <div className="flex h-full w-full min-w-0 flex-col">
      <div className="flex min-h-10 items-center gap-3 px-4 text-muted-foreground text-xs">
        <span role="status" className="min-w-0 flex-1 truncate">
          {status}
        </span>
        {ended && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setGeneration((n) => n + 1)}
          >
            New shell
          </Button>
        )}
        <span className="hidden sm:inline">Closing hangs up the shell</span>
      </div>
      <div
        ref={container}
        role="region"
        aria-label="Managed computer terminal"
        className="min-h-0 flex-1 bg-background p-2 text-foreground"
      />
    </div>
  );
}
