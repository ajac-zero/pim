import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Link,
  useNavigate,
  useParams,
  useSearch,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { AgentIcon, TemporaryAgentIcon } from "~/components/agent-icon";
import { ChatTags } from "~/components/chat-tags";
import { useCodingApi } from "~/components/coding";
import {
  CodingSubthreadRow,
  subthreadTitle,
  useCodingByChat,
} from "~/components/coding-subthread-row";
import {
  ConnectorsSection,
  TerminalSection,
} from "~/components/docked-sections";
import { useI18n } from "~/components/i18n";
import {
  AlertCircle,
  Bell,
  Blocks,
  ChatNew,
  Check,
  ChevronDown,
  Clock,
  Contact,
  CornerDownRight,
  History,
  Loader2,
  Monitor,
  MoreHorizontal,
  Package,
  PanelLeft,
  Pencil,
  Pin,
  PinOff,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  Tag,
  Terminal,
  Trash2,
  X,
} from "~/components/icons";
import { ProfileMenu } from "~/components/profile-popover";
import { Shortcut } from "~/components/shortcut";
import {
  BotRequests,
  iconButtonClass,
  SectionToggle,
  Tip,
} from "~/components/sidebar-panels";
import { SidebarSplit, type SplitSection } from "~/components/sidebar-split";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Input } from "~/components/ui/input";
import { TooltipProvider } from "~/components/ui/tooltip";
import { agentOfChat } from "~/lib/agents";
import {
  attentionChats,
  flatChats,
  groupByAge,
  isInactive,
  nestChats,
} from "~/lib/chat-list";
import { type CodingThreadSummary, codingThreadsQuery } from "~/lib/coding";
import { DROP_HIGHLIGHT } from "~/lib/drag-drop";
import { saveCachedSidebar } from "~/lib/live-cache";
import { pim, type Session } from "~/lib/pim-api";
import { pimClient } from "~/lib/pim-client";
import {
  accountQuery,
  agentsQuery,
  approvalsQuery,
  computerQuery,
  extensionsQuery,
  profileQuery,
  sessionsQuery,
} from "~/lib/queries";
import { serverGeneration } from "~/lib/server-capabilities";
import {
  dockDragHandle,
  type SidebarSection,
  sectionDragHandle,
  useDockDrop,
  useSectionDrop,
  useSectionOpen,
  useSectionOrder,
} from "~/lib/sidebar-sections";
import { newChatSearch } from "~/lib/start-chat";
import {
  CHAT_DRAG_TYPE,
  getTabs,
  pinTab,
  restoreTabs,
  type Tab,
  unpinTab,
  useTabs,
} from "~/lib/tabs";
import { allTagPaths, normalizeTag, normalizeTags } from "~/lib/tags";
import { cn } from "~/lib/utils";

type T = ReturnType<typeof useI18n>["t"];

export function sessionTitle(session: Pick<Session, "title">, t: T) {
  return session.title ?? t("newChat");
}

/** Opens New chat over the page, with the open chat's agent, or your default agent anywhere else. */
export function useNewChat(onDone?: () => void) {
  const navigate = useNavigate();
  return () => {
    navigate({ to: ".", search: newChatSearch() });
    onDone?.();
  };
}

/**
 * Chats with an action waiting for the user's approval: their own, or one an
 * agent asked for while at work on a task for them.
 */
export function useAwaitingApproval() {
  const { data: approvals } = useQuery(approvalsQuery());
  return useMemo(
    () =>
      new Set(
        approvals
          ?.filter(
            (approval) =>
              approval.status === "pending" && !approval.requestedBy,
          )
          .flatMap(
            (approval) => approval.member?.session ?? approval.session ?? [],
          ),
      ),
    [approvals],
  );
}

/**
 * What the chats list can show instead of every chat, named in the URL
 * (`?panel=notifications`): only the chats that need you.
 */
export const SIDEBAR_PANELS = ["notifications", "tags"] as const;
export type SidebarPanel = (typeof SIDEBAR_PANELS)[number];

/**
 * How many things the notifications filter lists: chats with an approval
 * waiting or an unread response, and calls your bots' guests wait on you for.
 */
function useAttentionCount(awaitingApproval: ReadonlySet<string>) {
  const { data: approvals } = useQuery(approvalsQuery());
  const { data: sessions } = useQuery(sessionsQuery());
  return (
    attentionChats(sessions ?? [], awaitingApproval).length +
    (approvals?.filter(
      (approval) =>
        approval.status === "pending" &&
        approval.requestedBy?.bot !== undefined,
    ).length ?? 0)
  );
}

/**
 * What the navigation shows: who you are, whether there are others on this
 * Pim, and what waits for you behind each control.
 */
export function useNavigationState() {
  const { data: approvals } = useQuery(approvalsQuery());
  // Sharing, Discover and your profile are with the other people on this Pim.
  const { data: account } = useQuery(accountQuery());
  const { data: profile } = useQuery({ ...profileQuery(), enabled: !!account });
  const { data: computer } = useQuery(computerQuery());
  const awaitingApproval = useAwaitingApproval();
  return {
    account,
    profile,
    hasTerminal: computer?.state === "online",
    // The Computer dialog shows its desktop: the one this Pim keeps for you, or yours when it streams it.
    hasDesktop: !!computer && (computer.managed || !!computer.computer?.screen),
    // Alone on this Pim, there is nobody to share with or discover.
    withOthers: !!account && !account.alone,
    awaitingApproval,
    /* Requests from people in your circles, waiting in Sharing. */
    guestRequests:
      approvals?.filter(
        (approval) =>
          approval.status === "pending" &&
          approval.requestedBy &&
          approval.requestedBy.bot === undefined,
      ).length ?? 0,
    attention: useAttentionCount(awaitingApproval),
  };
}

