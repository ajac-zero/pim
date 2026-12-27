import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { AlertDialog, Dialog } from "radix-ui";
import { type FormEvent, type ReactNode, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { AppIcon } from "~/components/app-icon";
import { useI18n } from "~/components/i18n";
import {
  ExternalLink,
  ImageIcon,
  ListFilter,
  Plus,
  Search,
  Trash2,
  Unplug,
  X,
} from "~/components/icons";
import { LoadFailed } from "~/components/load-failed";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { useReturnFocus } from "~/hooks/use-return-focus";
import {
  type Agent,
  APP_CATEGORIES,
  type AppCategory,
  admin,
  type ConnectedApp,
  type DirectoryApp,
  pim,
} from "~/lib/pim-api";
import {
  accountQuery,
  agentsQuery,
  appDirectoryQuery,
  appsQuery,
  connectorDetailQuery,
} from "~/lib/queries";
import { cn } from "~/lib/utils";

type Category = AppCategory | "other";

const CATEGORY_LABELS = {
  productivity: "appCategoryProductivity",
  meetings: "appCategoryMeetings",
  development: "appCategoryDevelopment",
  data: "appCategoryData",
  finance: "appCategoryFinance",
  customers: "appCategoryCustomers",
  websites: "appCategoryWebsites",
  automation: "appCategoryAutomation",
  research: "appCategoryResearch",
  media: "appCategoryMedia",
  other: "appCategoryOther",
} as const;

const CATEGORIES: readonly Category[] = [...APP_CATEGORIES, "other"];

/** A connector this Pim offers with your connection to it, or a connection to one it no longer offers. */
type Row = { app: DirectoryApp | null; connection: ConnectedApp | undefined };

/** A server as it is shown: its host alone, since the rest of an address can hold a key. */
const serverHost = (url: string) =>
  URL.canParse(url) ? new URL(url).host : "";

/** A connector is connected once its sign-in succeeds, not while it waits for one or after one failed. */
const isConnected = ({ connection }: Row) =>
  connection !== undefined &&
  connection.state !== "authenticating" &&
  connection.state !== "failed";

/**
 * The connectors this Pim offers, as a dialog over whatever is open, each with
 * your connection to it: you connect a connector once, and every agent of yours
 * that lists it works with it. Connectors you connected that it no longer offers
 * can only be disconnected here. The admin adds connectors of their own, and takes
 * them out.
 *
 * The dialog keeps its height: its search and filters stay put while the
 * cards, grouped by category, scroll beneath them.
 */
export function AppsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const focus = useReturnFocus();
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/30 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <Dialog.Content
          {...focus}
          className="fixed inset-0 z-50 flex flex-col overflow-hidden bg-background data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 sm:inset-auto sm:top-1/2 sm:left-1/2 sm:h-[min(800px,calc(100dvh-2rem))] sm:w-[calc(100%-2rem)] sm:max-w-5xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl sm:border sm:shadow-xl"
        >
          <Apps />
          <Dialog.Close className="absolute top-4 right-4 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
            <X className="size-4" />
            <span className="sr-only">{t("close")}</span>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Apps() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { data: account } = useQuery(accountQuery());
  const isAdmin = account?.role === "admin";
  const {
    data: directory,
    error: directoryError,
    refetch: refetchDirectory,
  } = useQuery(appDirectoryQuery());
  const {
    data: connections,
    error: connectionsError,
    refetch: refetchConnections,
  } = useQuery({
    ...appsQuery(),
    // A sign-in finishes in another tab: look again until it has.
    refetchInterval: (query) =>
      query.state.data?.some((app) => app.state === "authenticating")
        ? 3000
        : false,
    refetchOnWindowFocus: "always",
  });
  const { data: agents } = useQuery(agentsQuery());
  // The connection whose details are open, and what waits to be confirmed.
  const [detailsOf, setDetailsOf] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Confirmation | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [onlyConnected, setOnlyConnected] = useState(false);
  const [category, setCategory] = useState<Category | null>(null);
  const [creating, setCreating] = useState(false);
  // The admin's connector whose icon they're changing.
  const [changingIcon, setChangingIcon] = useState<DirectoryApp | null>(null);
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["apps"] });
    queryClient.invalidateQueries({ queryKey: ["permissions"] });
  };
  const onError = (error: Error) => toast.error(error.message);
  const connect = useMutation({
    mutationFn: (app: DirectoryApp) => pim.connectApp(app.ref),
    onSuccess: (result) => {
      refresh();
      if (result.authUrl) window.open(result.authUrl, "_blank", "noopener");
      else if (result.state === "failed") {
        toast.error(result.error ?? t("appFailed"));
      } else toast.success(t("appConnected"));
    },
    onError,
  });
  const disconnect = useMutation({
    mutationFn: (app: ConnectedApp) => pim.removeApp(app.id),
    onSuccess: (_result, app) => {
      refresh();
      toast.success(t("appRemoved", { name: app.name }));
    },
    onError,
  });
  const unlist = useMutation({
    mutationFn: (app: DirectoryApp) =>
      admin.removeApp(app.ref.slice(app.ref.indexOf("/") + 1)),
    onSuccess: (_result, app) => {
      queryClient.invalidateQueries({ queryKey: ["app-directory"] });
      toast.success(t("appUnlisted", { name: app.name }));
    },
    onError,
  });

  const connectionTo = (app: DirectoryApp) =>
    connections?.find((candidate) => candidate.app === app.ref);
  // Connecting again replaces the connection: with tools chosen for it, that is asked first.
  const askConnect = (app: DirectoryApp) => {
    if (!connectionTo(app)?.tools.length) return connect.mutate(app);
    setConfirming({
      title: t("reconnectTitle", { name: app.name }),
      body: t("reconnectConfirm"),
      action: t("reconnect"),
      run: () => connect.mutate(app),
    });
  };
  const askDisconnect = (connection: ConnectedApp) =>
    setConfirming({
      title: t("disconnectTitle", { name: connection.name }),
      body: t("disconnectConfirm"),
      action: t("disconnect"),
      run: () => disconnect.mutate(connection),
    });
  const askUnlist = (app: DirectoryApp) =>
    setConfirming({
      title: t("unlistTitle", { name: app.name }),
      body: t("unlistConfirm"),
      action: t("removeFromPim"),
      run: () => unlist.mutate(app),
    });
  const usedBy = (connection: ConnectedApp | undefined) =>
    agents?.filter((agent) => connection?.agents.includes(agent.id)) ?? [];
  const details = connections?.find((candidate) => candidate.id === detailsOf);
  const busy = connect.isPending || disconnect.isPending || unlist.isPending;

  const rows: Row[] = [
    ...(directory ?? []).map((app) => ({
      app,
      connection: connectionTo(app),
    })),
    ...(connections ?? [])
      .filter((connection) => connection.app === null)
      .map((connection) => ({ app: null, connection })),
  ];
  const categoryOf = (row: Row): Category => row.app?.category ?? "other";
  const label = (category: Category) => t(CATEGORY_LABELS[category]);
  // Every word of the search, in its name, description or category.
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (row: Row) => {
    const text = [
      row.app?.name ?? row.connection?.name,
      row.app?.description,
      label(categoryOf(row)),
    ]
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  };
  const found = rows.filter(
    (row) => matches(row) && (!onlyConnected || isConnected(row)),
  );
  const counts = new Map<Category, number>();
  for (const row of found) {
    counts.set(categoryOf(row), (counts.get(categoryOf(row)) ?? 0) + 1);
  }
  // The categories this Pim has connectors in, whatever the search.
  const offered = CATEGORIES.filter((candidate) =>
    rows.some((row) => categoryOf(row) === candidate),
  );
  // Yours first, whatever their category; the rest by category.
  const inCategory = found.filter(
    (row) => category === null || categoryOf(row) === category,
  );
  const sections = [
    {
      id: "yours",
      title: t("yourConnections"),
      rows: inCategory.filter((row) => row.connection),
    },
    ...CATEGORIES.map((candidate) => ({
      id: candidate,
      title: label(candidate),
      rows: inCategory.filter(
        (row) => !row.connection && categoryOf(row) === candidate,
      ),
    })),
  ].filter((section) => section.rows.length > 0);
  const connectedCount = rows.filter(isConnected).length;
  const filtered = onlyConnected || category !== null;
  const loading = !directory || !connections;
  const loadError = directoryError ?? connectionsError;

  return (
    <>
      <div className="@container w-full shrink-0 px-6 pt-6 sm:px-8 sm:pt-8">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pr-8">
          <Dialog.Title className="font-semibold text-xl">
            {t("connectedApps")}
          </Dialog.Title>
          {isAdmin && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setCreating(true)}
            >
              <Plus /> {t("createApp")}
            </Button>
          )}
        </div>
        <Dialog.Description className="mt-1 text-muted-foreground text-sm">
          {t("connectedAppsDescription")}
        </Dialog.Description>
        <div className="mt-5 mb-4 flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={search}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("searchApps")}
              aria-label={t("searchApps")}
              className="pl-9"
            />
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size="icon-lg"
                className={cn(
                  "relative shrink-0 rounded-xl",
                  filtered && "border-foreground/40 bg-accent",
                )}
                aria-label={[
                  t("filterApps"),
                  onlyConnected && t("appsShowConnected"),
                  category && label(category),
                ]
                  .filter(Boolean)
                  .join(": ")}
              >
                <ListFilter />
                {filtered && (
                  <span className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-primary" />
                )}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuLabel className="text-muted-foreground text-xs">
                {t("appsShow")}
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={onlyConnected ? "connected" : "all"}
                onValueChange={(value) =>
                  setOnlyConnected(value === "connected")
                }
              >
                {[
                  { value: "all", text: t("appsShowAll"), count: rows.length },
                  {
                    value: "connected",
                    text: t("appsShowConnected"),
                    count: connectedCount,
                  },
                ].map((option) => (
                  <DropdownMenuRadioItem
                    key={option.value}
                    value={option.value}
                  >
                    <span className="flex-1">{option.text}</span>
                    <span className="text-muted-foreground text-xs tabular-nums">
                      {option.count}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              {offered.length > 1 && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="text-muted-foreground text-xs">
                    {t("appsByCategory")}
                  </DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={category ?? "all"}
                    onValueChange={(value) =>
                      setCategory(value === "all" ? null : (value as Category))
                    }
                  >
                    {[null, ...offered].map((candidate) => {
                      const count =
                        candidate === null
                          ? found.length
                          : (counts.get(candidate) ?? 0);
                      return (
                        <DropdownMenuRadioItem
                          key={candidate ?? "all"}
                          value={candidate ?? "all"}
                          className={cn(count === 0 && "text-muted-foreground")}
                        >
                          <span className="flex-1 truncate">
                            {candidate === null
                              ? t("allCategories")
                              : label(candidate)}
                          </span>
                          <span className="text-muted-foreground text-xs tabular-nums">
                            {count}
                          </span>
                        </DropdownMenuRadioItem>
                      );
                    })}
                  </DropdownMenuRadioGroup>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto border-t scrollbar-thin">
        <div className="@container w-full px-6 pb-8 sm:px-8">
          {loading && loadError ? (
            <LoadFailed
              error={loadError}
              onRetry={() => {
                void refetchDirectory();
                void refetchConnections();
              }}
            />
          ) : loading ? (
            <p role="status" className="py-6 text-muted-foreground text-sm">
              {t("loading")}
            </p>
          ) : rows.length === 0 ? (
            <p className="py-6 text-muted-foreground text-sm">
              {t("noAppsOffered")}
            </p>
          ) : sections.length === 0 ? (
            <p className="py-6 text-muted-foreground text-sm">
              {onlyConnected && words.length === 0
                ? t("noConnectedApps")
                : t("noAppsMatch")}
            </p>
          ) : (
            sections.map((section) => (
              <section key={section.id} aria-labelledby={`apps-${section.id}`}>
                <h2
                  id={`apps-${section.id}`}
                  className="sticky top-0 z-10 flex items-baseline gap-2 bg-background pt-5 pb-2 font-medium text-muted-foreground text-xs uppercase tracking-wide"
                >
                  {section.title}
                  <span className="tabular-nums opacity-70">
                    {section.rows.length}
                  </span>
                </h2>
                <ul className="grid @xl:grid-cols-2 @3xl:grid-cols-3 @6xl:grid-cols-4 grid-cols-1 gap-3">
                  {section.rows.map((row) => (
                    <AppCard
                      key={row.app?.ref ?? row.connection?.id}
                      row={row}
                      usedBy={usedBy(row.connection).map((agent) => agent.name)}
                      isAdmin={isAdmin}
                      busy={busy}
                      onConnect={askConnect}
                      onDetails={(connection) => setDetailsOf(connection.id)}
                      onDisconnect={askDisconnect}
                      onChangeIcon={setChangingIcon}
                      onUnlist={askUnlist}
                    />
                  ))}
                </ul>
              </section>
            ))
          )}
        </div>
      </div>
      <AppDialog
        title={details?.name ?? ""}
        open={details !== undefined}
        onOpenChange={(open) => !open && setDetailsOf(null)}
      >
        {details && (
          <ConnectorDetails
            connection={details}
            app={directory?.find((app) => app.ref === details.app)}
            usedBy={usedBy(details)}
            busy={busy}
            onReconnect={askConnect}
            onDisconnect={askDisconnect}
          />
        )}
      </AppDialog>
      <ConfirmDialog
        confirmation={confirming}
        onClose={() => setConfirming(null)}
        fallback={() => search.current}
      />
      <AppDialog
        title={t("createApp")}
        open={creating}
        onOpenChange={setCreating}
      >
        <CreateAppForm onDone={() => setCreating(false)} />
      </AppDialog>
      <AppDialog
        title={
          changingIcon
            ? t("changeAppIconNamed", { name: changingIcon.name })
            : ""
        }
        open={changingIcon !== null}
        onOpenChange={(open) => !open && setChangingIcon(null)}
      >
        {changingIcon && (
          <AppIconForm
            app={changingIcon}
            onDone={() => setChangingIcon(null)}
          />
        )}
      </AppDialog>
    </>
  );
}

/**
 * One connector as a card: its logo, what it does, your connection, and what you
 * can do with it. One whose sign-in failed or was revoked says why, and
 * connects again.
 */
export function AppCard({
  row: { app, connection },
  usedBy,
  isAdmin,
  busy,
  onConnect,
  onDetails,
  onDisconnect,
  onChangeIcon,
  onUnlist,
}: {
  row: Row;
  /** The names of your agents that work with it. */
  usedBy: string[];
  isAdmin: boolean;
  busy: boolean;
  onConnect: (app: DirectoryApp) => void;
  onDetails: (connection: ConnectedApp) => void;
  onDisconnect: (connection: ConnectedApp) => void;
  onChangeIcon: (app: DirectoryApp) => void;
  onUnlist: (app: DirectoryApp) => void;
}) {
  const { t } = useI18n();
  const name = app?.name ?? connection?.name ?? "";
  const state = connection?.state;
  const adminActions = isAdmin && app?.custom;
  return (
    <li className="flex flex-col gap-2 rounded-xl border bg-card p-3.5 transition-colors hover:border-foreground/20">
      <div className="flex items-center gap-3">
        <AppIcon name={name} icon={app?.icon} className="size-9 text-sm" />
        <h3 className="min-w-0 flex-1 truncate font-medium text-sm">{name}</h3>
        {connection?.authUrl && state === "authenticating" && (
          <Button variant="outline" size="sm" asChild>
            <a href={connection.authUrl} target="_blank" rel="noopener">
              {t("signIn")} <ExternalLink />
            </a>
          </Button>
        )}
        {app && (!connection || state === "failed") && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => onConnect(app)}
          >
            {state === "failed" ? t("reconnect") : t("connect")}
          </Button>
        )}
      </div>
      <p className="line-clamp-2 text-muted-foreground text-xs leading-relaxed">
        {app
          ? app.description || serverHost(app.url ?? "")
          : t("appNoLongerOffered")}
      </p>
      {state === "failed" && connection?.error && (
        <p className="line-clamp-2 text-destructive text-xs leading-relaxed">
          {connection.error}
        </p>
      )}
      {(connection || adminActions) && (
        <div className="mt-auto flex flex-wrap items-center gap-1 border-t pt-2">
          <span className="flex min-w-0 flex-auto items-center gap-1.5 text-muted-foreground text-xs">
            {connection && (
              <>
                <StatusPill connection={connection} />
                {state === "ready" && (
                  <span className="shrink-0">
                    {t("toolCount", { count: connection.tools.length })} ·
                  </span>
                )}
                <span
                  className="truncate"
                  title={usedBy.join(", ") || undefined}
                >
                  {usedBy.length > 0
                    ? t("appUsedBy", { agents: usedBy.join(", ") })
                    : t("appUnused")}
                </span>
              </>
            )}
          </span>
          {/* Together, so a long status moves them to their own line. */}
          <span className="ml-auto flex items-center gap-1">
            {connection && (
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground text-xs"
                aria-label={t("connectorDetailsNamed", { name })}
                onClick={() => onDetails(connection)}
              >
                {t("connectorDetails")}
              </Button>
            )}
            {adminActions && (
              <>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  aria-label={t("changeAppIconNamed", { name })}
                  title={t("changeAppIconNamed", { name })}
                  onClick={() => onChangeIcon(app)}
                >
                  <ImageIcon />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  aria-label={t("unlistAppNamed", { name })}
                  title={t("unlistAppNamed", { name })}
                  disabled={busy}
                  onClick={() => onUnlist(app)}
                >
                  <Trash2 />
                </Button>
              </>
            )}
            {connection && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground"
                aria-label={t("removeAppNamed", { name })}
                title={t("removeAppNamed", { name })}
                disabled={busy}
                onClick={() => onDisconnect(connection)}
              >
                <Unplug />
              </Button>
            )}
          </span>
        </div>
      )}
    </li>
  );
}

