import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { terminalRuns } from "~/components/chat/terminal-dialog";
import { useI18n } from "~/components/i18n";
import {
  AlertCircle,
  Check,
  Loader2,
  Maximize2,
  Play,
  RotateCcw,
  Terminal,
  X,
} from "~/components/icons";
import { Button } from "~/components/ui/button";
import {
  ApiError,
  type ChatReplEvalResult,
  evalChatRepl,
  getChatRepl,
  resetChatRepl,
} from "~/lib/pim-api";
import { cn } from "~/lib/utils";

/** How long a turn took, at the precision a nested call's time is worth. */
function fmtMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
}

/** A return value as a terminal prints it: text as itself, anything else as JSON. */
function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Text with its ANSI colors, as the terminal dialog and the inspector show output. */
function AnsiText({ text }: { text: string }) {
  return (
    <>
      {terminalRuns(text).map((run, index) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: runs are only ever replaced whole.
          key={index}
          style={run.color ? { color: run.color } : undefined}
          className={
            run.bold ? "font-bold" : run.dim ? "opacity-60" : undefined
          }
        >
          {run.text}
        </span>
      ))}
    </>
  );
}

type ReplTurn = { code: string; result?: ChatReplEvalResult; error?: string };

/**
 * A chat's interactive codemode REPL: a persistent sandboxd session for the chat, driven from
 * a terminal carved in the codemode inspector's dark chrome. Earlier turns' definitions stay
 * in scope; the server restores the session after sandboxd evicts it, and says so in the
 * turn's `restored` flag, which the status pill wears until the next turn.
 */