/**
 * The sidebar on wider screens, the one column of navigation: Pim's mark and
 * the control that hides the sidebar at the top, then your folders and chats
 * (and the Connectors and Terminal you docked), and at the bottom your profile
 * menu beside what opens over the page: Agents, Connectors, the Terminal, the
 * Computer and Settings.
 */
export function AppSidebar({
  onToggleCollapse,
}: {
  onToggleCollapse?: () => void;
}) {
  const { t } = useI18n();
  const { awaitingApproval } = useNavigationState();
  const filter = useChatsFilter();

  return (
    <TooltipProvider delayDuration={0}>
      <div className="flex h-full w-full flex-col overflow-hidden bg-sidebar text-sidebar-foreground">
        <div className="flex h-14 shrink-0 items-center justify-between pr-3 pl-5">
          <SidebarLogo />
          <div className="flex items-center gap-0.5">
            <ChatsFilterButtons
              state={filter}
              awaitingApproval={awaitingApproval}
            />
            {onToggleCollapse && (
              <SidebarButton
                label={
                  <>
                    {t("toggleSidebar")}
                    <Shortcut keys="B" />
                  </>
                }
                ariaLabel={t("toggleSidebar")}
                onClick={onToggleCollapse}
                className="size-8"
              >
                <PanelLeft className="size-4.5" />
              </SidebarButton>
            )}
          </div>
        </div>
        <ChatsPanel
          awaitingApproval={awaitingApproval}
          filter={filter}
          dockable
        />
        <SidebarFooter />
      </div>
    </TooltipProvider>
  );
}

/**
 * The sidebar's bottom: your profile menu, then an icon for each of Agents,
 * Connectors, the Terminal, the Computer and Settings, which open over the
 * page. The Connectors and Terminal icons are dragged into the sidebar to
 * dock them there, and a docked one's title is dragged back here to undock it.
 */
function SidebarFooter() {
  const { t } = useI18n();
  const {
    account,
    profile,
    hasDesktop,
    hasTerminal,
    withOthers,
    guestRequests,
  } = useNavigationState();
  const undock = useDockDrop();
  const link = (
    target: "agents" | "apps" | "terminal" | "computer" | "settings",
    icon: ReactNode,
    label: string,
  ) => (
    <Tip label={label} side="top">
      <Link
        to="."
        search={(prev) => ({
          ...prev,
          dialog: target,
          tab: undefined,
          agent: undefined,
        })}
        className={cn(
          iconButtonClass("size-9"),
          "data-[status=active]:bg-sidebar-accent data-[status=active]:text-foreground",
        )}
        aria-label={label}
        {...(target === "apps"
          ? dockDragHandle("connectors")
          : target === "terminal"
            ? dockDragHandle("terminal")
            : {})}
      >
        {icon}
      </Link>
    </Tip>
  );
  return (
    <div
      className={cn(
        "mt-auto flex shrink-0 items-center gap-0.5 border-sidebar-border border-t px-3 py-2",
        undock.over && DROP_HIGHLIGHT,
      )}
      {...undock.props}
    >
      {account && (
        <ProfileMenu
          account={account}
          profile={profile}
          withOthers={withOthers}
          guestRequests={guestRequests}
        />
      )}
      {link("agents", <Contact className="size-4.5" />, t("agents"))}
      {link("apps", <Blocks className="size-4.5" />, t("connectedApps"))}
      {hasTerminal &&
        link("terminal", <Terminal className="size-4.5" />, t("terminal"))}
      {hasDesktop &&
        link("computer", <Monitor className="size-4.5" />, t("computer"))}
      {link("settings", <Settings className="size-4.5" />, t("settings"))}
    </div>
  );
}

/**
 * An icon button in the sidebar's header. `pressed` makes it a toggle that
 * has the muted fill while on, and `dot` marks that something waits behind it.
 */
function SidebarButton({
  label,
  ariaLabel,
  onClick,
  pressed,
  dot,
  className,
  children,
}: {
  /** The tooltip. */
  label: ReactNode;
  ariaLabel: string;
  onClick: () => void;
  pressed?: boolean;
  dot?: boolean;
  className: string;
  children: ReactNode;
}) {
  return (
    <Tip label={label} side="bottom">
      <button
        type="button"
        className={iconButtonClass(className, pressed)}
        aria-label={ariaLabel}
        aria-pressed={pressed}
        onClick={onClick}
      >
        {children}
        {dot && (
          <span
            data-testid="dot"
            className="absolute top-1 right-1 size-1.5 rounded-full bg-primary"
          />
        )}
      </button>
    </Tip>
  );
}

/** What Search has typed, and whether its field is open. */
function useChatsFilter() {
  const [searching, setSearching] = useState(false);
  const [search, setSearch] = useState("");
  return {
    searching,
    search,
    setSearch,
    toggleSearch: () => {
      setSearching(!searching);
      if (searching) setSearch("");
    },
    closeSearch: () => {
      setSearching(false);
      setSearch("");
    },
  };
}
type ChatsFilter = ReturnType<typeof useChatsFilter>;

