import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { AgentIcon } from "~/components/agent-icon";
import { ApprovalBlock } from "~/components/chat/items";
import { useI18n } from "~/components/i18n";
import { AtSign, CalendarClock } from "~/components/icons";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/components/ui/tooltip";
import type { PimNotification } from "~/lib/pim-api";
import { approvalsQuery } from "~/lib/queries";
import { cn } from "~/lib/utils";

export const SIDEBAR_TOOLTIP_CLASS =
  "rounded-md border border-sidebar-border bg-sidebar px-2.5 py-1.5 font-normal text-xs text-sidebar-foreground shadow-md";

/** An icon button of the sidebar, with the muted fill while it's on. */
export function iconButtonClass(size: string, on = false) {
  return cn(
    "relative flex shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground",
    on && "bg-sidebar-accent text-foreground",
    size,
  );
}

/** A control's label, as a tooltip. */
export function Tip({
  label,
  side,
  children,
}: {
  label: ReactNode;
  side: "top" | "bottom";
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent
        side={side}
        sideOffset={6}
        showArrow={false}
        className={cn(SIDEBAR_TOOLTIP_CLASS, "flex items-center gap-2")}
      >
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Calls your bots' guests asked to make with tools you approve first. They
 * wait above the chats that need you, in any Pim.
 */
export function BotRequests() {
  const { t } = useI18n();
  const { data: approvals } = useQuery(approvalsQuery());
  const requests = (approvals ?? []).filter(
    (approval) =>
      approval.status === "pending" && approval.requestedBy?.bot !== undefined,
  );
  if (requests.length === 0) return null;
  return (
    <section aria-label={t("waitingForYou")} className="space-y-2 pb-3">
      <h3 className="px-2 text-muted-foreground text-xs">
        {t("waitingForYou")}
      </h3>
      {requests.map((approval) => (
        <ApprovalBlock key={approval.id} approval={approval} />
      ))}
    </section>
  );
}

/** A notification's agent tile, or Pim's mark, with a small badge for what kind it is. */
export function NotificationIcon({
  notification,
  className,
}: {
  notification: PimNotification;
  className?: string;
}) {
  const Badge =
    notification.kind === "mention"
      ? AtSign
      : notification.kind === "scheduled"
        ? CalendarClock
        : null;
  return (
    <span className="relative shrink-0">
      {notification.agent ? (
        <AgentIcon agent={notification.agent} tile className={className} />
      ) : (
        <img
          src="/icon-192.png"
          alt=""
          className={cn("shrink-0 rounded-lg", className)}
        />
      )}
      {Badge && (
        <span className="-bottom-1 -right-1 absolute flex size-4 items-center justify-center rounded-full bg-link text-background ring-2 ring-background">
          <Badge className="size-2.5" />
        </span>
      )}
    </span>
  );
}