export function CodemodeRepl({
  sessionId,
  variant = "canvas",
  tabs,
  onClose,
  onExpandInCanvas,
  initialCode,
  runNonce,
}: {
  sessionId: string;
  /** As a dialog (`variant="dialog"`) it wears the terminal's dark header, with a button that
   * promotes it into the canvas; in the canvas its header is the canvas's own, `tabs` taking
   * the title's place when several are open, like a file's. */
  variant?: "dialog" | "canvas";
  /** Canvas only: the open tabs, which take the place of the REPL's title. */
  tabs?: ReactNode;
  /** Canvas only: closes the REPL's tab. */
  onClose?: () => void;
  /** Dialog only: promotes the REPL into a canvas tab. */
  onExpandInCanvas?: () => void;
  /** A script to run in the REPL (from the inspector's "Run in REPL"), with `runNonce` saying which run it is. */
  initialCode?: string;
  runNonce?: number;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const info = useQuery({
    queryKey: ["chat-repl", sessionId],
    queryFn: () => getChatRepl(sessionId),
  });
  const [turns, setTurns] = useState<ReplTurn[]>([]);
  const [input, setInput] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [running, setRunning] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [evalUnavailable, setEvalUnavailable] = useState(false);
  const runningRef = useRef(false);
  const draftRef = useRef("");
  const scroller = useRef<HTMLDivElement | null>(null);
  const following = useRef(true);

  const unavailable = evalUnavailable || info.data?.available === false;
  const last = turns.at(-1)?.result;
  const turnCount = last?.turns ?? info.data?.session?.turns ?? turns.length;

  const run = useCallback(
    async (code: string) => {
      if (runningRef.current || code.trim() === "") return;
      runningRef.current = true;
      setRunning(true);
      try {
        const result = await evalChatRepl(sessionId, { code });
        setTurns((value) => [...value, { code, result }]);
        setHistory((value) => [...value, code]);
        setInput((value) => (value === code ? "" : value));
        setHistoryIndex(null);
      } catch (error) {
        if (error instanceof ApiError && error.status === 501) {
          setEvalUnavailable(true);
        }
        setTurns((value) => [
          ...value,
          {
            code,
            error: error instanceof Error ? error.message : String(error),
          },
        ]);
        setHistory((value) => [...value, code]);
        setInput((value) => (value === code ? "" : value));
        setHistoryIndex(null);
      } finally {
        runningRef.current = false;
        setRunning(false);
        void queryClient.invalidateQueries({
          queryKey: ["chat-repl", sessionId],
        });
      }
    },
    [sessionId, queryClient],
  );

  // A script handed over by "Run in REPL" runs once, when its nonce changes.
  const handledNonce = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (runNonce === undefined || handledNonce.current === runNonce) return;
    if (!initialCode || info.data?.available === false) return;
    handledNonce.current = runNonce;
    setInput(initialCode);
    void run(initialCode);
  }, [runNonce, initialCode, info.data, run]);

  // New output scrolls into view unless the person scrolled up.
  // biome-ignore lint/correctness/useExhaustiveDependencies: any turn can print.
  useEffect(() => {
    const view = scroller.current;
    if (view && following.current) view.scrollTop = view.scrollHeight;
  }, [turns, running, info.data]);

  const reset = async () => {
    if (resetting || runningRef.current) return;
    setResetting(true);
    try {
      await resetChatRepl(sessionId);
      setTurns([]);
      setHistoryIndex(null);
      void queryClient.invalidateQueries({
        queryKey: ["chat-repl", sessionId],
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setResetting(false);
    }
  };

  const stepHistory = (direction: -1 | 1) => {
    if (history.length === 0) return;
    if (direction < 0) {
      if (historyIndex === null) draftRef.current = input;
      const next =
        historyIndex === null
          ? history.length - 1
          : Math.max(0, historyIndex - 1);
      setHistoryIndex(next);
      setInput(history[next] ?? input);
      return;
    }
    if (historyIndex === null) return;
    const next = historyIndex + 1;
    if (next >= history.length) {
      setHistoryIndex(null);
      setInput(draftRef.current);
    } else {
      setHistoryIndex(next);
      setInput(history[next] ?? input);
    }
  };

  const dark = variant === "dialog";
  const headerControls = (
    <>
      <span
        className={cn(
          "flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-medium text-[11px]",
          unavailable
            ? dark
              ? "bg-[#f07178]/15 text-[#f07178]"
              : "bg-destructive/15 text-destructive"
            : running
              ? dark
                ? "bg-[#f5c76e]/15 text-[#f5c76e]"
                : "bg-muted text-muted-foreground"
              : last?.restored
                ? dark
                  ? "bg-[#82aaff]/15 text-[#82aaff]"
                  : "bg-blue-500/15 text-blue-700"
                : dark
                  ? "bg-[#a6da95]/15 text-[#a6da95]"
                  : "bg-success/15 text-success",
        )}
      >
        {running ? (
          <Loader2 className="size-3 animate-spin" />
        ) : unavailable ? (
          <AlertCircle className="size-3" />
        ) : (
          <Check className="size-3" />
        )}
        {unavailable
          ? t("codemodeReplUnavailable")
          : running
            ? t("codemodeReplRunning")
            : last?.restored
              ? t("codemodeReplRestored")
              : t("codemodeReplReady")}
      </span>
      <span
        className={cn(
          "shrink-0 rounded-full px-2 py-0.5 font-medium text-[11px] tabular-nums",
          dark
            ? "bg-white/10 text-[#8b949e]"
            : "bg-muted text-muted-foreground",
        )}
      >
        {turnCount}{" "}
        {turnCount === 1 ? t("codemodeReplTurn") : t("codemodeReplTurns")}
      </span>
      <button
        type="button"
        onClick={() => void reset()}
        disabled={resetting || running || unavailable}
        aria-label={t("codemodeReplReset")}
        title={t("codemodeReplReset")}
        className={cn(
          "flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[12px] disabled:opacity-40",
          dark
            ? "text-[#8b949e] hover:bg-white/10 hover:text-white"
            : "text-muted-foreground hover:bg-muted hover:text-foreground",
        )}
      >
        <RotateCcw className="size-3.5" />
        {t("codemodeReplReset")}
      </button>
      {variant === "dialog" && onExpandInCanvas && (
        <button
          type="button"
          onClick={onExpandInCanvas}
          aria-label={t("codemodeOpenInCanvas")}
          title={t("codemodeOpenInCanvas")}
          className="rounded-full p-2 text-[#8b949e] hover:bg-white/10 hover:text-white"
        >
          <Maximize2 className="size-4" />
        </button>
      )}
      {variant === "dialog" && onClose && (
        <button
          type="button"
          onClick={onClose}
          aria-label={t("close")}
          title={t("close")}
          className="rounded-full p-2 text-[#8b949e] hover:bg-white/10 hover:text-white"
        >
          <X className="size-4" />
          <span className="sr-only">{t("close")}</span>
        </button>
      )}
      {variant === "canvas" && onClose && (
        <Button
          size="icon"
          variant="ghost"
          className="size-8 shrink-0"
          aria-label={t("close")}
          title={t("close")}
          onClick={onClose}
        >
          <X className="size-4" />
        </Button>
      )}
    </>
  );

  const body = (
    <div className="flex min-h-0 flex-1 flex-col bg-[#0b0e14] text-[#d6deeb]">
      <div
        ref={(view) => {
          scroller.current = view;
          if (view) view.scrollTop = view.scrollHeight;
        }}
        onScroll={(event) => {
          const view = event.currentTarget;
          following.current =
            view.scrollHeight - view.scrollTop - view.clientHeight < 24;
        }}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3 font-mono text-[13px] leading-relaxed selection:bg-[#264f78]"
      >
        {info.isPending && (
          <p className="flex items-center gap-2 text-[#8b949e]">
            <Loader2 className="size-4 animate-spin" />
            <span className="sr-only">{t("loading")}</span>
          </p>
        )}
        {unavailable && (
          <div className="flex items-start gap-2 rounded-lg border border-[#f07178]/30 bg-[#f07178]/10 px-3 py-2 text-[#f8c9cd]">
            <AlertCircle className="mt-0.5 size-4 shrink-0" />
            <p>{t("codemodeReplUnavailableDetail")}</p>
          </div>
        )}
        {turns.map((turn, index) => (
          <TurnBlock
            // biome-ignore lint/suspicious/noArrayIndexKey: turns are only ever appended.
            key={index}
            turn={turn}
          />
        ))}
        {running && turns.at(-1)?.result === undefined && (
          <span
            role="img"
            aria-label={t("codemodeReplRunning")}
            className="inline-block h-[1.1em] w-[0.6em] translate-y-[0.2em] animate-pulse bg-[#d6deeb]"
          />
        )}
      </div>
      <div className="flex shrink-0 items-end gap-2 border-white/10 border-t px-3 py-2">
        <span className="select-none pb-1.5 font-mono text-[#82aaff]">
          {">"}
        </span>
        <textarea
          aria-label={t("codemodeRepl")}
          value={input}
          disabled={unavailable}
          rows={2}
          placeholder={t("codemodeReplPlaceholder")}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void run(input);
              return;
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void run(input);
              return;
            }
            if (event.key === "ArrowUp") {
              const caret = event.currentTarget.selectionStart ?? input.length;
              if (!input.slice(0, caret).includes("\n")) {
                event.preventDefault();
                stepHistory(-1);
              }
              return;
            }
            if (event.key === "ArrowDown") {
              const caret = event.currentTarget.selectionStart ?? 0;
              if (!input.slice(caret).includes("\n")) {
                event.preventDefault();
                stepHistory(1);
              }
            }
          }}
          className="min-h-0 flex-1 resize-none bg-transparent px-1 py-1 font-mono text-[13px] leading-relaxed text-white outline-none placeholder:text-[#697098] disabled:opacity-40"
        />
        <button
          type="button"
          onClick={() => void run(input)}
          disabled={running || unavailable || input.trim() === ""}
          className="flex shrink-0 items-center gap-1.5 rounded-md bg-white/10 px-3 py-1.5 font-medium text-[13px] text-white hover:bg-white/20 disabled:opacity-40"
        >
          {running ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Play className="size-3.5" />
          )}
          {t("codemodeReplRun")}
        </button>
      </div>
    </div>
  );

  if (variant === "dialog") {
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-[#0b0e14] text-[#d6deeb]">
        <header className="flex h-11 shrink-0 items-center gap-1.5 border-white/10 border-b bg-[#161b22] pr-1.5 pl-3">
          <span className="flex size-8 shrink-0 items-center justify-center text-[#8b949e]">
            <Terminal className="size-4" />
          </span>
          <span className="min-w-0 flex-1 truncate font-medium text-[15px] text-white">
            {t("codemodeRepl")}
          </span>
          {headerControls}
        </header>
        {body}
      </div>
    );
  }
  return (
    <main className="flex min-h-0 flex-1 flex-col">
      <header
        className={cn("flex items-center gap-2 border-b px-4", !tabs && "py-2")}
      >
        {tabs ?? (
          <h1 className="min-w-0 flex-1 truncate font-semibold">
            {t("codemodeRepl")}
          </h1>
        )}
        {headerControls}
      </header>
      {body}
    </main>
  );
}