/** Search, Tags and Notifications: filters over all chats (Chats by recency, Tags nested tree, Notif unread/pending). */
function ChatsFilterButtons({
  state,
  awaitingApproval,
}: {
  state: ChatsFilter;
  awaitingApproval: ReadonlySet<string>;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { panel } = useSearch({ strict: false });
  const byTags = panel === "tags";
  const needsYou = panel === "notifications";
  const waiting = useAttentionCount(awaitingApproval);
  return (
    <>
      <SidebarButton
        label={t("searchChats")}
        ariaLabel={t("searchChats")}
        pressed={state.searching}
        onClick={state.toggleSearch}
        className="size-7"
      >
        <Search className="size-4" />
      </SidebarButton>
      <SidebarButton
        label={t("tags")}
        ariaLabel={t("tags")}
        pressed={byTags}
        onClick={() =>
          navigate({
            to: ".",
            search: (prev) => ({
              ...prev,
              panel: byTags ? undefined : "tags",
            }),
            replace: true,
          })
        }
        className="size-7"
      >
        <Tag className="size-4" />
      </SidebarButton>
      <SidebarButton
        label={t("notifications")}
        ariaLabel={
          waiting > 0
            ? `${t("notifications")} (${waiting})`
            : t("notifications")
        }
        pressed={needsYou}
        dot={waiting > 0}
        onClick={() =>
          navigate({
            to: ".",
            search: (prev) => ({
              ...prev,
              panel: needsYou ? undefined : "notifications",
            }),
            replace: true,
          })
        }
        className="size-7"
      >
        <Bell className="size-4" />
      </SidebarButton>
    </>
  );
}

/**
 * Your chats, most recently active first, under dividers by age, below your
 * folders, which keep to a section of their own. Beside the title are
 * Search, which opens a field over the list; Notifications, which lists only
 * the chats that need you (an approval waiting first, then an unread
 * response); and New chat.
 */
export function ChatsPanel({
  awaitingApproval,
  onNavigate,
  filter,
  dockable = false,
}: {
  awaitingApproval: ReadonlySet<string>;
  onNavigate?: () => void;
  /** The filter's state when its buttons are elsewhere, as in the sidebar's top row. */
  filter?: ChatsFilter;
  /** Whether Connectors and Terminal can be docked here, as they are in the sidebar and not in a drawer's list. */
  dockable?: boolean;
}) {
  const { t } = useI18n();
  const { panel } = useSearch({ strict: false });
  const needsYou = panel === "notifications";
  const byTags = panel === "tags";
  const own = useChatsFilter();
  const external = !!filter;
  const state = filter ?? own;
  const { searching, search, setSearch, closeSearch } = state;
  const { data: sessions } = useQuery(sessionsQuery());
  const params = useParams({ strict: false }) as { sessionId?: string };
  const activeId = params.sessionId;
  const newChat = useNewChat(onNavigate);
  const current = useMemo(
    () => flatChats(sessions ?? [], search, t("newChat")),
    [sessions, search, t],
  );
  const attention = useMemo(
    () => attentionChats(current, awaitingApproval),
    [current, awaitingApproval],
  );
  const doneChats = current.filter((session) => session.done);
  const { data: codingThreads } = useQuery(codingThreadsQuery(useCodingApi()));
  const archivedCoding = (codingThreads ?? []).filter(
    (thread) =>
      thread.state === "archived" &&
      subthreadTitle(thread)
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  );
  const inactive = current.filter((session) => isInactive(session));
  const open = current.filter(
    (session) => !session.done && !inactive.includes(session),
  );
  const listId = useId();
  // Typing a search, Tags, or Notifications lists chats the person came to see, so they open the list.
  const expanded = useSectionOpen("chats", !!search || needsYou || byTags);
  const connectorsOpen = useSectionOpen("connectors");
  const terminalOpen = useSectionOpen("terminal");
  const flatRow = (session: Session) => (
    <ChatTree
      key={session.id}
      session={session}
      tree={new Map()}
      activeId={activeId}
      awaitingApproval={awaitingApproval}
      onNavigate={onNavigate}
    />
  );

  const order = useSectionOrder();
  const sectionDrop = useSectionDrop("chats");

  const chats = (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col",
        sectionDrop.over && DROP_HIGHLIGHT,
      )}
      {...sectionDrop.props}
    >
      <div
        className="flex shrink-0 items-center justify-between py-1 pr-3 pl-5"
        {...sectionDragHandle("chats")}
      >
        <SectionToggle
          section="chats"
          title={t("chats")}
          expanded={expanded}
          controls={listId}
          attention={
            attention.some((session) => awaitingApproval.has(session.id))
              ? "approval"
              : attention.length > 0
                ? "unread"
                : null
          }
        />
        <div className="flex items-center gap-0.5">
          {!external && (
            <ChatsFilterButtons
              state={state}
              awaitingApproval={awaitingApproval}
            />
          )}
          <SidebarButton
            label={
              <>
                {t("newChat")}
                <Shortcut keys="⇧O" />
              </>
            }
            ariaLabel={t("newChat")}
            onClick={newChat}
            className="size-7"
          >
            <ChatNew className="size-4" />
          </SidebarButton>
        </div>
      </div>

      <nav
        id={listId}
        hidden={!expanded}
        aria-label={t("chats")}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-1 scrollbar-thin [mask-image:linear-gradient(to_bottom,transparent,black_4px,black_calc(100%-12px),transparent)]"
      >
        {needsYou ? (
          <>
            <BotRequests />
            {attention.length === 0 ? (
              <p className="px-2 py-6 text-center text-muted-foreground text-sm">
                {t("noChatsNeedYou")}
              </p>
            ) : (
              <ul className="space-y-px">{attention.map(flatRow)}</ul>
            )}
          </>
        ) : byTags ? (
          <ChatTags
            sessions={current}
            allSessions={sessions ?? []}
            searching={!!search}
            activeId={activeId}
            awaitingApproval={awaitingApproval}
            renderChat={flatRow}
            onNavigate={onNavigate}
          />
        ) : (
          <>
            {open.length === 0 ? (
              (doneChats.length + archivedCoding.length + inactive.length ===
                0 ||
                !search) && (
                <p className="px-2 py-6 text-center text-muted-foreground text-sm">
                  {t(
                    doneChats.length + archivedCoding.length + inactive.length >
                      0
                      ? "noRecentChats"
                      : search
                        ? "noChatsMatch"
                        : "noChatsYet",
                  )}
                </p>
              )
            ) : (
              <DatedChats
                list={open}
                all={current}
                activeId={activeId}
                awaitingApproval={awaitingApproval}
                onNavigate={onNavigate}
              />
            )}
            {inactive.length > 0 && (
              <FoldedChats
                label={t("inactive")}
                list={inactive}
                all={current}
                activeId={activeId}
                searching={!!search}
                awaitingApproval={awaitingApproval}
                onNavigate={onNavigate}
              />
            )}
            {doneChats.length + archivedCoding.length > 0 && (
              <FoldedChats
                label={t("doneChats")}
                list={doneChats}
                coding={archivedCoding}
                all={current}
                activeId={activeId}
                searching={!!search}
                awaitingApproval={awaitingApproval}
                onNavigate={onNavigate}
              />
            )}
          </>
        )}
      </nav>
    </div>
  );
  const sections: Record<SidebarSection, Omit<SplitSection, "id">> = {
    chats: { title: t("chats"), open: expanded, node: chats },
    connectors: {
      title: t("connectedApps"),
      open: connectorsOpen,
      node: <ConnectorsSection />,
    },
    terminal: {
      title: t("terminal"),
      open: terminalOpen,
      node: <TerminalSection />,
    },
  };
  const stack: SplitSection[] = order
    .filter((id) => dockable || id === "chats")
    .map((id) => ({ id, ...sections[id] }));

  return (
    <TooltipProvider delayDuration={0}>
      {searching && (
        <div className="shrink-0 px-3 pb-2">
          <div className="relative">
            <Search className="-translate-y-1/2 absolute top-1/2 left-2.5 size-4 text-muted-foreground" />
            <Input
              autoFocus
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") closeSearch();
              }}
              placeholder={t("searchChats")}
              aria-label={t("searchChats")}
              className="h-8 truncate border-transparent bg-sidebar-accent/60 px-8 text-sm shadow-none focus-visible:border-sidebar-border focus-visible:bg-sidebar-accent/60 focus-visible:ring-0"
            />
            <button
              type="button"
              onClick={closeSearch}
              aria-label={t("closeSearch")}
              className="-translate-y-1/2 absolute top-1/2 right-1.5 rounded-md p-1 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </div>
      )}

      <SidebarSplit sections={stack} />
    </TooltipProvider>
  );
}

