import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  Outlet,
  redirect,
  retainSearchParams,
  useNavigate,
  useParams,
  useRouterState,
} from "@tanstack/react-router";
import {
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import {
  AppSidebar,
  ChatsPanel,
  SIDEBAR_PANELS,
  type SidebarPanel,
  useAwaitingApproval,
} from "~/components/app-sidebar";
import { CommandPalette } from "~/components/command-palette";
import { I18nProvider, useI18n } from "~/components/i18n";
import { PanelLeft } from "~/components/icons";
import { MobileNav } from "~/components/mobile-nav";
import { RouteError } from "~/components/route-error";
import {
  SETTINGS_TABS,
  SettingsDialog,
  type SettingsTab,
} from "~/components/settings-dialog";
import { NotificationIcon } from "~/components/sidebar-panels";
import { SignIn } from "~/components/sign-in";
import { ThemeProvider } from "~/components/theme";
import { ResizeHandle, useStoredSize } from "~/components/ui/resize-handle";
import { Toaster } from "~/components/ui/sonner";
import { authSessionQuery } from "~/lib/auth";
import { openCanvasTab } from "~/lib/canvas";
import { closeScreen } from "~/lib/computer-screen";
import {
  adoptV2CacheOwner,
  loadCachedSidebar,
  saveCachedSidebar,
  wipeV2Cache,
} from "~/lib/live-cache";
import { fetchSidebarFirst, mergeSidebarRest } from "~/lib/live-link";
import { sessionOf, upsertSession } from "~/lib/live-view";
import type { Session } from "~/lib/pim-api";
import { pimClient } from "~/lib/pim-client";
import { parseTerminalSearch, pimOsAction } from "~/lib/pimos-links";
import { pushEnabled, pushSupported } from "~/lib/push";
import { adoptOwner, wipeSavedQueries } from "~/lib/saved-queries";
import {
  onServerGeneration,
  probeServer,
  serverGeneration,
} from "~/lib/server-capabilities";
import { cn } from "~/lib/utils";

export interface RouterContext {
  queryClient: QueryClient;
}

const DIALOGS = [
  "settings",
  "sharing",
  "discover",
  "apps",
  "mcp",
  "new-chat",
  "computer",
  "terminal",
  "agents",
] as const;
type AppDialog = (typeof DIALOGS)[number];

/**
 * Settings, Sharing, Discover, Connectors, New chat, Computer and Agents open as
 * dialogs over any page, named in the URL so links and redirects can open
 * them: `?dialog=settings&tab=model`, `?dialog=new-chat&agent=<id>&prompt=…`
 * for a chat with that agent, starting from that message, or
 * `?dialog=agents&agent=<id>` for that agent's settings.
 * Whether the chats list shows only the chats that need you is in the URL too
 * (`?panel=notifications`), and stays as you move between chats.
 */
type AppSearch = {
  tag?: string;
  dialog?: AppDialog;
  tab?: SettingsTab;
  agent?: string;
  prompt?: string;
  panel?: SidebarPanel;
  /** `?dialog=computer&terminal=1&session=<name>`: the computer's terminal, on that tmux session (see `pimos-links.ts`). */
  terminal?: 1;
  session?: string;
  pane?: string;
};

// The dialogs over the app bring much of what they draw, such as the composer
// and approvals: they load after the app does, rather than before it draws.
const NewChatDialog = lazy(() =>
  import("~/components/new-chat").then((module) => ({
    default: module.NewChatDialog,
  })),
);
const SharingDialog = lazy(() =>
  import("~/components/sharing-dialog").then((module) => ({
    default: module.SharingDialog,
  })),
);
const DiscoverDialog = lazy(() =>
  import("~/components/discover-dialog").then((module) => ({
    default: module.DiscoverDialog,
  })),
);
const AppsDialog = lazy(() =>
  import("~/components/apps-dialog").then((module) => ({
    default: module.AppsDialog,
  })),
);
const McpDialog = lazy(() =>
  import("~/components/mcp-dialog").then((module) => ({
    default: module.McpDialog,
  })),
);
const ComputerDialog = lazy(() =>
  import("~/components/computer-dialog").then((module) => ({
    default: module.ComputerDialog,
  })),
);
const AgentsDialog = lazy(() =>
  import("~/components/agents-dialog").then((module) => ({
    default: module.AgentsDialog,
  })),
);
/** Only a guest's account chats through this, so only a guest loads it. */
const GuestApp = lazy(() =>
  import("~/components/guest-app").then((module) => ({
    default: module.GuestApp,
  })),
);

export const Route = createRootRouteWithContext<RouterContext>()({
  validateSearch: (search: Record<string, unknown>): AppSearch => ({
    ...(DIALOGS.includes(search.dialog as AppDialog) && {
      dialog: search.dialog as AppDialog,
    }),
    ...(SETTINGS_TABS.includes(search.tab as SettingsTab) && {
      tab: search.tab as SettingsTab,
    }),
    ...(typeof search.agent === "string" && { agent: search.agent }),
    ...(typeof search.prompt === "string" && { prompt: search.prompt }),
    ...(typeof search.tag === "string" && { tag: search.tag }),
    ...(SIDEBAR_PANELS.includes(search.panel as SidebarPanel) && {
      panel: search.panel as SidebarPanel,
    }),
    ...parseTerminalSearch(search),
  }),
  search: { middlewares: [retainSearchParams(["panel"])] },
  // Schedules had a panel of their own; links to it go to Triggers, which lists them now.
  beforeLoad: ({ location }) => {
    if ((location.search as { panel?: unknown }).panel === "schedules") {
      throw redirect({ to: "/triggers", replace: true });
    }
  },
  component: Root,
});

function Root() {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  // Letting an MCP client in is a page of its own, between the client and the person.
  const alone = pathname === "/authorize";
  return (
    <I18nProvider>
      <ThemeProvider>
        {/* A chat's public link, and a bot's, are for anyone, signed in or not. */}
        {pathname.startsWith("/shared/") || pathname.startsWith("/b/") ? (
          <Outlet />
        ) : (
          <SignedIn>
            {(role) =>
              // A guest only chats with the bot they joined through.
              role === "guest" ? (
                <Suspense fallback={null}>
                  <GuestApp />
                </Suspense>
              ) : alone ? (
                <Outlet />
              ) : (
                <AppLayout />
              )
            }
          </SignedIn>
        )}
        <Toaster position="top-center" />
      </ThemeProvider>
    </I18nProvider>
  );
}

/** The app once this browser is signed in, as fits the account's role; the sign-in screen until then. */
function SignedIn({
  children,
}: {
  children: (role: "admin" | "member" | "guest" | undefined) => ReactNode;
}) {
  const { data, error, refetch } = useQuery(authSessionQuery());
  const queryClient = useQueryClient();
  const signedOut = data?.signedIn === false;
  // Reconcile this device on opening or returning to Pim, not just in Settings.
  useQuery({
    queryKey: ["push"],
    queryFn: pushEnabled,
    enabled: data?.signedIn === true && pushSupported(),
  });
  // An open socket would keep streaming after signing out. The sign-in screen takes the
  // app's place, which unmounts every app frame; everything read of the space goes
  // too, with what this device kept of it, for every account (see `saved-queries.ts`).
  const lastOwner = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!signedOut) return;
    // Signing out drops everything held of the account, so whoever signs in next is not "another account".
    lastOwner.current = undefined;
    pimClient.close();
    pimClient.stopLive();
    closeScreen();
    void wipeSavedQueries(queryClient);
    void wipeV2Cache();
  }, [signedOut, queryClient]);
  // Lists this device kept belong to one account: a different one signing in is never shown them.
  const owner = data?.signedIn ? data.account?.username : undefined;
  useEffect(() => {
    if (!owner) return;
    // Another account in this tab: the chats this tab held of the one before are not shown to it, and its chat is read afresh.
    if (lastOwner.current && lastOwner.current !== owner) {
      const open = pimClient.getState().session;
      pimClient.close();
      pimClient.stopLive();
      pimClient.followSidebar(true);
      if (open) pimClient.open(open);
    }
    lastOwner.current = owner;
    void adoptOwner(queryClient, import.meta.env.PIM_BUILD, owner);
    void adoptV2CacheOwner(owner);
  }, [owner, queryClient]);
  if (error) {
    return (
      <div className="flex h-svh">
        <RouteError error={error} reset={() => refetch()} />
      </div>
    );
  }
  if (!data) return null;
  if (!data.signedIn) return <SignIn session={data} />;
  return children(data.account?.role);
}

