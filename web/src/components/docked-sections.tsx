import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useId } from "react";
import { AppIcon } from "~/components/app-icon";
import { ComputerTerminal } from "~/components/computer-terminal";
import { type TranslationKey, useI18n } from "~/components/i18n";
import { Maximize2, X } from "~/components/icons";
import {
  iconButtonClass,
  SectionToggle,
  Tip,
} from "~/components/sidebar-panels";
import { DROP_HIGHLIGHT } from "~/lib/drag-drop";
import { appDirectoryQuery, appsQuery, computerQuery } from "~/lib/queries";
import {
  type DockableSection,
  sectionDragHandle,
  undockSection,
  useSectionDrop,
  useSectionOpen,
} from "~/lib/sidebar-sections";
import { cn } from "~/lib/utils";

/**
 * A section of the sidebar that is also a dialog over the page: its title,
 * which hides and shows what is in it, a button that opens the dialog, and a
 * button that takes the section out of the sidebar again. Its title is the
 * handle to drag it by, to another place in the sidebar or onto the footer to
 * undock it. What is in it stays mounted while it is collapsed, hidden, so a
 * running terminal is not ended by collapsing it.
 */
function DockedSection({
  section,
  dialog,
  title,
  children,
}: {
  section: DockableSection;
  dialog: "apps" | "terminal";
  title: string;
  /** What fills the section: it gets the id its title controls and whether it shows, and hides itself when it doesn't. */
  children: (list: { id: string; expanded: boolean }) => ReactNode;
}) {
  const { t } = useI18n();
  const listId = useId();
  const expanded = useSectionOpen(section);
  const drop = useSectionDrop(section);
  return (
    <section
      aria-label={title}
      className={cn(
        "flex min-h-0 flex-1 flex-col",
        drop.over && DROP_HIGHLIGHT,
      )}
      {...drop.props}
    >
      <div
        className="flex shrink-0 items-center justify-between py-1 pr-3 pl-5"
        {...sectionDragHandle(section)}
      >
        <SectionToggle
          section={section}
          title={title}
          expanded={expanded}
          controls={listId}
          attention={null}
        />
        <div className="flex items-center gap-0.5">
          <Tip label={t("openSection", { name: title })} side="bottom">
            <Link
              to="."
              search={(prev) => ({
                ...prev,
                dialog,
                tab: undefined,
                agent: undefined,
              })}
              className={iconButtonClass("size-7")}
              aria-label={t("openSection", { name: title })}
            >
              <Maximize2 className="size-3.5" />
            </Link>
          </Tip>
          <Tip label={t("undockSection", { name: title })} side="bottom">
            <button
              type="button"
              className={iconButtonClass("size-7")}
              aria-label={t("undockSection", { name: title })}
              onClick={() => undockSection(section)}
            >
              <X className="size-3.5" />
            </button>
          </Tip>
        </div>
      </div>
      {children({ id: listId, expanded })}
    </section>
  );
}

/** What a connector's connection is up to, as the dot beside its name shows it. */
function stateOf(state: string): { label: TranslationKey; dot: string } {
  return state === "ready"
    ? { label: "appReady", dot: "bg-success" }
    : state === "authenticating"
      ? { label: "appNeedsSignIn", dot: "bg-primary" }
      : state === "failed"
        ? { label: "appFailed", dot: "bg-destructive" }
        : { label: "appConnecting", dot: "bg-muted-foreground/50" };
}

/**
 * The connectors you have connected, one row each with its logo and a dot for
 * whether it is ready, waits for you to sign in or failed; a row opens the
 * Connectors dialog, where you manage them.
 */
export function ConnectorsSection() {
  const { t } = useI18n();
  const { data: connections } = useQuery(appsQuery());
  const { data: directory } = useQuery(appDirectoryQuery());
  return (
    <DockedSection
      section="connectors"
      dialog="apps"
      title={t("connectedApps")}
    >
      {({ id, expanded }) => (
        <div
          id={id}
          hidden={!expanded}
          className="min-h-0 flex-1 overflow-y-auto px-3 py-1 scrollbar-thin"
        >
          {connections && connections.length === 0 ? (
            <p className="px-2 py-3 text-center text-muted-foreground text-sm">
              {t("noConnectorsConnected")}
            </p>
          ) : (
            <ul className="space-y-px">
              {(connections ?? []).map((connection) => {
                const state = stateOf(connection.state);
                const icon = directory?.find(
                  (app) => app.ref === connection.app,
                )?.icon;
                return (
                  <li key={connection.id}>
                    <Link
                      to="."
                      search={(prev) => ({
                        ...prev,
                        dialog: "apps",
                        tab: undefined,
                        agent: undefined,
                      })}
                      title={connection.error ?? undefined}
                      className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-sidebar-accent"
                    >
                      <AppIcon
                        name={connection.name}
                        icon={icon}
                        className="size-5 text-[11px]"
                      />
                      <span className="min-w-0 flex-1 truncate">
                        {connection.name}
                      </span>
                      <span
                        role="img"
                        aria-label={t(state.label)}
                        title={t(state.label)}
                        className={cn(
                          "size-2 shrink-0 rounded-full",
                          state.dot,
                        )}
                      />
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </DockedSection>
  );
}

/**
 * The terminal on your computer, in the sidebar. Collapsing it or moving it
 * only hides it, so the shell goes on; while the computer is offline it says
 * so in place of a terminal that could not connect.
 */
export function TerminalSection() {
  const { t } = useI18n();
  const { data: computer } = useQuery(computerQuery());
  const online = computer?.state === "online";
  return (
    <DockedSection section="terminal" dialog="terminal" title={t("terminal")}>
      {({ id, expanded }) =>
        online ? (
          <div
            id={id}
            hidden={!expanded}
            className="relative min-h-0 flex-1 basis-56"
          >
            <div className="absolute inset-x-3 top-0 bottom-2 overflow-hidden rounded-md border bg-background">
              <ComputerTerminal />
            </div>
          </div>
        ) : (
          <p
            id={id}
            hidden={!expanded}
            className="px-5 py-3 text-muted-foreground text-sm"
          >
            {t("terminalOffline")}
          </p>
        )
      }
    </DockedSection>
  );
}