/**
 * The deployment's logo, or Pim's own mark, at the top of the sidebar. It
 * goes nowhere; hovering it shows which Pim this is.
 */
function SidebarLogo() {
  const { data, isPending } = useQuery(extensionsQuery());
  return (
    <Tip label={`v${__PIM_VERSION__}`} side="bottom">
      <div className="flex h-8 items-center">
        {/* Nothing until the logo is known, so Pim's mark doesn't flash before another. */}
        {isPending ? null : data?.logo ? (
          <img src={data.logo} alt="" className="size-8 object-contain" />
        ) : (
          <PimMark className="h-4 w-8" />
        )}
      </div>
    </Tip>
  );
}

/** Chats under dividers for today, yesterday, last week and the last 14 days. */
function DatedChats({
  list,
  all,
  activeId,
  awaitingApproval,
  onNavigate,
}: {
  list: Session[];
  all: Session[];
  activeId?: string;
  awaitingApproval: ReadonlySet<string>;
  onNavigate?: () => void;
}) {
  const { t } = useI18n();
  const { top, children } = nestChats(list, all);
  return groupByAge(top).map(({ age, sessions }) => (
    <div key={age}>
      <div className="px-2 pt-2 pb-1 text-muted-foreground/70 text-xs">
        {t(age)}
      </div>
      <ul className="space-y-px">
        {sessions.map((session) => (
          <ChatTree
            key={session.id}
            session={session}
            tree={children}
            activeId={activeId}
            awaitingApproval={awaitingApproval}
            onNavigate={onNavigate}
          />
        ))}
      </ul>
    </div>
  ));
}

/**
 * A chat with the chats your agents started from it for tasks below it, and
 * those started from them, as Amp shows threads started by other threads.
 * Every chat with tasks below it counts how many of them are done and folds
 * them away. The first level starts open and deeper ones start folded; the
 * one open stays in view.
 */
function ChatTree({
  session,
  tree,
  activeId,
  awaitingApproval,
  onNavigate,
  depth = 0,
  folded = false,
}: {
  session: Session;
  tree: ReadonlyMap<string, Session[]>;
  activeId?: string;
  awaitingApproval: ReadonlySet<string>;
  onNavigate?: () => void;
  depth?: number;
  /** Every level starts folded, as in the folded lists. */
  folded?: boolean;
}) {
  const [open, setOpen] = useState(depth === 0 && !folded);
  const below = (chat: Session): Session[] =>
    (tree.get(chat.id) ?? []).flatMap((child) => [child, ...below(child)]);
  const coding = useCodingByChat().get(session.id) ?? [];
  const under = below(session);
  const expanded = open || under.some((chat) => chat.id === activeId);
  return (
    <>
      <SessionRow
        session={session}
        depth={depth}
        active={session.id === activeId}
        awaitingApproval={awaitingApproval.has(session.id)}
        onNavigate={onNavigate}
        tasks={
          under.length + coding.length > 0
            ? {
                done:
                  under.filter((child) =>
                    DONE_STATES.has(child.startedBy?.state ?? "completed"),
                  ).length +
                  coding.filter((thread) =>
                    ["idle", "archived", "failed"].includes(thread.state),
                  ).length,
                total: under.length + coding.length,
                expanded,
                toggle: () => setOpen(!expanded),
              }
            : undefined
        }
      />
      {expanded &&
        coding.map((thread) => (
          <CodingSubthreadRow
            key={thread.id}
            thread={thread}
            depth={depth + 1}
            onNavigate={onNavigate}
          />
        ))}
      {expanded &&
        tree
          .get(session.id)
          ?.map((child) => (
            <ChatTree
              key={child.id}
              session={child}
              tree={tree}
              activeId={activeId}
              awaitingApproval={awaitingApproval}
              onNavigate={onNavigate}
              depth={depth + 1}
              folded={folded}
            />
          ))}
    </>
  );
}

