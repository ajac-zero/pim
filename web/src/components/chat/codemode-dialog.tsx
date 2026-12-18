import { Dialog } from "radix-ui";
import { type ReactNode, useState } from "react";
import { terminalRuns } from "~/components/chat/terminal-dialog";
import { useI18n } from "~/components/i18n";
import {
  AlertCircle,
  Check,
  Copy,
  Loader2,
  Maximize2,
  Play,
  Terminal,
  X,
} from "~/components/icons";
import { Button } from "~/components/ui/button";
import type { NestedWorkStep, WorkStep } from "~/lib/pim-view";
import { cn } from "~/lib/utils";

/** How long a call took, at the precision a nested call's time is worth. */
function fmtMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
}

function CopyScriptButton({
  code,
  dark = false,
}: {
  code: string;
  dark?: boolean;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard?.writeText(code).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => {},
    );
  };
  return (
    <button
      type="button"
      onClick={copy}
      aria-label={t("codemodeCopyScript")}
      title={t("codemodeCopyScript")}
      className={cn(
        "shrink-0 rounded-full p-2",
        dark
          ? "text-[#8b949e] hover:bg-white/10 hover:text-white"
          : "text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
    >
      {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
      <span className="sr-only">{t("copy")}</span>
    </button>
  );
}

/** Whether the call stands: still going, failed, or done and how long it took. */
function StatusBadge({
  step,
  dark = false,
}: {
  step?: WorkStep;
  dark?: boolean;
}) {
  const { t } = useI18n();
  if (!step) return null;
  const running = step.ms === null;
  const tone = running
    ? dark
      ? "bg-[#f5c76e]/15 text-[#f5c76e]"
      : "bg-muted text-muted-foreground"
    : step.isError
      ? dark
        ? "bg-[#f07178]/15 text-[#f07178]"
        : "bg-destructive/15 text-destructive"
      : dark
        ? "bg-[#a6da95]/15 text-[#a6da95]"
        : "bg-success/15 text-success";
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-medium text-[11px]",
        tone,
      )}
    >
      {running ? (
        <Loader2 className="size-3 animate-spin" />
      ) : step.isError ? (
        <AlertCircle className="size-3" />
      ) : (
        <Check className="size-3" />
      )}
      {running
        ? t("running")
        : step.isError
          ? t("codemodeError")
          : `${t("completed")}${step.ms != null ? ` · ${fmtMs(step.ms)}` : ""}`}
    </span>
  );
}

const NESTED_DOT: Record<NestedWorkStep["status"], string> = {
  running: "bg-[#f5c76e] animate-pulse",
  ok: "bg-[#a6da95]",
  error: "bg-[#f07178]",
  cancelled: "bg-[#697098]",
};

/** What opening the chat's REPL from an inspector asks for: the REPL alone, or it with this call's script to run. */
export type CodemodeReplRequest = { code?: string; run?: boolean };

