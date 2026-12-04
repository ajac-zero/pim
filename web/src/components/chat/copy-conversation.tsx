import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useI18n } from "~/components/i18n";
import { Copy, Link2, Pin, PinOff } from "~/components/icons";
import { Button } from "~/components/ui/button";
import { defaultAgent } from "~/lib/agents";
import { usePimClient } from "~/lib/pim-client";
import { conversationMarkdown } from "~/lib/pim-view";
import { agentsQuery, sessionsQuery } from "~/lib/queries";
import { pinTab, unpinTab, useTabs } from "~/lib/tabs";
import { cn } from "~/lib/utils";

/** Copies every message in the open conversation, including those above the viewport. */
export function CopyConversation({ sessionId }: { sessionId: string }) {
  const { t } = useI18n();
  const state = usePimClient((state) => state);
  const { data: sessions } = useQuery(sessionsQuery());
  const { data: agents } = useQuery(agentsQuery());
  const session = sessions?.find((session) => session.id === sessionId);
  const agent = session?.visit
    ? `@${session.visit.username}`
    : (session?.agent?.name ?? defaultAgent(agents)?.name);
  const label = t("copyConversation");
  return (
    <Button
      variant="ghost"
      size="icon"
      className="shrink-0 self-center"
      aria-label={label}
      title={label}
      disabled={
        state.session !== sessionId ||
        !state.synced ||
        state.view.running ||
        state.pending.length > 0 ||
        state.view.entries.length === 0 ||
        !agent
      }
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(
            conversationMarkdown(state.view.entries, agent ?? "Pim"),
          );
          toast.success(t("copied"));
        } catch {
          toast.error(t("couldNotCopyConversation"));
        }
      }}
    >
      <Copy className="size-4.5" />
    </Button>
  );
}

/** Copies the chat's id, which an agent can read the chat by (the `read_chat` tool), to hand off to a new chat. */
export function CopyChatId({
  sessionId,
  className,
}: {
  sessionId: string;
  className?: string;
}) {
  const { t } = useI18n();
  const label = t("copyChatId");
  return (
    <Button
      variant="ghost"
      size="icon"
      className={cn("shrink-0 self-center", className)}
      aria-label={label}
      title={label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(sessionId);
          toast.success(t("copied"));
        } catch {
          toast.error(t("couldNotCopyChatId"));
        }
      }}
    >
      <Link2 className="size-4.5" />
    </Button>
  );
}

/** Pins the chat as a tab above the header, or unpins it. Tabs show only on wider screens. */
export function PinChat({ sessionId }: { sessionId: string }) {
  const { t } = useI18n();
  const pinned = useTabs().some((tab) => tab.session === sessionId);
  const label = pinned ? t("unpinChat") : t("pinChat");
  return (
    <Button
      variant="ghost"
      size="icon"
      className="shrink-0 self-center max-md:hidden"
      aria-label={label}
      title={label}
      onClick={() => (pinned ? unpinTab(sessionId) : pinTab(sessionId))}
    >
      {pinned ? <PinOff className="size-4.5" /> : <Pin className="size-4.5" />}
    </Button>
  );
}
