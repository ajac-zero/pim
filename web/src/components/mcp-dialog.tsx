import { redactSecrets } from "@pim/shared/redact";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Dialog } from "radix-ui";
import { type Ref, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AppIcon } from "~/components/app-icon";
import { CreateAppForm } from "~/components/apps-dialog";
import { useI18n } from "~/components/i18n";
import {
  ArrowLeft,
  ExternalLink,
  Plus,
  Search,
  Unplug,
  X,
} from "~/components/icons";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { defaultAgent } from "~/lib/agents";
import { type ConnectedApp, type DirectoryApp, pim } from "~/lib/pim-api";
import {
  accountQuery,
  agentPermissionsQuery,
  agentsQuery,
  appDirectoryQuery,
  appsQuery,
} from "~/lib/queries";
import { cn } from "~/lib/utils";

/**
 * Your MCP servers, as a dialog over whatever is open: the ones you connected
 * with where each stands, and beside it (on narrow screens, in its place) one
 * server's tools and actions, or the servers you can add. It works on the same
 * connections as Connectors, through the same API; connectors Pim implements
 * itself aren't MCP servers and stay there.
 */
export function McpDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/30 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <Dialog.Content className="fixed inset-0 z-50 flex flex-col overflow-clip bg-background data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 sm:inset-auto sm:top-1/2 sm:left-1/2 sm:h-[min(720px,calc(100dvh-2rem))] sm:w-[calc(100%-2rem)] sm:max-w-4xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:flex-row sm:rounded-2xl sm:border sm:shadow-xl">
          <McpServers />
          <Dialog.Close className="absolute top-4 right-4 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
            <X className="size-4" />
            <span className="sr-only">{t("close")}</span>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** What the right side shows: a connection by its id, the servers to add, or (null) the default, which narrow screens leave for the list. */
type View = string | "add" | null;