/** How a connection stands, in words and color. */
function StatusPill({ connection }: { connection: ConnectedApp }) {
  const { t } = useI18n();
  const { state, error } = connection;
  return (
    <span
      className={cn(
        "shrink-0 rounded-full px-1.5 py-px text-[10px]",
        state === "ready"
          ? "bg-success/12 text-success"
          : state === "failed"
            ? "bg-destructive/10 text-destructive"
            : "bg-muted",
      )}
      title={error ?? undefined}
    >
      {state === "ready"
        ? t("appReady")
        : state === "authenticating"
          ? t("appNeedsSignIn")
          : state === "failed"
            ? t("appFailed")
            : t("appConnecting")}
    </span>
  );
}

/** One connection: how it stands, who works with it, and the tools its server reported. */
function ConnectorDetails({
  connection,
  app,
  usedBy,
  busy,
  onReconnect,
  onDisconnect,
}: {
  connection: ConnectedApp;
  /** Its entry in the directory; none once this Pim stops offering it. */
  app: DirectoryApp | undefined;
  usedBy: Agent[];
  busy: boolean;
  onReconnect: (app: DirectoryApp) => void;
  onDisconnect: (connection: ConnectedApp) => void;
}) {
  const { t } = useI18n();
  const {
    data: detail,
    error,
    refetch,
  } = useQuery(connectorDetailQuery(connection.id, connection.state));
  const ready = connection.state === "ready";
  const host = serverHost(connection.url);
  const term = "text-muted-foreground text-[13px]";
  return (
    <div className="space-y-4 text-sm">
      <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-2">
        <dt className={term}>{t("connectorStatus")}</dt>
        <dd>
          <StatusPill connection={connection} />
        </dd>
        {host && (
          <>
            <dt className={term}>{t("connectorServer")}</dt>
            <dd className="break-all">{host}</dd>
          </>
        )}
        {detail && (
          <>
            <dt className={term}>{t("connectorSignIn")}</dt>
            <dd>
              {t(
                detail.hasCredential
                  ? "connectorCredentialStored"
                  : ready
                    ? "connectorNoCredential"
                    : "connectorNotSignedIn",
              )}
            </dd>
          </>
        )}
        <dt className={term}>{t("connectorUsedBy")}</dt>
        <dd className="flex flex-wrap gap-x-3">
          {usedBy.length === 0
            ? t("appUnused")
            : usedBy.map((agent) => (
                <Link
                  key={agent.id}
                  to="."
                  search={(prev) => ({
                    ...prev,
                    dialog: "agents",
                    agent: agent.id,
                  })}
                  className="underline underline-offset-2"
                >
                  {agent.name}
                </Link>
              ))}
        </dd>
      </dl>
      {connection.error && (
        <p role="alert" className="break-words text-destructive text-xs">
          {connection.error}
        </p>
      )}
      <section aria-label={t("connectorTools")} className="space-y-2">
        <h3 className={term}>{t("connectorTools")}</h3>
        {!detail ? (
          error ? (
            <LoadFailed error={error} onRetry={() => void refetch()} />
          ) : (
            <p role="status" className="text-muted-foreground">
              {t("loading")}
            </p>
          )
        ) : detail.discoveredTools.length === 0 ? (
          <p className="text-muted-foreground">
            {t(ready ? "connectorNoTools" : "connectorToolsLater")}
          </p>
        ) : (
          <>
            <ul className="divide-y rounded-xl border">
              {detail.discoveredTools.map((tool) => (
                <li key={tool.name} className="px-3 py-2">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="break-all font-mono text-[13px]">
                      {tool.name}
                    </span>
                    {(tool.annotations?.destructiveHint ||
                      tool.annotations?.readOnlyHint) && (
                      <span className="rounded-full bg-secondary px-2 text-[11px] text-muted-foreground">
                        {t(
                          tool.annotations.destructiveHint
                            ? "destructiveTool"
                            : "readOnlyTool",
                        )}
                      </span>
                    )}
                  </span>
                  {tool.description && (
                    <span className="block text-muted-foreground text-xs">
                      {tool.description}
                    </span>
                  )}
                </li>
              ))}
            </ul>
            <p className="text-muted-foreground text-xs">
              {t("connectorToolsHint")}
            </p>
          </>
        )}
      </section>
      <div className="flex flex-wrap justify-end gap-2 border-t pt-4">
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => onDisconnect(connection)}
        >
          {t("disconnect")}
        </Button>
        {app && !ready && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => onReconnect(app)}
          >
            {t("reconnect")}
          </Button>
        )}
        {connection.authUrl && connection.state === "authenticating" && (
          <Button size="sm" asChild>
            <a href={connection.authUrl} target="_blank" rel="noopener">
              {t("signIn")} <ExternalLink />
            </a>
          </Button>
        )}
      </div>
    </div>
  );
}