/** Live updates from Pim's socket refresh the lists and raise toasts. */
function usePimEvents() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { sessionId } = useParams({ strict: false }) as { sessionId?: string };
  /** Chats deleted since the sidebar snapshot began, so its older pages still loading don't bring them back. */
  const deletedSinceSnapshot = useRef(new Set<string>());

  // Which Pim this is decides whether chats come from the socket of each chat or from snapshots and the Live service; v2's sidebar follows it for as long as the app is open.
  useEffect(() => {
    if (serverGeneration() === "v2") {
      pimClient.followSidebar(true);
    } else {
      void probeServer().then((generation) => {
        if (generation === "v2") pimClient.followSidebar(true);
      });
    }
    return onServerGeneration(() => {
      if (serverGeneration() === "v2") pimClient.followSidebar(true);
    });
  }, []);

  useEffect(() => {
    pimClient.handlers = {
      onActivity: () => {
        queryClient.invalidateQueries({ queryKey: ["sessions"] });
        // A run may have made an agent, written files, or used the browser.
        queryClient.invalidateQueries({ queryKey: ["agents"] });
        queryClient.invalidateQueries({ queryKey: ["files"] });
        queryClient.invalidateQueries({ queryKey: ["browser"] });
        queryClient.invalidateQueries({ queryKey: ["terminal"] });
        // Or made or changed a trigger, such as by scheduling work, or taken one of its runs; whether triggers exist doesn't change.
        for (const part of ["list", "one", "runs"]) {
          queryClient.invalidateQueries({ queryKey: ["triggers", part] });
        }
      },
      onNotification: (notification) => {
        queryClient.invalidateQueries({ queryKey: ["notifications"] });
        // Mentioned in the chat on screen: the chat shows it, with a button to it.
        if (
          notification.kind === "mention" &&
          location.pathname === `/chat/${notification.session}`
        ) {
          return;
        }
        toast(notification.title, {
          icon: (
            <NotificationIcon notification={notification} className="size-8" />
          ),
          description: notification.body,
          action: {
            label: t("view"),
            onClick: () =>
              navigate({
                to: ".",
                search: (prev) => ({ ...prev, panel: "notifications" }),
              }),
          },
        });
      },
      onSessions: () => {
        queryClient.invalidateQueries({ queryKey: ["sessions"] });
        // Coding threads sit under their chats in the same list.
        queryClient.invalidateQueries({ queryKey: ["coding", "threads"] });
        // Reading a chat reads what mentioned you in it.
        queryClient.invalidateQueries({ queryKey: ["notifications"] });
      },
      onTasks: (session) => {
        queryClient.invalidateQueries({ queryKey: ["tasks", session] });
      },
      // Pim v2: the sidebar is a snapshot kept current by the Live service's summaries, one chat's line at a time.
      loadSidebar: async (reason) => {
        deletedSinceSnapshot.current.clear();
        // On initial boot/reload, hydrate the sidebar immediately from IndexedDB + liveCursor
        // so the frame paints in 0ms and catches up over WS (if expired, Live requests "required").
        if (reason !== "required") {
          const cached = await loadCachedSidebar();
          if (cached && cached.sessions.length > 0 && cached.liveCursor) {
            queryClient.setQueryData(["sessions"], cached.sessions);
            pimClient.warmRecent(cached.sessions.slice(0, 5).map((s) => s.id));
            return {
              liveCursor: cached.liveCursor,
              sessions: cached.sessions,
            };
          }
        }
        // The first page is subscribed from at once; the older pages join the list when they land,
        // merged so they bring back neither a chat deleted meanwhile nor a row the live service
        // has since said newer.
        const first = await fetchSidebarFirst();
        queryClient.setQueryData(["sessions"], first.sessions);
        void saveCachedSidebar({
          sessions: first.sessions,
          liveCursor: first.liveCursor,
        });
        pimClient.warmRecent(first.sessions.slice(0, 5).map((s) => s.id));
        void first.rest
          .then((sessions) => {
            let merged: Session[] = [];
            queryClient.setQueryData<Session[]>(["sessions"], (list) => {
              merged = mergeSidebarRest(
                list ?? [],
                sessions,
                deletedSinceSnapshot.current,
              );
              return merged;
            });
            if (merged.length > 0) {
              void saveCachedSidebar({
                sessions: merged,
                liveCursor: pimClient.sidebarCursor ?? first.liveCursor,
              });
            }
          })
          .catch(() => undefined);
        return {
          liveCursor: first.liveCursor,
          sessions: first.sessions,
          rest: first.rest,
        };
      },
      onSidebarDeleted: (chatId) => {
        deletedSinceSnapshot.current.add(chatId);
        let next: Session[] = [];
        queryClient.setQueryData<Session[]>(["sessions"], (list) => {
          next = (list ?? []).filter((session) => session.id !== chatId);
          return next;
        });
        void saveCachedSidebar({
          sessions: next,
          liveCursor: pimClient.sidebarCursor,
        });
      },
      onSidebarSummary: (row) => {
        let next: Session[] = [];
        queryClient.setQueryData<Session[]>(["sessions"], (list) => {
          next = upsertSession(list, sessionOf(row));
          return next;
        });
        void saveCachedSidebar({
          sessions: next,
          liveCursor: pimClient.sidebarCursor,
        });
        // v2 sends no approval events: a chat's line changes when its run parks for an approval or goes on after one, so the approvals are read again then.
        queryClient.invalidateQueries({ queryKey: ["approvals"] });
      },
      onCodingSummary: () =>
        queryClient.invalidateQueries({ queryKey: ["coding", "threads"] }),
      onUnauthorized: () =>
        queryClient.invalidateQueries({ queryKey: ["auth", "session"] }),
      onComputer: () => {
        queryClient.invalidateQueries({ queryKey: ["computer"] });
        queryClient.invalidateQueries({ queryKey: ["files"] });
      },
      onSettings: () => {
        queryClient.invalidateQueries({ queryKey: ["settings"] });
      },
      onVisits: () => {
        queryClient.invalidateQueries({ queryKey: ["visits"] });
        queryClient.invalidateQueries({ queryKey: ["sessions"] });
      },
      // `pim open` in a terminal of the computer: an app opens in a browser tab, the terminal and desktop in the Computer dialog, a file or a computer app in the canvas of its chat.
      onPimOsOpen: (open) => {
        const action = pimOsAction(open);
        if (action.kind === "browser") {
          // Not from a click, so a browser may refuse the tab: the toast is then the way to it.
          if (!window.open(action.url, "_blank", "noopener,noreferrer")) {
            toast(action.url, {
              action: {
                label: t("view"),
                onClick: () =>
                  window.open(action.url, "_blank", "noopener,noreferrer"),
              },
            });
          }
        } else if (action.kind === "dialog") {
          void navigate({
            to: ".",
            search: (prev) => ({ ...prev, ...action.search }) as never,
          });
        } else if (action.kind === "canvas") {
          // PimClient already opens a canvas in the chat it names when that chat is on
          // screen, and keeps any other chat's under that chat. What reaches here for a
          // different chat must not navigate to it: choosing a chat is the person's.
          const target = action.chatId ?? sessionId;
          if (target && target === sessionId) {
            void navigate({
              to: "/chat/$sessionId",
              params: { sessionId: target },
              search: openCanvasTab({}, action.tab) as never,
            });
          }
        }
      },
      onApproval: (approval) => {
        queryClient.invalidateQueries({ queryKey: ["approvals"] });
        if (approval.action === "file_delete" && approval.status === "approved")
          queryClient.invalidateQueries({ queryKey: ["files"] });
        if (
          (approval.action === "update_agent" ||
            approval.action === "manage_connectors" ||
            approval.action === "add_custom_connector") &&
          approval.status === "approved"
        ) {
          queryClient.invalidateQueries({ queryKey: ["agents"] });
          queryClient.invalidateQueries({ queryKey: ["sessions"] });
          if (
            approval.action === "manage_connectors" ||
            approval.action === "add_custom_connector"
          )
            queryClient.invalidateQueries({ queryKey: ["apps"] });
          if (approval.action === "add_custom_connector")
            queryClient.invalidateQueries({ queryKey: ["app-directory"] });
        }
        if (approval.requestedBy) {
          // Someone in a circle asked: their request waits in Sharing.
          queryClient.invalidateQueries({ queryKey: ["guest-activity"] });
          queryClient.invalidateQueries({ queryKey: ["notifications"] });
          if (approval.status !== "pending") return;
          toast(
            t("guestAsked", {
              username: approval.requestedBy.username,
              circle: approval.requestedBy.circleName,
            }),
            {
              description: approval.summary,
              action: {
                label: t("review"),
                // A bot's guest's request waits in Notifications; a circle's, in Sharing.
                onClick: () =>
                  navigate({
                    to: ".",
                    search: (prev) =>
                      approval.requestedBy?.bot !== undefined
                        ? { ...prev, panel: "notifications" }
                        : { ...prev, dialog: "sharing" },
                  }),
              },
            },
          );
          return;
        }
        // The open chat shows it inline; elsewhere, point to its chat (for a team member, the chat it works for).
        const chat = approval.member?.session ?? approval.session;
        if (
          chat === null ||
          approval.status !== "pending" ||
          chat === sessionId
        ) {
          return;
        }
        toast(t("approvalRequested"), {
          description: approval.summary,
          action: {
            label: t("review"),
            onClick: () =>
              navigate({
                to: "/chat/$sessionId",
                params: { sessionId: chat },
              }),
          },
        });
      },
    };
    return () => {
      pimClient.handlers = {};
    };
  }, [queryClient, navigate, t, sessionId]);
}