const DONE_STATES = new Set(["completed", "failed", "canceled"]);

/**
 * Chats folded away below the others, such as those inactive for 72 hours or
 * Done. It opens while searching, and when the open chat is one of them.
 */
function FoldedChats({
  label,
  list,
  coding = [],
  all,
  activeId,
  searching,
  awaitingApproval,
  onNavigate,
}: {
  label: string;
  list: Session[];
  /** Archived coding threads, listed after the chats. */
  coding?: CodingThreadSummary[];
  all: Session[];
  activeId?: string;
  searching: boolean;
  awaitingApproval: ReadonlySet<string>;
  onNavigate?: () => void;
}) {
  const holdsActive = list.some((session) => session.id === activeId);
  const [open, setOpen] = useState(holdsActive);
  const [shownFor, setShownFor] = useState(activeId);
  if (shownFor !== activeId) {
    setShownFor(activeId);
    if (holdsActive) setOpen(true);
  }
  const expanded = open || searching;
  const nested = nestChats(list, all);
  return (
    <section className="mb-3" aria-label={label}>
      <button
        type="button"
        className="flex items-center gap-1 rounded-md px-2 py-1.5 font-medium text-muted-foreground text-xs hover:text-foreground"
        onClick={() => setOpen(!expanded)}
        aria-expanded={expanded}
      >
        {label}
        <span className="font-normal">{list.length + coding.length}</span>
        <ChevronDown
          className={cn(
            "size-3.5 transition-transform",
            !expanded && "-rotate-90",
          )}
        />
      </button>
      {expanded && (
        <ul className="space-y-px">
          {nested.top.map((session) => (
            <ChatTree
              key={session.id}
              session={session}
              tree={nested.children}
              activeId={activeId}
              awaitingApproval={awaitingApproval}
              onNavigate={onNavigate}
              folded
            />
          ))}
          {coding.map((thread) => (
            <CodingSubthreadRow
              key={thread.id}
              thread={thread}
              depth={0}
              onNavigate={onNavigate}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/** A chat holds an action waiting for the user's approval. */
export function AwaitingApprovalMark({
  className,
  label,
}: {
  className?: string;
  label?: string;
}) {
  const { t } = useI18n();
  return (
    <ShieldCheck
      className={cn("ml-auto size-3.5 shrink-0 text-primary", className)}
      role="img"
      aria-label={label ?? t("awaitingApproval")}
    />
  );
}

export type StateBadgeState =
  | "working"
  | "queued"
  | "setting-up"
  | "error"
  | "attention"
  | "unread";

/**
 * The state of a chat or coding thread, on the top right corner of its icon,
 * opposite who started it. The mark sits on a small background-colored disc,
 * the same for every icon. The icon's wrapper is `relative`. One mark shows at
 * a time; `label` names a queued, setting-up, error or attention mark for screen readers.
 */
export function StateBadge({
  state,
  label,
}: {
  state: StateBadgeState | null;
  label?: string;
}) {
  const { t } = useI18n();
  if (!state) return null;
  return (
    <span className="-top-1 -right-1.5 absolute flex size-3.5 items-center justify-center rounded-full bg-background">
      {state === "working" ? (
        <Loader2
          className="size-2.5 animate-spin text-primary motion-reduce:animate-none"
          role="img"
          aria-label={t("working")}
        />
      ) : state === "queued" ? (
        <Clock
          className="size-2.5 text-muted-foreground"
          role="img"
          aria-label={label}
        />
      ) : state === "setting-up" ? (
        <Package
          className="size-2.5 animate-pulse text-primary motion-reduce:animate-none"
          role="img"
          aria-label={label}
        />
      ) : state === "error" ? (
        <AlertCircle
          className="size-2.5 text-destructive"
          role="img"
          aria-label={label}
        />
      ) : state === "attention" ? (
        <AwaitingApprovalMark className="ml-0 size-2.5" label={label} />
      ) : (
        <span
          className="size-1.5 rounded-full bg-link"
          role="img"
          aria-label={t("unreadResponse")}
        />
      )}
    </span>
  );
}

/**
 * Measures how far a row's title overflows once its options button takes room,
 * for it to slide by, at a readable pace and clear of the fade at the edge.
 */
function scrollTitleIntoView(event: { currentTarget: HTMLElement }) {
  const box = event.currentTarget.querySelector<HTMLElement>("[data-title]");
  if (!box?.firstElementChild) return;
  const overflow =
    (box.firstElementChild as HTMLElement).offsetWidth - box.clientWidth;
  const shift = overflow > 0 ? overflow + TITLE_FADE : 0;
  box.style.setProperty("--title-shift", `${-shift}px`);
  box.style.setProperty("--title-duration", `${shift / TITLE_SPEED}s`);
}

/** Pixels of the title that fade out at its edges, and how many it slides per second. */
const TITLE_FADE = 16;
const TITLE_SPEED = 40;

function SessionRow({
  session,
  active,
  awaitingApproval,
  onNavigate,
  depth = 0,
  tasks,
}: {
  session: Session;
  active: boolean;
  awaitingApproval: boolean;
  onNavigate?: () => void;
  /** How many chats it is below: shown under the chat it was started from, and indented by up to four steps. */
  depth?: number;
  /** The chats started from this one: how many of their tasks are done, and whether they show. */
  tasks?: {
    done: number;
    total: number;
    expanded: boolean;
    toggle: () => void;
  };
}) {
  const { t } = useI18n();
  const { data: agents } = useQuery(agentsQuery());
  // Chats from before agents belong to the default agent; a temporary agent is not one of yours, so it shows by its name.
  const agent = agentOfChat(agents, session.agent);
  const temporary = session.agent?.temporary ? session.agent : null;
  // The agent that started the chat marks its agent's icon.
  const startedBy = session.startedBy?.agent;
  const starter = startedBy && agentOfChat(agents, startedBy);
  const starterName = starter?.name ?? startedBy?.name;
  const queryClient = useQueryClient();
  const title = sessionTitle(session, t);
  const { data: allSessions } = useQuery(sessionsQuery());
  const knownTags = useMemo(
    () => allTagPaths(allSessions ?? []),
    [allSessions],
  );
  const chatTags = session.tags ?? [];
  const [tagDraft, setTagDraft] = useState("");
  const setTagsMutation = useMutation<
    { id: string; tags: string[] },
    Error,
    string[],
    { previous: Session[] | undefined }
  >({
    mutationFn: (nextTags) => pim.setSessionTags(session.id, nextTags),
    onMutate: (nextTags) => {
      void queryClient.cancelQueries({ queryKey: ["sessions"] });
      const previous = queryClient.getQueryData<Session[]>(["sessions"]);
      const updated = (previous ?? []).map((item) =>
        item.id === session.id ? { ...item, tags: nextTags } : item,
      );
      queryClient.setQueryData<Session[]>(["sessions"], updated);
      if (serverGeneration() === "v2") {
        void saveCachedSidebar({
          sessions: updated,
          liveCursor: pimClient.sidebarCursor,
        });
      }
      return { previous };
    },
    onError: (error, _nextTags, ctx) => {
      if (ctx?.previous !== undefined) {
        queryClient.setQueryData(["sessions"], ctx.previous);
      }
      toast.error(error.message);
    },
    onSettled: () => {
      if (serverGeneration() !== "v2") {
        void queryClient.invalidateQueries({ queryKey: ["sessions"] });
      }
    },
  });
  const toggleTag = (tag: string) => {
    const key = tag.toLowerCase();
    const has = chatTags.some((item) => item.toLowerCase() === key);
    const next = has
      ? chatTags.filter((item) => item.toLowerCase() !== key)
      : normalizeTags([...chatTags, tag]);
    setTagsMutation.mutate(next);
  };
  const addTagFromDraft = () => {
    const raw = tagDraft.trim();
    if (!raw) return;
    try {
      const normalized = normalizeTag(raw);
      const next = normalizeTags([...chatTags, normalized]);
      setTagDraft("");
      setTagsMutation.mutate(next);
    } catch (error) {
      toast.error((error as Error).message);
    }
  };
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(title);

  const renameMutation = useMutation({
    mutationFn: (newTitle: string) => pim.renameSession(session.id, newTitle),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["sessions"] }),
    onError: (error) => toast.error(error.message),
  });
  const rename = () => {
    if (draft.trim() && draft.trim() !== title) {
      renameMutation.mutate(draft.trim());
    }
    setRenaming(false);
  };

  const regenerate = useMutation({
    mutationFn: () => pim.regenerateTitle(session.id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["sessions"] }),
    onError: (error) => toast.error(error.message),
  });

  const markDone = useMutation({
    mutationFn: () => pim.markSessionDone(session.id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["sessions"] }),
    onError: (error) => toast.error(error.message),
  });

  const reopen = useMutation({
    mutationFn: () => pim.reopenSession(session.id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["sessions"] }),
    onError: (error) => toast.error(error.message),
  });

  const navigate = useNavigate();
  const pinned = useTabs().some((tab) => tab.session === session.id);
  // Delete asks twice: the first click turns the item into a confirmation.
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const deleteMutation = useMutation<
    { deleted: boolean },
    Error,
    void,
    {
      previousSessions: Session[] | undefined;
      previousTabs: Tab[];
      wasActive: boolean;
    }
  >({
    mutationFn: () => pim.deleteSession(session.id),
    onMutate: () => {
      void queryClient.cancelQueries({ queryKey: ["sessions"] });
      const previousSessions = queryClient.getQueryData<Session[]>([
        "sessions",
      ]);
      const previousTabs = getTabs();
      const removed = removedIdsForDelete(previousSessions ?? [], session.id);
      const nextSessions = (previousSessions ?? []).filter(
        (item) => !removed.has(item.id),
      );
      queryClient.setQueryData<Session[]>(["sessions"], nextSessions);
      const isV2 = serverGeneration() === "v2";
      for (const id of removed) {
        pimClient.forgetChat(id);
        if (isV2) pimClient.handlers.onSidebarDeleted?.(id);
      }
      if (isV2 && !pimClient.handlers.onSidebarDeleted) {
        void saveCachedSidebar({
          sessions: nextSessions,
          liveCursor: pimClient.sidebarCursor,
        });
      }
      if (pimClient.getState().session === session.id) pimClient.close();
      // A deleted chat is unpinned; the pinned chat next to it takes its place,
      // otherwise jump straight to the next most recently active chat at 0ms.
      const nextTab = unpinTab(session.id);
      if (active) {
        const target = nextSessionAfterDelete(nextSessions, nextTab);
        void navigate(
          target
            ? {
                to: "/chat/$sessionId",
                params: { sessionId: target },
                replace: true,
              }
            : { to: "/", replace: true },
        );
      }
      return { previousSessions, previousTabs, wasActive: active };
    },
    onError: (error, _variables, context) => {
      if (context?.previousSessions !== undefined) {
        queryClient.setQueryData(["sessions"], context.previousSessions);
        if (serverGeneration() === "v2") {
          void saveCachedSidebar({
            sessions: context.previousSessions,
            liveCursor: pimClient.sidebarCursor,
          });
        }
      }
      if (context?.previousTabs) {
        restoreTabs(context.previousTabs);
      }
      if (context?.wasActive) {
        void navigate({
          to: "/chat/$sessionId",
          params: { sessionId: session.id },
          replace: true,
        });
      }
      toast.error(error.message);
    },
    onSettled: () => {
      // On v2, Live pushes sidebar.deleted over the socket; only v1 needs a list refetch.
      if (serverGeneration() !== "v2") {
        void queryClient.invalidateQueries({ queryKey: ["sessions"] });
      }
    },
  });

  if (renaming) {
    return (
      <li className="flex items-center gap-1 px-1">
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          className="h-7 text-sm"
          autoFocus
          onKeyDown={(e) => {
            if (e.key === "Enter") rename();
            if (e.key === "Escape") setRenaming(false);
          }}
        />
        <Button
          variant="ghost"
          size="icon"
          className="size-7 shrink-0"
          onClick={rename}
          aria-label={t("saveName")}
        >
          <Check className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 shrink-0"
          onClick={() => setRenaming(false)}
          aria-label={t("cancelRename")}
        >
          <X className="size-3.5" />
        </Button>
      </li>
    );
  }

  // A run waiting for the user's approval is still busy, but it waits on them, not at work.
  const stateBadge = (
    <StateBadge
      state={
        awaitingApproval
          ? "attention"
          : session.busy
            ? "working"
            : session.held
              ? "error"
              : session.unread && !session.done
                ? "unread"
                : null
      }
      label={session.held ? t("waitingToTryAgain") : undefined}
    />
  );

  // Top left of the icon, clear of the state mark at the top right.
  const continuedBadge = session.continuedFrom && (
    <span
      className="-top-0.5 -left-1 absolute flex text-muted-foreground"
      role="img"
      aria-label={t("continuedMark")}
      title={t("continuedMark")}
    >
      <History className="size-2.5" />
    </span>
  );

  return (
    <li
      className="group/row relative"
      style={{ paddingLeft: `${Math.min(depth, 4) * 0.75}rem` }}
    >
      <Link
        to="/chat/$sessionId"
        params={{ sessionId: session.id }}
        onClick={onNavigate}
        onDragStart={(event) =>
          event.dataTransfer.setData(CHAT_DRAG_TYPE, session.id)
        }
        className={cn(
          "flex items-center gap-2 rounded-lg px-2 py-2 text-sm transition-colors hover:bg-sidebar-accent group-focus-within/row:pr-8 group-hover/row:pr-8 pointer-coarse:pr-8",
          active && "bg-sidebar-accent pr-8",
          tasks &&
            "pr-14 group-focus-within/row:pr-20 group-hover/row:pr-20 pointer-coarse:pr-20",
          tasks && active && "pr-20",
        )}
        onMouseEnter={scrollTitleIntoView}
        onFocus={scrollTitleIntoView}
      >
        {depth > 0 && (
          <CornerDownRight className="-ml-1 mr-[2px] size-3.5 shrink-0 text-muted-foreground/70" />
        )}
        {session.visit ? (
          <span
            className="relative flex size-4 shrink-0 items-center justify-center rounded-full bg-primary/10 font-medium text-[10px] text-primary uppercase"
            title={`@${session.visit.username}`}
          >
            {session.visit.username.slice(0, 1)}
            {continuedBadge}
            {stateBadge}
          </span>
        ) : (
          (agent || temporary) && (
            <span className="relative flex shrink-0 items-center">
              {agent ? (
                <AgentIcon agent={agent} tile className="size-5 rounded-md" />
              ) : (
                temporary && (
                  <TemporaryAgentIcon
                    name={temporary.name}
                    className="size-5 rounded-md"
                  />
                )
              )}
              {starterName && (
                <span
                  className="-right-1 -bottom-1 absolute flex rounded-[4px] bg-sidebar ring-1 ring-sidebar"
                  role="img"
                  aria-label={t("startedBy", { agent: starterName })}
                  title={t("startedBy", { agent: starterName })}
                >
                  {starter ? (
                    <AgentIcon
                      agent={starter}
                      tile
                      className="size-2.5 rounded-[3px]"
                    />
                  ) : (
                    <TemporaryAgentIcon
                      name={starterName}
                      className="size-2.5 rounded-[3px] border-0"
                    />
                  )}
                </span>
              )}
              {continuedBadge}
              {stateBadge}
            </span>
          )
        )}
        <span className="min-w-0 flex-1">
          {/* A long title fills the row and is cut off with an ellipsis. While the row shows its options button, it slides to reveal its end. */}
          <span
            className="block truncate transition-[--fade-left] duration-300 group-focus-within/row:text-clip group-focus-within/row:[--fade-left:1rem] group-focus-within/row:[mask-image:linear-gradient(to_right,transparent,#000_var(--fade-left),#000_calc(100%-1rem),transparent)] group-hover/row:text-clip group-hover/row:[--fade-left:1rem] group-hover/row:[mask-image:linear-gradient(to_right,transparent,#000_var(--fade-left),#000_calc(100%-1rem),transparent)]"
            data-title
          >
            <span
              className={cn(
                "whitespace-nowrap transition-transform group-focus-within/row:inline-block group-hover/row:inline-block delay-300 duration-[var(--title-duration,0s)] ease-linear group-focus-within/row:[transform:translateX(var(--title-shift,0px))] group-hover/row:[transform:translateX(var(--title-shift,0px))] motion-reduce:transition-none",
                !session.title && "italic",
              )}
            >
              {title}
            </span>
          </span>
        </span>
      </Link>
      {tasks && (
        <button
          type="button"
          onClick={tasks.toggle}
          aria-expanded={tasks.expanded}
          aria-label={t(tasks.expanded ? "hideTaskChats" : "showTaskChats", {
            done: tasks.done,
            total: tasks.total,
          })}
          title={t("taskChatsDone", { done: tasks.done, total: tasks.total })}
          className={cn(
            "-translate-y-1/2 absolute top-1/2 right-1.5 flex items-center gap-0.5 rounded-md px-1 py-0.5 text-muted-foreground text-xs tabular-nums hover:bg-sidebar-accent hover:text-foreground group-focus-within/row:right-8 group-hover/row:right-8 pointer-coarse:right-8",
            active && "right-8",
          )}
        >
          <ChevronDown
            className={cn(
              "size-3.5 transition-transform",
              tasks.expanded && "rotate-180",
            )}
          />
          {tasks.done}/{tasks.total}
        </button>
      )}
      <DropdownMenu onOpenChange={() => setConfirmingDelete(false)}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={cn(
              "-translate-y-1/2 absolute top-1/2 right-1.5 rounded-md p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-sidebar-accent hover:text-foreground focus:opacity-100 group-focus-within/row:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100",
              active && "opacity-100",
            )}
            aria-label={t("chatOptions")}
          >
            <MoreHorizontal className="size-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="right">
          {/* Tabs show only on wider screens. */}
          <DropdownMenuItem
            className="max-md:hidden"
            onClick={() => (pinned ? unpinTab(session.id) : pinTab(session.id))}
          >
            {pinned ? (
              <PinOff className="size-4" />
            ) : (
              <Pin className="size-4" />
            )}{" "}
            {pinned ? t("unpinChat") : t("pinChat")}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => {
              setDraft(title);
              setRenaming(true);
            }}
          >
            <Pencil className="size-4" /> {t("rename")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={regenerate.isPending}
            onClick={() => regenerate.mutate()}
          >
            <Sparkles className="size-4" /> {t("regenerate")}
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Tag className="size-4" /> {t("tags")}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-56 p-1.5">
              <div className="mb-1 flex items-center gap-1">
                <Input
                  value={tagDraft}
                  onChange={(e) => setTagDraft(e.target.value)}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addTagFromDraft();
                    }
                  }}
                  placeholder={t("addTagPlaceholder")}
                  aria-label={t("addTagPlaceholder")}
                  className="h-7 text-xs"
                />
              </div>
              {knownTags.map((tag) => {
                const assigned = chatTags.some(
                  (item) => item.toLowerCase() === tag.toLowerCase(),
                );
                return (
                  <DropdownMenuItem
                    key={tag.toLowerCase()}
                    onSelect={(event) => {
                      event.preventDefault();
                      toggleTag(tag);
                    }}
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    <span className="truncate">{tag}</span>
                    {assigned && <Check className="size-3.5 shrink-0" />}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          {session.done ? (
            <DropdownMenuItem
              disabled={reopen.isPending}
              onClick={() => reopen.mutate()}
            >
              <RotateCcw className="size-4" /> {t("reopenChat")}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem
              disabled={markDone.isPending}
              onClick={() => markDone.mutate()}
            >
              <Check className="size-4" /> {t("doneChat")}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            variant="destructive"
            disabled={deleteMutation.isPending}
            onSelect={(event) => {
              if (!confirmingDelete) {
                event.preventDefault();
                setConfirmingDelete(true);
                return;
              }
              deleteMutation.mutate();
            }}
            className="relative overflow-hidden"
          >
            <Trash2 className="size-4" />
            <span aria-hidden={confirmingDelete}>{t("deleteChat")}</span>
            {/* Slides in over Delete; the second click lands on it. */}
            {confirmingDelete && (
              <span className="absolute inset-0 flex animate-in items-center gap-2 bg-destructive px-2 text-destructive-foreground duration-150 ease-out slide-in-from-right">
                <Check className="size-4 text-destructive-foreground" />
                {t("confirmDeleteChat")}
              </span>
            )}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

/**
 * The chat being deleted plus any temporary-agent task chats spawned beneath it
 * (matching the server's `retireTemporaryChats` cascade).
 */
function removedIdsForDelete(
  sessions: readonly Session[],
  rootId: string,
): Set<string> {
  const removed = new Set<string>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of sessions) {
      if (
        !removed.has(s.id) &&
        s.agent?.temporary &&
        s.startedBy?.session &&
        removed.has(s.startedBy.session)
      ) {
        removed.add(s.id);
        grew = true;
      }
    }
  }
  return removed;
}

/**
 * Where to land at 0ms when the open chat is deleted: the adjacent pinned tab if
 * one remains, otherwise the most recently active remaining chat (preferring
 * non-Done chats over Done ones), or `undefined` when no chats remain (`/`).
 */
function nextSessionAfterDelete(
  remaining: readonly Session[],
  nextTab: string | undefined,
): string | undefined {
  if (nextTab && remaining.some((s) => s.id === nextTab)) return nextTab;
  const pickLatest = (list: readonly Session[]) =>
    list.reduce<Session | undefined>(
      (latest, s) =>
        (s.updatedAt ?? 0) > (latest?.updatedAt ?? -1) ? s : latest,
      undefined,
    );
  const activeRemaining = remaining.filter((s) => !s.done);
  return (pickLatest(activeRemaining) ?? pickLatest(remaining))?.id;
}

// The Pim logo: an 8×4 pixel wordmark. Size it at whole multiples of 8×4 px
// (w-6 h-3, w-8 h-4, w-16 h-8) so the pixels stay crisp.
export function PimMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 8 4"
      shapeRendering="crispEdges"
      className={className}
      aria-hidden="true"
    >
      <rect x="0" y="0" width="3" height="1" fill="#e48a7a" />
      <rect x="2" y="1" width="1" height="1" fill="#e48a7a" />
      <rect x="0" y="1" width="1" height="1" fill="#4f8eb3" />
      <rect x="0" y="2" width="2" height="1" fill="#4f8eb3" />
      <rect x="0" y="3" width="1" height="1" fill="#4f8eb3" />
      <rect x="3" y="2" width="1" height="2" fill="#eab65d" />
      <rect x="4" y="1" width="4" height="1" fill="#a88cd6" />
      <rect x="5" y="2" width="1" height="2" fill="#a88cd6" />
      <rect x="7" y="2" width="1" height="2" fill="#a88cd6" />
    </svg>
  );
}