/** One evaluated turn: what was typed, what it printed and returned, how it ended, and any word that its session had been reset underneath it. */
function TurnBlock({ turn }: { turn: ReplTurn }) {
  const result = turn.result;
  const outputs = result?.outputs ?? [];
  const lines = outputs.length
    ? outputs.flatMap((item) => (item.kind === "image" ? [] : [item.text]))
    : (result?.logs ?? []);
  const images = outputs.filter((item) => item.kind === "image");
  const value =
    result?.ok && result.value !== undefined && result.value !== null
      ? formatValue(result.value)
      : undefined;
  const failure = result?.error?.message ?? turn.error;
  return (
    <div className="space-y-1.5">
      {result?.notice && (
        <p className="rounded-lg border border-[#f5c76e]/30 bg-[#f5c76e]/10 px-3 py-2 text-[#f5c76e]">
          {result.notice}
        </p>
      )}
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">
          <span className="select-none text-[#82aaff]">{"> "}</span>
          <span className="text-white">{turn.code}</span>
        </p>
        {result && (
          <span className="shrink-0 rounded-full bg-white/10 px-2 py-0.5 font-sans text-[11px] text-[#8b949e] tabular-nums">
            {fmtMs(result.durationMs)}
          </span>
        )}
      </div>
      {lines.length > 0 && lines.join("").trim() !== "" && (
        <pre className="whitespace-pre-wrap break-words text-[#c8d0e0]">
          <AnsiText text={lines.join("\n")} />
        </pre>
      )}
      {images.map((image) =>
        image.kind === "image" ? (
          <img
            key={image.data.slice(0, 32)}
            alt=""
            src={`data:${image.mimeType};base64,${image.data}`}
            className="max-h-64 rounded-lg border border-white/10"
          />
        ) : null,
      )}
      {value !== undefined && (
        <pre className="whitespace-pre-wrap break-words text-[#d6deeb]">
          <AnsiText text={value} />
        </pre>
      )}
      {failure && (
        <pre className="whitespace-pre-wrap break-words rounded-lg border border-[#f07178]/30 bg-[#f07178]/10 px-3 py-2 text-[#f8c9cd]">
          <AnsiText text={failure} />
        </pre>
      )}
    </div>
  );
}