function McpServers() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { data: account } = useQuery(accountQuery());
  const directoryQuery = useQuery(appDirectoryQuery());
  // A sign-in finishes in another tab, so the list looks again while one waits and when you come back.
  const connectionsQuery = useQuery({
    ...appsQuery(),
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    refetchInterval: (query) =>
      query.state.data?.some((c) => c.state === "authenticating")
        ? 3_000
        : false,
  });
  const { data: agents } = useQuery(agentsQuery());
  const [view, setView] = useState<View>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Where focus goes once the next render has shown it: what was focused is hidden or gone.
  const focusNext = useRef<"heading" | { item: string } | "add" | null>(null);
  useEffect(() => {
    const next = focusNext.current;
    if (!next) return;
    focusNext.current = null;
    if (next === "heading") heading.current?.focus();
    else if (next === "add") addButton.current?.focus();
    else {
      const item = list.current?.querySelector<HTMLButtonElement>(
        `[data-server="${CSS.escape(next.item)}"]`,
      );
      (item ?? addButton.current)?.focus();
    }
  });

  const directory = directoryQuery.data;
  // A connector Pim implements itself has no server address.
  const servers = connectionsQuery.data?.filter((c) => c.url !== "");
  const loaded = !!directory && !!servers;
  const failed = directoryQuery.isError || connectionsQuery.isError;
  const entryOf = (connection: ConnectedApp) =>
    directory?.find((app) => app.ref === connection.app);
  const chosen = servers?.find((c) => c.id === view);
  // A server that was disconnected, here or elsewhere, leaves the default.
  const current: View = view === "add" || chosen ? view : null;
  const shown = chosen ?? (current === null ? servers?.[0] : undefined);

  const show = (next: View) => {
    setView(next);
    // On narrow screens the list gives way to what was chosen.
    if (!window.matchMedia("(min-width: 40rem)").matches) {
      focusNext.current = "heading";
    }
  };
  const back = () => {
    focusNext.current =
      current && current !== "add" ? { item: current } : "add";
    setView(null);
  };

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["permissions"] });
    return queryClient.invalidateQueries({ queryKey: ["apps"] });
  };
  const onError = (error: Error) => toast.error(redactSecrets(error.message));
  const connect = useMutation({
    mutationFn: (app: DirectoryApp) => pim.connectApp(app.ref),
    onSuccess: async (result) => {
      // Before the list reloads, while the browser still takes this for the click.
      if (result.authUrl) window.open(result.authUrl, "_blank", "noopener");
      await refresh();
      // The button that was pressed is gone, so focus follows to the server.
      setView(result.id);
      focusNext.current = "heading";
      // A server that needs no sign-in can answer `ready` with why its tools couldn't be read.
      if (result.error || result.state === "failed") {
        toast.error(redactSecrets(result.error ?? t("appFailed")));
      } else if (!result.authUrl) toast.success(t("appConnected"));
    },
    onError: (error) => {
      // Connecting again clears the old connection first, so look again even so.
      refresh();
      onError(error);
    },
  });
  const disconnect = useMutation({
    mutationFn: (connection: ConnectedApp) => pim.removeApp(connection.id),
    onSuccess: async (_result, connection) => {
      await refresh();
      setView(null);
      focusNext.current = "add";
      toast.success(t("appRemoved", { name: connection.name }));
    },
    onError,
  });
  const busy = connect.isPending || disconnect.isPending;
  // On narrow screens the list has the screen until something is chosen, but
  // not before it loads: the other side says it is loading, or why it failed.
  const listOnly = current === null && loaded;

  return (
    <>
      <nav
        aria-label={t("mcpServers")}
        className={cn(
          "flex min-h-0 flex-col bg-sidebar sm:w-72 sm:shrink-0",
          current !== null ? "max-sm:hidden" : loaded && "max-sm:flex-1",
        )}
      >
        <div className="shrink-0 px-5 pt-5 pr-14 sm:pr-5">
          <Dialog.Title className="font-semibold text-xl">
            {t("mcpServers")}
          </Dialog.Title>
          <Dialog.Description className="mt-1 text-[13px] text-muted-foreground">
            {t("mcpDescription")}
          </Dialog.Description>
          <Button
            ref={addButton}
            variant="outline"
            size="sm"
            className="mt-3"
            aria-current={current === "add" ? "page" : undefined}
            onClick={() => show("add")}
          >
            <Plus /> {t("mcpAddServer")}
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-3 scrollbar-thin">
          {!loaded ? null : servers.length === 0 ? (
            <p className="px-2 py-2 text-muted-foreground text-sm">
              {t("mcpNoServers")}
            </p>
          ) : (
            <ul ref={list} className="space-y-0.5">
              {servers.map((server) => (
                <li key={server.id}>
                  <button
                    type="button"
                    data-server={server.id}
                    aria-current={shown?.id === server.id ? "page" : undefined}
                    onClick={() => show(server.id)}
                    className={cn(
                      "flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left outline-none transition-colors hover:bg-sidebar-accent focus-visible:ring-[3px] focus-visible:ring-ring",
                      shown?.id === server.id &&
                        (current === null
                          ? "sm:bg-sidebar-accent"
                          : "bg-sidebar-accent"),
                    )}
                  >
                    <AppIcon
                      name={server.name}
                      icon={entryOf(server)?.icon}
                      className="size-8 text-sm"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">
                        {server.name}
                      </span>
                      <span className="mt-0.5 flex items-center gap-2 text-muted-foreground text-xs">
                        <Status state={server.state} />
                        {server.state === "ready" && (
                          <span className="truncate">
                            {t("toolCount", { count: server.tools.length })}
                          </span>
                        )}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </nav>
      <div
        className={cn(
          "min-h-0 flex-1 overflow-y-auto px-5 py-5 scrollbar-thin sm:border-l sm:px-8 sm:py-6",
          listOnly && "max-sm:hidden",
        )}
      >
        {current !== null && (
          <Button
            variant="ghost"
            size="sm"
            className="-ml-3 mb-3 sm:hidden"
            onClick={back}
          >
            <ArrowLeft /> {t("back")}
          </Button>
        )}
        {failed && !loaded ? (
          <div role="alert" className="space-y-3 pt-6">
            <p className="text-destructive text-sm">{t("mcpLoadFailed")}</p>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                directoryQuery.refetch();
                connectionsQuery.refetch();
              }}
            >
              {t("tryAgain")}
            </Button>
          </div>
        ) : !loaded ? (
          <p role="status" className="pt-6 text-muted-foreground text-sm">
            {t("loading")}
          </p>
        ) : shown ? (
          <ServerDetails
            key={shown.id}
            headingRef={heading}
            server={shown}
            entry={entryOf(shown)}
            agentNames={shown.agents.flatMap(
              (id) => agents?.find((agent) => agent.id === id)?.name ?? [],
            )}
            describer={defaultAgent(agents)?.id}
            busy={busy}
            onConnect={(app) => connect.mutate(app)}
            onDisconnect={(connection) => disconnect.mutate(connection)}
          />
        ) : (
          <AddServer
            headingRef={heading}
            offered={directory.filter(
              (app) => app.url && !servers.some((c) => c.app === app.ref),
            )}
            isAdmin={account?.role === "admin"}
            busy={busy}
            onConnect={(app) => connect.mutate(app)}
          />
        )}
      </div>
    </>
  );
}

/** Where a connection stands, as a dot and a label. */
function Status({ state }: { state: string }) {
  const { t } = useI18n();
  const label =
    state === "ready"
      ? t("appReady")
      : state === "authenticating"
        ? t("appNeedsSignIn")
        : state === "failed"
          ? t("appFailed")
          : t("appConnecting");
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-px",
        state === "ready"
          ? "bg-success/12 text-success"
          : state === "failed"
            ? "bg-destructive/10 text-destructive"
            : "bg-muted text-muted-foreground",
      )}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {label}
    </span>
  );
}

