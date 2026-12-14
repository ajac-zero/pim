import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { terminalRuns } from "~/components/chat/terminal-dialog";
import { useThreadScroll } from "~/components/chat/thread-scroll";
import { useI18n } from "~/components/i18n";
import {
  Check,
  ChevronRight,
  Clock,
  Copy,
  Loader2,
  X,
} from "~/components/icons";
import { Button } from "~/components/ui/button";
import { usePersistedFlag } from "~/lib/open-state";
import type {
  FunctionCallItem,
  FunctionCallOutputItem,
} from "~/lib/openresponses";
import { messageText } from "~/lib/openresponses";
import type { ApprovalStatus, TerminalCommand } from "~/lib/pim-api";
import { cn } from "~/lib/utils";

/** A single invocation, never a lookup by command text or a view of the session's history. */
export function ShellCall({
  call,
  result,
  at,
  command,
  approval,
}: {
  call: FunctionCallItem;
  result?: FunctionCallOutputItem & { at: number };
  at: number;
  command?: TerminalCommand;
  approval?: ApprovalStatus;
}) {
  const { t } = useI18n();
  const { stopScroll } = useThreadScroll();
  const id = useId();
  // Expanded state survives the row unmounting off-screen in the virtual thread.
  const [open, setOpen] = usePersistedFlag(`shell:${call.call_id}`);
  const [full, setFull] = usePersistedFlag(`shell-full:${call.call_id}`);
  const [now, setNow] = useState(Date.now);
  const waiting = approval === "pending";
  const running =
    !waiting &&
    approval !== "denied" &&
    !result &&
    (!command || command.endedAt === null);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  let args: { command?: string; cwd?: string } = {};
  try {
    args = JSON.parse(call.arguments);
  } catch {
    // A streamed call may not have finished its arguments yet.
  }
  const saved = result
    ? messageText({
        type: "message",
        role: "assistant",
        content: result.output,
      })
    : undefined;
  const exit = saved?.match(/^Exit code (-?\d+)/);
  let savedExit: number | undefined;
  if (saved?.startsWith("{")) {
    try {
      const parsed = JSON.parse(saved);
      if (typeof parsed.exitCode === "number") savedExit = parsed.exitCode;
    } catch {
      // Ordinary output is not a structured Pim CLI result.
    }
  }
  const exitCode = exit ? Number(exit[1]) : (savedExit ?? command?.exitCode);
  const failed =
    approval === "denied" ||
    result?.status === "incomplete" ||
    (exitCode != null && exitCode !== 0) ||
    command?.timedOut ||
    !!command?.signal ||
    saved?.startsWith("Stopped after ") ||
    saved?.startsWith("Ended by ");
  const status = waiting
    ? t("approvalRequested")
    : approval === "denied"
      ? t("denied")
      : running
        ? t("terminalRunning")
        : command?.timedOut
          ? t("terminalTimedOut")
          : command?.signal
            ? t("terminalSignal", { signal: command.signal })
            : exitCode != null && exitCode !== 0
              ? t("terminalExit", { code: String(exitCode) })
              : failed
                ? t("failed")
                : exitCode === 0
                  ? t("shellOk")
                  : t("done");
  // The saved tool result survives computer restarts and the live terminal's bounded history.
  const output = saved ?? command?.output ?? "";
  const plain = terminalRuns(output)
    .map((run) => run.text)
    .join("");
  const lines = plain.split("\n");
  const tail = lines.slice(-20).join("\n").slice(-4000);
  const long = tail.length < plain.length;
  const text = args.command ?? command?.command ?? "…";
  const cwd =
    command?.cwd ??
    saved?.match(/^Directory: (.+)$/m)?.[1] ??
    args.cwd ??
    "$PIM_WORKSPACE";
  const elapsed = Math.max(
    0,
    (command?.endedAt ?? result?.at ?? now) - (command?.startedAt ?? at),
  );
  const Marker = waiting ? Clock : running ? Loader2 : failed ? X : Check;
  return (
    <div className="min-w-0 text-[13px]" data-shell-call={call.call_id}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          // Inspecting a call must not scroll its header away as the chat grows.
          stopScroll();
          setOpen(!open);
        }}
        className="flex w-full min-w-0 items-center gap-2 rounded-xl px-2 py-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <ChevronRight className={cn("size-3 shrink-0", open && "rotate-90")} />
        <span
          className="min-w-0 flex-1 truncate text-left font-mono"
          title={text}
        >
          $ {text}
        </span>
        <Marker
          aria-hidden
          className={cn(
            "size-3.5 shrink-0",
            running && "animate-spin motion-reduce:animate-none",
            failed && "text-destructive",
            !waiting && !running && !failed && "text-success",
          )}
        />
        <span className="shrink-0">{status}</span>
        <span className="shrink-0 tabular-nums">
          {(elapsed / 1000).toFixed(1)}s
        </span>
      </button>
      {open && (
        <div id={id} className="mt-1 space-y-2 rounded-xl bg-muted p-3">
          <pre className="whitespace-pre-wrap break-words font-mono">
            {cwd} $ {text}
          </pre>
          <div className="flex items-center justify-between gap-2 text-muted-foreground">
            <span>{long && !full ? t("shellTail") : t("shellOutput")}</span>
            <span className="flex items-center gap-1">
              {long && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    stopScroll();
                    setFull(!full);
                  }}
                >
                  {t(full ? "shellShowTail" : "shellShowFull")}
                </Button>
              )}
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("copy")}
                title={t("copy")}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(plain);
                    toast.success(t("copied"));
                  } catch {
                    toast.error(t("shellCopyFailed"));
                  }
                }}
              >
                <Copy className="size-3.5" />
              </Button>
            </span>
          </div>
          <pre
            aria-live="off"
            className="max-h-96 overflow-auto whitespace-pre-wrap break-words font-mono text-foreground"
          >
            {(full ? plain : tail) || (running ? "…" : t("shellNoOutput"))}
          </pre>
          {command?.truncated && !result && (
            <p className="text-muted-foreground">{t("shellTruncated")}</p>
          )}
          <p className={failed ? "text-destructive" : "text-muted-foreground"}>
            {status}
            {!running && exitCode === 0
              ? ` · ${t("terminalExit", { code: "0" })}`
              : ""}
          </p>
        </div>
      )}
    </div>
  );
}