/**
 * The sidebar beside the page on wider screens. On narrow ones a bar along
 * the bottom takes its place, and its chats list fills the screen over the page.
 */
/** The desktop sidebar's width in pixels, which the person can drag. */
const SIDEBAR_WIDTH = { default: 320, min: 256, max: 480 };

function AppLayout() {
  const { t } = useI18n();
  const { panel } = Route.useSearch();
  // Hiding the sidebar leaves only a button to bring it back. The choice is
  // kept in this browser, so a reload does not reopen the sidebar.
  const [collapsed, setCollapsedState] = useState(() => {
    try {
      return localStorage.getItem("pim-sidebar-collapsed") === "1";
    } catch {
      return false;
    }
  });
  const toggleCollapsed = () => {
    setCollapsedState(!collapsed);
    try {
      if (collapsed) localStorage.removeItem("pim-sidebar-collapsed");
      else localStorage.setItem("pim-sidebar-collapsed", "1");
    } catch {}
  };
  const [sidebarWidth, setSidebarWidth] = useStoredSize(
    "pim-sidebar-width",
    SIDEBAR_WIDTH.default,
  );
  const sidebar = useRef<HTMLElement>(null);
  const [listOpen, setListOpen] = useState(false);
  // Anything that shows another panel, such as a notification's View, shows its list.
  const [listedPanel, setListedPanel] = useState(panel);
  if (listedPanel !== panel) {
    setListedPanel(panel);
    setListOpen(true);
  }
  const awaitingApproval = useAwaitingApproval();
  usePimEvents();

  return (
    <div className="flex h-svh w-full overflow-hidden">
      {/* As wide as the person last made it */}
      <div className="relative hidden shrink-0 md:flex">
        <aside
          ref={sidebar}
          inert={collapsed}
          style={{ width: collapsed ? 0 : sidebarWidth }}
          className={cn(
            "shrink-0 overflow-hidden border-sidebar-border transition-[width] duration-200",
            !collapsed && "border-r",
          )}
        >
          <div className="h-full" style={{ width: sidebarWidth }}>
            <AppSidebar onToggleCollapse={toggleCollapsed} />
          </div>
        </aside>
        {collapsed ? (
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-label={t("toggleSidebar")}
            title={t("toggleSidebar")}
            className="absolute top-3 left-2 z-20 flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground"
          >
            <PanelLeft className="size-4.5" />
          </button>
        ) : (
          <ResizeHandle
            label={t("resizeSidebar")}
            edge="right"
            value={sidebarWidth}
            min={SIDEBAR_WIDTH.min}
            max={SIDEBAR_WIDTH.max}
            step={16}
            onChange={setSidebarWidth}
            onReset={() => setSidebarWidth(null)}
            fromPointer={(x) =>
              x - (sidebar.current?.getBoundingClientRect().left ?? 0)
            }
          />
        )}
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        {listOpen && (
          <div className="flex min-h-0 flex-1 flex-col bg-sidebar text-sidebar-foreground md:hidden">
            <ChatsPanel
              awaitingApproval={awaitingApproval}
              onNavigate={() => setListOpen(false)}
            />
          </div>
        )}

        {/* Stays mounted under a list, so going back finds the page as it was. */}
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col",
            listOpen && "hidden md:flex",
            // Room for the button that shows the sidebar again.
            collapsed && "md:pl-12",
          )}
        >
          <Outlet />
        </div>

        <MobileNav
          list={listOpen}
          onShowList={() => setListOpen(true)}
          onHideList={() => setListOpen(false)}
        />
      </div>
      <AppDialogs />
      <CommandPalette onToggleSidebar={toggleCollapsed} />
    </div>
  );
}