/** Something that can't be undone, waiting for the person's yes. */
type Confirmation = {
  title: string;
  body: string;
  action: string;
  run: () => void;
};

function ConfirmDialog({
  confirmation,
  onClose,
  fallback,
}: {
  confirmation: Confirmation | null;
  onClose: () => void;
  /** Where the focus goes when what asked is gone. */
  fallback: () => HTMLElement | null;
}) {
  const { t } = useI18n();
  const focus = useReturnFocus(fallback);
  return (
    <AlertDialog.Root
      open={confirmation !== null}
      onOpenChange={(open) => !open && onClose()}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="fixed inset-0 z-50 bg-black/30 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <AlertDialog.Content
          {...focus}
          className="fixed inset-x-0 bottom-0 z-50 rounded-t-2xl bg-background p-5 shadow-xl data-[state=open]:animate-in data-[state=open]:fade-in-0 sm:inset-x-auto sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:w-[calc(100%-2rem)] sm:max-w-md sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl sm:border sm:p-6"
        >
          <AlertDialog.Title className="font-semibold text-lg">
            {confirmation?.title}
          </AlertDialog.Title>
          <AlertDialog.Description className="mt-2 text-muted-foreground text-sm">
            {confirmation?.body}
          </AlertDialog.Description>
          <div className="mt-5 flex justify-end gap-2">
            <AlertDialog.Cancel asChild>
              <Button variant="ghost" size="sm">
                {t("cancel")}
              </Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action asChild>
              <Button variant="secondary" size="sm" onClick={confirmation?.run}>
                {confirmation?.action}
              </Button>
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

/** A dialog for the admin's forms and a connection's details. */
function AppDialog({
  title,
  open,
  onOpenChange,
  children,
}: {
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const focus = useReturnFocus();
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/30 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <Dialog.Content
          {...focus}
          aria-describedby={undefined}
          className="fixed inset-x-0 bottom-0 z-50 max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-t-2xl bg-background p-5 shadow-xl data-[state=open]:animate-in data-[state=open]:fade-in-0 max-sm:data-[state=open]:slide-in-from-bottom-4 sm:inset-x-auto sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:w-[calc(100%-2rem)] sm:max-w-lg sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl sm:border sm:p-6"
        >
          <Dialog.Title className="mb-4 pr-8 font-semibold text-lg">
            {title}
          </Dialog.Title>
          {children}
          <Dialog.Close className="absolute top-4 right-4 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
            <X className="size-4" />
            <span className="sr-only">{t("close")}</span>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** The admin gives a connector they added another icon, or empties it to use its site's again. */
function AppIconForm({
  app,
  onDone,
}: {
  app: DirectoryApp;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const hint = useId();
  const [icon, setIcon] = useState(
    app.icon?.startsWith("https://") ? app.icon : "",
  );
  const change = useMutation({
    mutationFn: () =>
      admin.setAppIcon(app.ref.slice(app.ref.indexOf("/") + 1), icon),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["app-directory"] });
      toast.success(t("appIconChanged", { name: app.name }));
      onDone();
    },
    onError: (error) => toast.error(error.message),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    change.mutate();
  };
  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="space-y-1">
        <label
          htmlFor={`${hint}-input`}
          className="block text-[13px] text-muted-foreground"
        >
          {t("appIcon")}
        </label>
        <Input
          id={`${hint}-input`}
          value={icon}
          onChange={(event) => setIcon(event.target.value)}
          placeholder="https://github.com/favicon.ico"
          type="url"
          pattern="https://.*"
          autoFocus
          aria-describedby={hint}
        />
        <p id={hint} className="text-muted-foreground text-xs">
          {t("appIconHint")}
        </p>
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onDone}>
          {t("cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={change.isPending}>
          {t("save")}
        </Button>
      </div>
    </form>
  );
}

/** The admin adds a connector everyone on this Pim can connect: a remote MCP server. */
function CreateAppForm({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const hint = useId();
  const [app, setApp] = useState({
    name: "",
    description: "",
    url: "",
    icon: "",
    category: "" as AppCategory | "",
  });
  const create = useMutation({
    mutationFn: () => admin.addApp(app),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["app-directory"] });
      toast.success(t("appAdded", { name: app.name }));
      onDone();
    },
    onError: (error) => toast.error(error.message),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    create.mutate();
  };
  return (
    <form onSubmit={submit} className="space-y-3">
      <p className="text-[13px] text-muted-foreground">{t("createAppHint")}</p>
      <label className="block space-y-1">
        <span className="text-[13px] text-muted-foreground">
          {t("appName")}
        </span>
        <Input
          value={app.name}
          onChange={(event) => setApp({ ...app, name: event.target.value })}
          placeholder="Linear"
          maxLength={40}
          required
        />
      </label>
      <label className="block space-y-1">
        <span className="text-[13px] text-muted-foreground">
          {t("appDescription")}
        </span>
        <Input
          value={app.description}
          onChange={(event) =>
            setApp({ ...app, description: event.target.value })
          }
          placeholder={t("appDescriptionPlaceholder")}
          maxLength={280}
        />
      </label>
      <label className="block space-y-1">
        <span className="text-[13px] text-muted-foreground">{t("appUrl")}</span>
        <Input
          value={app.url}
          onChange={(event) => setApp({ ...app, url: event.target.value })}
          placeholder="https://mcp.linear.app/mcp"
          type="url"
          pattern="https://.*"
          required
        />
      </label>
      <div className="space-y-1">
        <span
          id={`${hint}-category`}
          className="block text-[13px] text-muted-foreground"
        >
          {t("appCategory")}
        </span>
        <Select
          value={app.category || "other"}
          onValueChange={(value) =>
            setApp({
              ...app,
              category: value === "other" ? "" : (value as AppCategory),
            })
          }
        >
          <SelectTrigger
            className="w-full"
            aria-labelledby={`${hint}-category`}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper">
            {CATEGORIES.map((category) => (
              <SelectItem key={category} value={category}>
                {t(CATEGORY_LABELS[category])}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <label className="block space-y-1">
          <span className="text-[13px] text-muted-foreground">
            {t("appIcon")}
          </span>
          <Input
            value={app.icon}
            onChange={(event) => setApp({ ...app, icon: event.target.value })}
            placeholder="https://github.com/favicon.ico"
            type="url"
            pattern="https://.*"
            aria-describedby={hint}
          />
        </label>
        <p id={hint} className="text-muted-foreground text-xs">
          {t("appIconHint")}
        </p>
      </div>
      <div className="flex justify-end gap-2 pt-1">
        <Button type="button" variant="ghost" size="sm" onClick={onDone}>
          {t("cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={create.isPending}>
          {t("addApp")}
        </Button>
      </div>
    </form>
  );
}