/** The server's host alone: an address can carry a token in its path or query. */
function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

const HEADING_CLASS = "min-w-0 font-semibold text-lg outline-none";

function ServerDetails({
  headingRef,
  server,
  entry,
  agentNames,
  describer,
  busy,
  onConnect,
  onDisconnect,
}: {
  headingRef: Ref<HTMLHeadingElement>;
  server: ConnectedApp;
  /** The directory's listing it connects; none when this Pim doesn't list it, so it can't be connected again. */
  entry: DirectoryApp | undefined;
  agentNames: string[];
  /** An agent to ask the permissions API as, which is what describes each tool. */
  describer: string | undefined;
  busy: boolean;
  onConnect: (app: DirectoryApp) => void;
  onDisconnect: (connection: ConnectedApp) => void;
}) {
  const { t } = useI18n();
  const { state } = server;
  const reconnect = () => {
    // Connecting again makes a new connection, so what was set on this one
    // goes. Always ask: a watch can be left on one with no tools or agents.
    if (
      entry &&
      window.confirm(t("mcpReconnectConfirm", { name: server.name }))
    ) {
      onConnect(entry);
    }
  };
  return (
    <article className="space-y-6">
      <header className="space-y-2 pr-8">
        <div className="flex items-center gap-3">
          <AppIcon
            name={server.name}
            icon={entry?.icon}
            className="size-10 text-base"
          />
          <h2 ref={headingRef} tabIndex={-1} className={HEADING_CLASS}>
            {server.name}
          </h2>
        </div>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs">
          <Status state={state} />
          <span className="break-all">{hostOf(server.url)}</span>
        </p>
        {entry?.description && (
          <p className="text-muted-foreground text-sm">{entry.description}</p>
        )}
      </header>
      {server.error && (
        <p role="alert" className="text-destructive text-sm">
          {redactSecrets(server.error)}
        </p>
      )}
      {state === "authenticating" && (
        <p className="text-muted-foreground text-sm">{t("mcpSignInHint")}</p>
      )}
      {state === "failed" && !entry && (
        <p className="text-muted-foreground text-sm">{t("mcpCantRetry")}</p>
      )}
      <div className="flex flex-wrap gap-2">
        {state === "authenticating" && server.authUrl && (
          <Button size="sm" asChild>
            <a href={server.authUrl} target="_blank" rel="noopener">
              {t("signIn")} <ExternalLink />
            </a>
          </Button>
        )}
        {state === "failed" && entry && (
          <Button size="sm" disabled={busy} onClick={reconnect}>
            {t("reconnect")}
          </Button>
        )}
        {/* A sign-in link lasts 15 minutes. */}
        {state === "authenticating" && entry && (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => onConnect(entry)}
          >
            {t("mcpStartSignInAgain")}
          </Button>
        )}
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => {
            if (
              window.confirm(t("mcpDisconnectConfirm", { name: server.name }))
            ) {
              onDisconnect(server);
            }
          }}
        >
          <Unplug /> {t("disconnect")}
        </Button>
      </div>
      <Tools server={server} describer={describer} />
      <section aria-labelledby="mcp-agents" className="space-y-2">
        <h3 id="mcp-agents" className="text-[13px] text-muted-foreground">
          {t("agents")}
        </h3>
        <p className="text-sm">
          {agentNames.length > 0
            ? t("appUsedBy", { agents: agentNames.join(", ") })
            : t("appUnused")}
        </p>
        <p className="text-muted-foreground text-xs">
          {entry ? t("mcpToolsOffHint") : t("mcpUnlistedAgentsHint")}
        </p>
        {entry && (
          <Button variant="link" size="sm" className="h-auto px-0" asChild>
            <Link
              to="."
              search={(prev) => ({
                ...prev,
                dialog: "agents",
                agent: undefined,
              })}
            >
              {t("mcpOpenAgents")}
            </Link>
          </Button>
        )}
      </section>
    </article>
  );
}