function AppDialogs() {
  const { dialog, tab, agent, prompt, tag, terminal } = Route.useSearch();
  const { sessionId } = useParams({ strict: false }) as { sessionId?: string };
  const navigate = useNavigate();
  const close = (open: boolean) => {
    if (open) return;
    navigate({
      to: ".",
      search: ({
        dialog: _,
        tab: __,
        agent: ___,
        prompt: ____,
        tag: _____,
        terminal: ______,
        session: _______,
        pane: ________,
        ...rest
      }) => rest,
      replace: true,
    });
  };
  return (
    <>
      <SettingsDialog
        open={dialog === "settings"}
        tab={tab}
        onOpenChange={close}
      />
      <Suspense fallback={null}>
        <SharingDialog open={dialog === "sharing"} onOpenChange={close} />
        <DiscoverDialog open={dialog === "discover"} onOpenChange={close} />
        <AppsDialog open={dialog === "apps"} onOpenChange={close} />
        <McpDialog open={dialog === "mcp"} onOpenChange={close} />
        <NewChatDialog
          open={dialog === "new-chat"}
          agent={agent}
          prompt={prompt}
          tag={tag}
          onOpenChange={close}
        />
        <ComputerDialog
          open={dialog === "computer" || dialog === "terminal"}
          initialTerminal={dialog === "terminal" || terminal === 1}
          chat={sessionId}
          onOpenChange={close}
        />
        <AgentsDialog
          open={dialog === "agents"}
          agent={agent}
          onOpenChange={close}
        />
      </Suspense>
    </>
  );
}