/** The script, the calls it made and what it printed, as a terminal shows them. */
function CodemodeBody({
  step,
  onOpenRepl,
  onRunInRepl,
}: {
  step?: WorkStep;
  /** Opens the chat's interactive REPL. */
  onOpenRepl?: () => void;
  /** Runs this call's script in the chat's REPL. */
  onRunInRepl?: (code: string) => void;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  if (!step) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <p className="text-[#8b949e]">{t("codemodeNotFound")}</p>
      </div>
    );
  }
  const running = step.ms === null;
  const runs = terminalRuns((step.output ?? "").replace(/\n$/, ""));
  const label =
    "mb-1.5 font-sans font-medium text-[11px] tracking-wide text-[#8b949e] uppercase";
  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3 font-mono text-[13px] leading-relaxed">
      <section>
        <div className="flex items-center justify-between">
          <h3 className={label}>{t("codemodeScript")}</h3>
          <div className="flex items-center gap-1">
            {onOpenRepl && (
              <button
                type="button"
                onClick={onOpenRepl}
                className="mb-1.5 flex items-center gap-1 rounded px-1.5 py-0.5 font-sans text-[11px] text-[#8b949e] hover:bg-white/10 hover:text-white"
              >
                <Terminal className="size-3" />
                {t("codemodeOpenRepl")}
              </button>
            )}
            {step.code && onRunInRepl && (
              <button
                type="button"
                onClick={() => onRunInRepl(step.code ?? "")}
                className="mb-1.5 flex items-center gap-1 rounded px-1.5 py-0.5 font-sans text-[11px] text-[#8b949e] hover:bg-white/10 hover:text-white"
              >
                <Play className="size-3" />
                {t("codemodeRunInRepl")}
              </button>
            )}
            {step.code && (
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(step.code ?? "").then(
                    () => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    },
                    () => {},
                  );
                }}
                className="mb-1.5 flex items-center gap-1 rounded px-1.5 py-0.5 font-sans text-[11px] text-[#8b949e] hover:bg-white/10 hover:text-white"
              >
                {copied ? (
                  <Check className="size-3" />
                ) : (
                  <Copy className="size-3" />
                )}
                {t("copy")}
              </button>
            )}
          </div>
        </div>
        {step.code ? (
          <pre className="max-h-80 overflow-auto whitespace-pre rounded-lg border border-white/10 bg-white/[0.03] p-3 text-[#d6deeb] selection:bg-[#264f78]">
            {step.code}
          </pre>
        ) : (
          <p className="text-[#8b949e]">{t("codemodeNoScript")}</p>
        )}
      </section>
      {step.nested && step.nested.length > 0 && (
        <section>
          <h3 className={label}>{t("codemodeCalls")}</h3>
          <ul className="space-y-1">
            {step.nested.map((call, index) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: a script's calls keep their order.
                key={index}
                className="flex flex-wrap items-center gap-2 rounded-md bg-white/[0.03] px-2.5 py-1.5"
              >
                <span
                  role="img"
                  aria-label={call.status}
                  title={call.status}
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    NESTED_DOT[call.status],
                  )}
                />
                <span className="text-[#d6deeb]">{call.tool}</span>
                {call.outpost && (
                  <span className="inline-flex items-center rounded bg-white/10 px-1.5 py-0.5 font-mono text-[11px] text-[#8b949e]">
                    {call.outpost}
                  </span>
                )}
                {call.ms !== undefined && (
                  <span className="text-[#697098] tabular-nums">
                    {fmtMs(call.ms)}
                  </span>
                )}
                {call.error && (
                  <span className="w-full text-[#f07178]">{call.error}</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      <section>
        <h3 className={label}>{t("shellOutput")}</h3>
        <pre
          className={cn(
            "whitespace-pre-wrap break-words rounded-lg border p-3 selection:bg-[#264f78]",
            step.isError
              ? "border-[#f07178]/30 bg-[#f07178]/10 text-[#f8c9cd]"
              : "border-white/10 bg-white/[0.03] text-[#c8d0e0]",
          )}
        >
          {running && runs.length === 0 && <span>{t("running")}… </span>}
          {runs.map((run, index) => (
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
          {running && (
            <span
              role="img"
              aria-label={t("running")}
              className="ml-px inline-block h-[1.1em] w-[0.6em] translate-y-[0.2em] animate-pulse bg-[#d6deeb]"
            />
          )}
        </pre>
      </section>
    </div>
  );
}

/**
 * One `codemode` call inspected: its script, its nested calls and its output.
 * As a dialog (`variant="dialog"`, inside `CodemodeDialog`) it wears the
 * terminal's dark header, with a button that promotes it into the canvas; in
 * the canvas (`variant="canvas"`) its header is the canvas's own, `tabs`
 * taking the title's place when several are open, like a file's. Either way
 * `step` is looked up live by the caller, so it updates as the script ends.
 */
export function CodemodeInspector({
  step,
  variant,
  tabs,
  onClose,
  onExpandInCanvas,
  onOpenRepl,
  onRunInRepl,
}: {
  step?: WorkStep;
  variant: "dialog" | "canvas";
  /** Canvas only: the open tabs, which take the place of this call's title. */
  tabs?: ReactNode;
  /** Canvas only: closes this call's tab. */
  onClose?: () => void;
  /** Dialog only: promotes the call into a canvas tab. */
  onExpandInCanvas?: () => void;
  /** Opens the chat's interactive REPL. */
  onOpenRepl?: () => void;
  /** Runs this call's script in the chat's REPL. */
  onRunInRepl?: (code: string) => void;
}) {
  const repl = {
    ...(onOpenRepl ? { onOpenRepl } : {}),
    ...(onRunInRepl ? { onRunInRepl } : {}),
  };
  const { t } = useI18n();
  const title = step?.text ?? t("codemode");
  if (variant === "dialog") {
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-[#0b0e14] text-[#d6deeb]">
        <header className="flex h-11 shrink-0 items-center gap-1.5 border-white/10 border-b bg-[#161b22] pr-1.5 pl-3">
          <span className="flex size-8 shrink-0 items-center justify-center text-[#8b949e]">
            <Terminal className="size-4" />
          </span>
          <Dialog.Title className="min-w-0 flex-1 truncate font-medium text-[15px] text-white">
            {title}
          </Dialog.Title>
          <StatusBadge step={step} dark />
          {step?.code && <CopyScriptButton code={step.code} dark />}
          {onExpandInCanvas && step?.callId && (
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
          <Dialog.Close className="rounded-full p-2 text-[#8b949e] hover:bg-white/10 hover:text-white">
            <X className="size-4" />
            <span className="sr-only">{t("close")}</span>
          </Dialog.Close>
        </header>
        <CodemodeBody step={step} {...repl} />
      </div>
    );
  }
  return (
    <main className="flex min-h-0 flex-1 flex-col">
      <header
        className={cn("flex items-center gap-2 border-b px-4", !tabs && "py-2")}
      >
        {tabs ?? (
          <h1 className="min-w-0 flex-1 truncate font-semibold">{title}</h1>
        )}
        <StatusBadge step={step} />
        {step?.code && <CopyScriptButton code={step.code} />}
        {onClose && (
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
      </header>
      <div className="flex min-h-0 flex-1 flex-col bg-[#0b0e14] text-[#d6deeb]">
        <CodemodeBody step={step} {...repl} />
      </div>
    </main>
  );
}

/** A `codemode` call over the page, as the terminal is: dark in light and dark mode alike. */
export function CodemodeDialog({
  step,
  open,
  onOpenChange,
  onOpenInCanvas,
  onOpenRepl,
}: {
  step?: WorkStep;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Promotes the call, by id, into a tab of the chat's canvas, closing the dialog. */
  onOpenInCanvas?: (callId: string) => void;
  /** Opens the chat's REPL in the canvas, closing the dialog; with `run`, this call's script runs there. */
  onOpenRepl?: (request: CodemodeReplRequest) => void;
}) {
  const expand = () => {
    if (!step?.callId || !onOpenInCanvas) return;
    onOpenChange(false);
    onOpenInCanvas(step.callId);
  };
  const openRepl = (request: CodemodeReplRequest) => {
    if (!onOpenRepl) return;
    onOpenChange(false);
    onOpenRepl(request);
  };
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/30 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-0 z-50 flex flex-col overflow-hidden bg-[#0b0e14] text-[#d6deeb] outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 sm:inset-auto sm:top-1/2 sm:left-1/2 sm:h-[min(calc(100dvh-4rem),48rem)] sm:w-[min(calc(100vw-4rem),64rem)] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl sm:border sm:border-white/10 sm:shadow-xl"
        >
          <CodemodeInspector
            variant="dialog"
            step={step}
            {...(onOpenInCanvas && step?.callId
              ? { onExpandInCanvas: expand }
              : {})}
            {...(onOpenRepl
              ? {
                  onOpenRepl: () => openRepl({}),
                  onRunInRepl: (code: string) => openRepl({ code, run: true }),
                }
              : {})}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
