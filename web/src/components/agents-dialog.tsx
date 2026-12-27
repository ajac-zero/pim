import { useQuery } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { Dialog } from "radix-ui";
import { useEffect, useRef } from "react";
import { AgentIcon } from "~/components/agent-icon";
import { AgentSettings, NewAgent } from "~/components/agent-settings";
import { useI18n } from "~/components/i18n";
import { ChevronLeft, Plus, X } from "~/components/icons";
import { Button } from "~/components/ui/button";
import { defaultAgent } from "~/lib/agents";
import type { Agent } from "~/lib/pim-api";
import { agentsQuery, sessionsQuery } from "~/lib/queries";
import { cn } from "~/lib/utils";

/**
 * Your agents, as a dialog over whatever is open, so changing one never
 * leaves the chat: the list down the side, the default agent first, and the
 * chosen agent's settings beside it. It shows the agent asked for
 * (`?dialog=agents&agent=<id>`, or `agent=new` to make one), or the open
 * chat's agent, or the default agent. On narrow screens the list and an
 * agent's settings take turns: the list until one is asked for, and until the
 * agents it shows have loaded, so loading and its failure are never hidden.
 */
export function AgentsDialog({
  open,
  agent: asked,
  onOpenChange,
}: {
  open: boolean;
  agent?: string;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { sessionId } = useParams({ strict: false }) as { sessionId?: string };
  const { data: agents, error, refetch } = useQuery(agentsQuery());
  const { data: sessions } = useQuery(sessionsQuery());
  const chatAgent = sessions?.find((session) => session.id === sessionId)?.agent
    ?.id;
  const making = asked === "new";
  const agent = making
    ? undefined
    : (agents?.find((choice) => choice.id === asked) ??
      agents?.find((choice) => choice.id === chatAgent) ??
      defaultAgent(agents));
  const choose = (id?: string) => {
    navigate({
      to: ".",
      search: (prev) => ({ ...prev, agent: id }),
      replace: true,
    });
  };
  // The settings narrow screens show in place of the list; making an agent doesn't wait for the others.
  const page = asked && (making || agent) ? asked : undefined;
  // Opened from the URL, it has no trigger of its own: closing gives the focus back to what had it.
  const opener = useRef<HTMLElement | null>(null);
  // Where the list and the settings take turns, the focus follows: to Back, which wider screens hide, and back to the agent left.
  const back = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLElement>(null);
  const left = useRef<string>(undefined);
  useEffect(() => {
    if (page) {
      left.current = page;
      back.current?.focus();
    } else if (left.current) {
      list.current
        ?.querySelector<HTMLElement>(
          `[data-agent="${CSS.escape(left.current)}"]`,
        )
        ?.focus();
      left.current = undefined;
    }
  }, [page]);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/30 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <Dialog.Content
          onOpenAutoFocus={() => {
            opener.current = document.activeElement as HTMLElement | null;
          }}
          onCloseAutoFocus={(event) => {
            if (!opener.current?.isConnected) return;
            event.preventDefault();
            opener.current.focus();
          }}
          aria-describedby={undefined}
          className="fixed inset-0 z-50 flex flex-col overflow-clip bg-background data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 sm:inset-auto sm:top-1/2 sm:left-1/2 sm:h-[min(760px,calc(100dvh-2rem))] sm:w-[calc(100%-2rem)] sm:max-w-5xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:flex-row sm:rounded-2xl sm:border sm:shadow-xl"
        >
          <nav
            ref={list}
            aria-label={t("agents")}
            className={cn(
              "flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto bg-sidebar p-3 scrollbar-thin sm:w-60 sm:flex-none",
              page && "max-sm:hidden",
            )}
          >
            <div className="flex items-center justify-between pt-1 pr-10 pb-3 pl-3 sm:pr-1">
              <Dialog.Title className="font-semibold text-xl">
                {t("agents")}
              </Dialog.Title>
              <button
                type="button"
                aria-label={t("newAgent")}
                title={t("newAgent")}
                data-agent="new"
                aria-current={making ? "page" : undefined}
                onClick={() => choose("new")}
                className={cn(
                  "rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground",
                  making && "bg-sidebar-accent text-foreground",
                )}
              >
                <Plus className="size-4.5" />
              </button>
            </div>
            {!agents ? (
              error ? (
                <div role="alert" className="space-y-2 px-3 text-sm">
                  <p>{t("loadFailed")}</p>
                  <p className="text-muted-foreground text-xs">
                    {error.message}
                  </p>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void refetch()}
                  >
                    {t("tryAgain")}
                  </Button>
                </div>
              ) : (
                <p role="status" className="px-3 text-muted-foreground text-sm">
                  {t("loading")}
                </p>
              )
            ) : agents.length === 0 ? (
              <p className="px-3 text-muted-foreground text-sm">
                {t("noAgents")}
              </p>
            ) : (
              agents.map((choice) => (
                <AgentChoice
                  key={choice.id}
                  agent={choice}
                  selected={agent?.id === choice.id}
                  onChoose={choose}
                />
              ))
            )}
          </nav>
          <div
            className={cn(
              "min-h-0 flex-1 overflow-y-auto px-6 py-6 scrollbar-thin sm:px-8",
              !page && "max-sm:hidden",
            )}
          >
            <Button
              ref={back}
              variant="ghost"
              size="sm"
              className="-mt-2 -ml-3 mb-3 text-muted-foreground sm:hidden"
              onClick={() => choose(undefined)}
            >
              <ChevronLeft /> {t("agents")}
            </Button>
            {making ? (
              <NewAgent onCreated={(created) => choose(created.id)} />
            ) : (
              agent && (
                // Keyed so another agent's settings start afresh.
                <AgentSettings
                  key={agent.id}
                  agent={agent}
                  onDeleted={() => choose(undefined)}
                />
              )
            )}
          </div>
          <Dialog.Close className="absolute top-4 right-4 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
            <X className="size-4" />
            <span className="sr-only">{t("close")}</span>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

const CHOICE_CLASS =
  "flex shrink-0 items-center gap-3 rounded-xl px-2 py-1.5 text-left text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent";
const SELECTED = "bg-sidebar-accent text-foreground";

/** An agent in the dialog's list, with its icon and name, and its role or description below. */
function AgentChoice({
  agent,
  selected,
  onChoose,
}: {
  agent: Agent;
  selected: boolean;
  onChoose: (id: string) => void;
}) {
  const meta =
    agent.role.toLowerCase() === agent.name.toLowerCase()
      ? agent.description
      : agent.role;
  return (
    <button
      type="button"
      data-agent={agent.id}
      aria-current={selected ? "page" : undefined}
      onClick={() => onChoose(agent.id)}
      className={cn(CHOICE_CLASS, selected && SELECTED)}
    >
      <AgentIcon
        agent={agent}
        tile
        className="size-8 shrink-0 rounded-[10px]"
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{agent.name}</span>
        {meta && (
          <span className="block truncate text-muted-foreground text-xs">
            {meta}
          </span>
        )}
      </span>
    </button>
  );
}