/** The tools the server reported, each described once the permissions API answers. */
function Tools({
  server,
  describer,
}: {
  server: ConnectedApp;
  describer: string | undefined;
}) {
  const { t } = useI18n();
  const { data: described } = useQuery({
    ...agentPermissionsQuery(describer ?? ""),
    enabled: !!describer && server.tools.length > 0,
    // A sign-in that just finished brought new tools.
    staleTime: 0,
  });
  return (
    <section aria-labelledby="mcp-tools" className="space-y-2">
      <h3 id="mcp-tools" className="text-[13px] text-muted-foreground">
        {t("mcpTools", { count: server.tools.length })}
      </h3>
      {server.tools.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          {t(server.state === "ready" ? "mcpNoTools" : "mcpToolsAfterConnect")}
        </p>
      ) : (
        <ul aria-labelledby="mcp-tools" className="divide-y rounded-xl border">
          {server.tools.map((tool) => {
            const info = described?.find(
              (candidate) =>
                candidate.app === server.id && candidate.tool === tool.name,
            );
            return (
              <li key={tool.name} className="space-y-0.5 px-3 py-2.5">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="break-all font-mono text-[13px]">
                    {tool.name}
                  </span>
                  {info?.readOnly && <Tag>{t("readOnlyTool")}</Tag>}
                  {info?.destructive && <Tag>{t("destructiveTool")}</Tag>}
                </span>
                {info?.description && (
                  <p className="text-muted-foreground text-xs">
                    {info.description}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function Tag({ children }: { children: string }) {
  return (
    <span className="rounded-full bg-secondary px-2 text-[11px] text-muted-foreground">
      {children}
    </span>
  );
}

/** The listed MCP servers you haven't connected; the admin can list another. */
function AddServer({
  headingRef,
  offered,
  isAdmin,
  busy,
  onConnect,
}: {
  headingRef: Ref<HTMLHeadingElement>;
  offered: DirectoryApp[];
  isAdmin: boolean;
  busy: boolean;
  onConnect: (app: DirectoryApp) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = offered.filter((app) =>
    words.every((word) =>
      `${app.name} ${app.description}`.toLowerCase().includes(word),
    ),
  );
  return (
    <section aria-labelledby="mcp-add" className="space-y-4">
      <h2
        id="mcp-add"
        ref={headingRef}
        tabIndex={-1}
        className={cn(HEADING_CLASS, "pr-8")}
      >
        {t("mcpAddServer")}
      </h2>
      {creating ? (
        <CreateAppForm onDone={() => setCreating(false)} />
      ) : (
        <>
          {isAdmin ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setCreating(true)}
            >
              <Plus /> {t("mcpAddUnlisted")}
            </Button>
          ) : (
            <p className="text-muted-foreground text-sm">{t("mcpOnlyAdmin")}</p>
          )}
          {offered.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t("mcpNoneToAdd")}</p>
          ) : (
            <>
              <div className="relative">
                <Search className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-3 size-4 text-muted-foreground" />
                <Input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t("mcpSearchServers")}
                  aria-label={t("mcpSearchServers")}
                  className="pl-9"
                />
              </div>
              {found.length === 0 ? (
                <p role="status" className="text-muted-foreground text-sm">
                  {t("mcpNoMatch")}
                </p>
              ) : (
                <ul aria-labelledby="mcp-add" className="divide-y">
                  {found.map((app) => (
                    <li
                      key={app.ref}
                      className="flex items-center gap-3 py-2.5"
                    >
                      <AppIcon
                        name={app.name}
                        icon={app.icon}
                        className="size-8 text-sm"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm">
                          {app.name}
                        </span>
                        <span className="block truncate text-muted-foreground text-xs">
                          {app.description || hostOf(app.url ?? "")}
                        </span>
                      </span>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        aria-label={t("mcpConnectNamed", { name: app.name })}
                        onClick={() => onConnect(app)}
                      >
                        {t("connect")}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
