import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  usePendingApprovals,
  useSummaryOpen,
} from "~/components/chat/activity-toggle";
import { BoxSection } from "~/components/chat/box-section";
import { ChatLinkMenu } from "~/components/chat/chat-link";
import { CompactChat } from "~/components/chat/compact-chat";
import { ContextMeter } from "~/components/chat/context-meter";
import {
  CopyChatId,
  CopyConversation,
  PinChat,
} from "~/components/chat/copy-conversation";
import { ApprovalBlock } from "~/components/chat/items";
import { Markdown } from "~/components/chat/markdown-lazy";
import { SessionCostMenu } from "~/components/chat/session-cost";
import { TerminalDialog, useTerminal } from "~/components/chat/terminal-dialog";
import { useI18n } from "~/components/i18n";
import {
  Activity,
  AlertCircle,
  FileText,
  Loader2,
  Terminal,
} from "~/components/icons";
import { ChatRunActivity } from "~/components/run-activity";
import { Button } from "~/components/ui/button";
import { pim } from "~/lib/pim-api";

/** The chat's action icons: copying the conversation or its id, pinning it, its public link, compacting it, how full its context is, and what it has cost. */
export function ChatActionIcons({
  sessionId,
  className,
}: {
  sessionId: string;
  className?: string;
}) {
  return (
    <span className={className}>
      <CopyConversation sessionId={sessionId} />
      <PinChat sessionId={sessionId} />
      <CopyChatId sessionId={sessionId} />
      <ChatLinkMenu sessionId={sessionId} />
      <CompactChat sessionId={sessionId} />
      <ContextMeter sessionId={sessionId} />
      <SessionCostMenu sessionId={sessionId} />
    </span>
  );
}

/**
 * The chat's options, in a popup floating over its top right corner: opening
 * the terminal, what the agent is doing now, and a quick summary of it and its
 * next steps, from the utility model. On narrow screens it also holds the chat's
 * action icons (`ChatActionIcons`), which the header shows from `sm:` up. Approvals the chat
 * is waiting on come first, and open the box even when it's closed. Nothing is
 * written until the summary dropdown is open. While open, it asks again only
 * when the chat has settled with new entries (`entries`),
 * and Pim writes a new summary only if something more was said.
 */
export function ActivityBox({
  sessionId,
  entries,
  settled,
}: {
  sessionId: string;
  entries: number;
  settled: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useSummaryOpen();
  const box = useRef<HTMLElement>(null);
  const approvals = usePendingApprovals(sessionId);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const terminal = useTerminal(sessionId, !settled, open || terminalOpen);
  const summary = useQuery({
    queryKey: ["summary", sessionId, entries],
    queryFn: () => pim.summary(sessionId),
    enabled: open && summaryOpen && settled && entries > 0,
    staleTime: Number.POSITIVE_INFINITY,
    placeholderData: keepPreviousData,
    retry: false,
  });
  // A press outside the popup closes it. The header button toggles it itself, and
  // the menus the popup opens render outside it, so they count as inside.
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        !box.current?.contains(target) &&
        !target.closest(
          "[data-activity-toggle], [role=menu], [role=dialog], [data-radix-popper-content-wrapper]",
        )
      )
        setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open, setOpen]);
  if (!open && approvals.length === 0) return null;

  return (
    <aside
      ref={box}
      className="absolute top-2 right-(--scrollbar) z-30 flex max-h-[calc(100%-1rem)] w-80 max-w-[calc(100%-1.5rem)] flex-col pr-3 md:pr-0"
    >
      <div className="fade-in-0 min-h-0 animate-in overflow-y-auto rounded-[18px] border bg-popover text-popover-foreground shadow-[0_8px_30px_-6px_rgb(0_0_0/0.18)] duration-150">
        {approvals.length > 0 && (
          <section className="space-y-2 border-b p-3">
            <h2 className="px-1 text-[13px] text-muted-foreground">
              {t("waitingForYou")}
            </h2>
            {approvals.map((approval) => (
              <ApprovalBlock key={approval.id} approval={approval} />
            ))}
          </section>
        )}
        {open && (
          <>
            {/* From sm: up the icons live in the chat's header; the box keeps them only on narrow screens. */}
            <div className="flex items-center justify-end border-b px-2 py-1.5 sm:hidden">
              <ChatActionIcons sessionId={sessionId} className="flex gap-0.5" />
            </div>
            <Button
              variant="ghost"
              className="m-2 justify-start gap-2"
              onClick={() => setTerminalOpen(true)}
            >
              <Terminal className="size-4" />
              {t("openTerminal")}
            </Button>
            {/* The section's content mounts only while it's open, so the chat's activity is fetched only then. */}
            <BoxSection
              open={activityOpen}
              onOpenChange={setActivityOpen}
              label={
                <>
                  <Activity />
                  {t("activitySection")}
                </>
              }
            >
              <ChatRunActivity key={sessionId} chat={sessionId} />
            </BoxSection>
            <BoxSection
              open={summaryOpen}
              onOpenChange={setSummaryOpen}
              label={
                <>
                  <FileText />
                  {t("summary")}
                  {summary.isFetching && summary.data !== undefined && (
                    <Loader2
                      className="size-3 animate-spin"
                      aria-label={t("summarizing")}
                    />
                  )}
                </>
              }
            >
              {entries === 0 || summary.data === null ? (
                <p className="text-muted-foreground">
                  {t("nothingToSummarize")}
                </p>
              ) : summary.data !== undefined ? (
                <Markdown
                  text={summary.data}
                  untrusted
                  className="text-sm leading-relaxed [&_h1]:text-sm [&_h2]:text-sm [&_h3]:text-sm"
                />
              ) : summary.error ? (
                <p className="flex items-start gap-2 text-destructive">
                  <AlertCircle className="mt-0.5 size-4 shrink-0" />
                  {summary.error.message}
                </p>
              ) : (
                <p className="flex items-center gap-2 text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  {t("summarizing")}
                </p>
              )}
            </BoxSection>
          </>
        )}
      </div>
      <TerminalDialog
        commands={terminal.commands}
        open={terminalOpen}
        onOpenChange={setTerminalOpen}
      />
    </aside>
  );
}
