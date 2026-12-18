import { type UiResponse, uiResponseOf } from "@pim/ui-lang";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { ArtifactCard, artifactReference } from "~/components/artifact";
import type { CodemodeReplRequest } from "~/components/chat/codemode-dialog";
import {
  AssistantMessage,
  EMPTY_IMAGES,
  EmailedMessage,
  EventNotice,
  GeneratedImage,
  generatedImagePath,
  ModelSwitchNotice,
  Speaker,
  ThinkingDot,
  type ToolApps,
  UserMessage,
  WorkedSteps,
} from "~/components/chat/items";
import { sentImages } from "~/components/chat/reply-blocks";
import { ShellCall } from "~/components/chat/shell-call";
import {
  ContinuedFrom,
  StartedFrom,
  TASK_POLL_MS,
  TaskCard,
  TaskJump,
} from "~/components/chat/tasks";
import { useTerminal } from "~/components/chat/terminal-dialog";
import {
  ThreadScrollContext,
  type ThreadScrollController,
} from "~/components/chat/thread-scroll";
import { mentionsUser, useUserNames } from "~/components/chat/user-names";
import { CHATGPT_USAGE_URL } from "~/components/chatgpt-logo";
import { type TranslationKey, useI18n } from "~/components/i18n";
import {
  AlertCircle,
  ArrowDownIcon,
  ArrowUp,
  AtSign,
  ChevronRight,
  Clock,
  Loader2,
} from "~/components/icons";
import { Button } from "~/components/ui/button";
import { floatingButtonClass } from "~/components/ui/conversation";
import { SentWidgets, shownWidgets } from "~/components/widgets";
import type {
  FunctionCallItem,
  FunctionCallOutputItem,
  MessageItem,
} from "~/lib/openresponses";
import { messageText } from "~/lib/openresponses";
import { pim, type StartedBy, type UserContent } from "~/lib/pim-api";
import { type PendingSend, pimClient, usePimClient } from "~/lib/pim-client";
import {
  emailOf,
  layoutThread,
  type ModelProblem,
  type SessionView,
  type ThreadEntry,
  type ThreadRow,
  taskHistory,
  thinkingSince,
  userItem,
  type ViewError,
} from "~/lib/pim-view";
import {
  agentsQuery,
  appDirectoryQuery,
  approvalsQuery,
  appsQuery,
} from "~/lib/queries";
import { useForkChat } from "~/lib/start-chat";

/**
 * Tools whose answer names an app's or a note's version, shown as the app itself: one made, changed or shown again.
 * Chats from before artifacts became apps name them `artifact_*`.
 */
const ARTIFACT_TOOLS = new Set([
  "app_create",
  "app_update",
  "app_show",
  "note_create",
  "note_edit",
  "note_show",
  "artifact_create",
  "artifact_update",
  "artifact_show",
]);

/** The tool whose answer names an image it saved to your files, shown as the image. */
const IMAGE_TOOL = "generate_image";

/** The description a `generate_image` call drew from, for the image's alt text. */
function promptOf(call: FunctionCallItem): string | undefined {
  try {
    const { prompt } = JSON.parse(call.arguments) as { prompt?: unknown };
    return typeof prompt === "string" ? prompt : undefined;
  } catch {
    return undefined;
  }
}

/** What each model problem tells the person; never the provider's own text. */
const PROBLEM_TEXT: Record<ModelProblem, TranslationKey> = {
  usage_limit: "modelUsageLimit",
  quota: "modelQuota",
  unauthorized: "modelUnauthorized",
  too_long: "modelTooLong",
  busy: "modelBusy",
  undelivered: "modelUndelivered",
  out_of_output: "modelOutOfOutput",
  other: "modelOther",
};

/* Insets clearing the floating header and composer (see the chat route). */
const DEFAULT_COMPOSER_INSET = 160;
const COMPOSER_INSET_GAP = 16;
const DEFAULT_COMPOSER_CARD_HEIGHT = 56;
const SCROLL_BUTTON_GAP = 16;
const HEADER_INSET = 24;

/**
 * Where each chat was scrolled to, by session, for this page's lifetime: the
 * keyed row at the top of the view and the offset into it, so restoring a
 * chat lands on the same message even before every row above it has been
 * measured. A chat read to the bottom has no entry: it opens at the bottom
 * and follows new messages.
 */
const scrollPositions = new Map<string, { key: string; offset: number }>();
/** How close to the bottom counts as there, for following and for opening at the bottom. */
const NEAR_BOTTOM = 70;
/** Rows kept mounted beyond each edge of the viewport. */
const OVERSCAN = 5;
/** Scroll offset from the top at which older server pages start loading. */
const PREFETCH_MARGIN_PX = 800;
/** If what is loaded barely fills the viewport, pull older pages (bounded) so scrolling up works at once. */
const FILL_VIEWPORT_MARGIN_PX = 200;
const MAX_AUTO_PREFETCH = 3;

/** The mentions the person has had in view on this page, by the key their messages carry. */
const seenMentions = new Set<string>();

/**
 * What a rendered row is, for the spacing between rows: the old stylesheet
 * spaced siblings by their neighbours' kinds, which a virtualized row's
 * wrapper cannot see, so the gap is worked out from the previous row instead.
 */
type RowKind =
  | "user"
  | "assistant"
  | "work"
  | "thinking"
  | "task"
  | "other"
  | "none";

/** One row of the virtual list: a thread row, or the chrome before and after them. */
type DisplayRow =
  | { type: "earlier-error"; key: string }
  | { type: "header"; key: string; node: ReactNode }
  | { type: "row"; key: string; row: ThreadRow }
  | { type: "thinking"; key: string }
  | { type: "trailing"; key: string; node: ReactNode };

/** The gap above a row of `kind` after a row of `prev`, as the old sibling stylesheet spaced them. */
function spacingAbove(
  prev: RowKind | null,
  kind: RowKind,
): { paddingTop: number; borderTop: boolean } {
  if (prev === null || prev === "none" || kind === "none") {
    return { paddingTop: 0, borderTop: false };
  }
  // An assistant row after an assistant row: 12px above its top border, and
  // the padding under the border is the border row's own (see the render).
  if (prev === "assistant" && kind === "assistant") {
    return { paddingTop: 12, borderTop: true };
  }
  if (prev === "assistant" && kind === "task")
    return { paddingTop: 0, borderTop: false };
  if (prev === "user" && kind === "assistant")
    return { paddingTop: 0, borderTop: false };
  if (prev === "user" && kind === "user")
    return { paddingTop: 8, borderTop: false };
  if (prev === "user" && kind === "work")
    return { paddingTop: 0, borderTop: false };
  if (prev === "work" && kind === "assistant")
    return { paddingTop: 12, borderTop: false };
  if (prev === "work" && kind === "thinking")
    return { paddingTop: 8, borderTop: false };
  return { paddingTop: 20, borderTop: false };
}

/** A rough height for a row not yet measured, by what it holds; measuring replaces it on sight. */
function estimateDisplayRow(row: DisplayRow | undefined): number {
  if (!row) return 80;
  switch (row.type) {
    case "earlier-error":
      return 36;
    case "header":
      return 32;
    case "thinking":
      return 24;
    case "trailing":
      return 90;
    case "row": {
      const threadRow = row.row;
      if (threadRow.kind === "work") {
        return Math.min(420, 44 + threadRow.steps.length * 30);
      }
      if (threadRow.kind === "reply") {
        return estimateText(threadRow.text, 130);
      }
      const { entry } = threadRow;
      if (entry.kind === "handoff") return estimateText(entry.text, 130);
      if (entry.kind === "notice") return 40;
      const { item } = entry;
      if (item.type === "message") {
        return estimateText(messageText(item as MessageItem), 90);
      }
      return 56;
    }
  }
}

function estimateText(text: string, base: number): number {
  const lines = Math.min(text.length / 55, 40);
  return Math.min(900, base + lines * 22);
}

/** A sent reply's widgets, drawn by a memo of their own so the reply carrying them keeps its memo too. */
const ReplyAttachments = memo(function ReplyAttachments({
  requested,
  output,
}: {
  requested: number;
  output: unknown;
}) {
  const widgets = useMemo(() => shownWidgets(output), [output]);
  if (!widgets || widgets.length === 0) return null;
  return <SentWidgets requested={requested} widgets={widgets} />;
});

/** Pim's copies of images a handed-over task shows, which it names by their own addresses. */
function handedImages(text: string): Record<string, string> {
  return Object.fromEntries(
    [...text.matchAll(/\/api\/images\/[\w-]+/g)].map(([url]) => [url, url]),
  );
}

/**
 * What a model failure tells the person, with the ways out: ask again when
 * the run is held, and the settings or the plan's usage page where they help.
 */
export function ModelErrorNotice({
  error: shownError,
  held,
  retrying,
  onRetry,
}: {
  error: ViewError;
  held: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex items-start gap-3 rounded-2xl bg-muted px-4 py-3 text-sm">
      <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="flex-1 space-y-2">
        {"problem" in shownError ? (
          <>
            <p>{t(PROBLEM_TEXT[shownError.problem])}</p>
            {"code" in shownError && shownError.code && (
              <p className="font-mono text-muted-foreground text-xs">
                {shownError.code}
              </p>
            )}
            {/* The provider's own answer, without its credentials: what to read, or pass on, when the problem isn't plain. */}
            {"detail" in shownError && shownError.detail && (
              <details className="group text-xs">
                <summary className="flex cursor-pointer list-none items-center gap-1 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                  <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />
                  {t("details")}
                </summary>
                <pre className="mt-2 max-h-64 overflow-auto rounded-xl bg-background px-3 py-2 font-mono text-[12px] leading-5 whitespace-pre-wrap break-words">
                  {shownError.detail}
                </pre>
              </details>
            )}
            {(held ||
              shownError.problem === "usage_limit" ||
              shownError.problem === "unauthorized" ||
              shownError.problem === "other") && (
              <div className="flex flex-wrap gap-2">
                {/* The run is held where it stopped: this asks the model again, with whichever model the agent has now. */}
                {held && (
                  <Button size="sm" disabled={retrying} onClick={onRetry}>
                    {t("tryAgain")}
                  </Button>
                )}
                {/* OpenAI's settings show the plan's usage and Pim's App limit, and raise it. */}
                {shownError.problem === "usage_limit" && (
                  <Button asChild size="sm" variant="outline">
                    <a
                      href={CHATGPT_USAGE_URL}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {t("manageUsage")}
                    </a>
                  </Button>
                )}
                <Button asChild size="sm" variant="outline">
                  <Link
                    to="."
                    search={(prev) => ({
                      ...prev,
                      dialog: "settings",
                      tab: "model",
                    })}
                  >
                    {t("settings")}
                  </Link>
                </Button>
              </div>
            )}
          </>
        ) : "taskFailed" in shownError ? (
          <p>{t("taskFailed")}</p>
        ) : (
          <p>{t("notAnswered", { reason: shownError.reason })}</p>
        )}
      </div>
    </div>
  );
}

export const Thread = memo(function Thread({
  sessionId,
  synced,
  visit,
  startedBy,
  continuedFrom,
  view,
  pending,
  onDiscard,
  sendTurn,
  composerHeight,
  composerCardHeight,
  footer,
  onOpenCodemode,
  onOpenCodemodeRepl,
}: {
  sessionId: string;
  /** Whether `view` is current, rather than the chat as it was last left. */
  synced: boolean;
  /** The username whose space this conversation is with, when it's someone else's. */
  visit?: string;
  /** Who started the chat for a task, if another agent did. */
  startedBy?: StartedBy | null;
  continuedFrom?: string | null;
  view: SessionView;
  /** Messages sent but not yet in the transcript, shown right away. */
  pending: readonly PendingSend[];
  /** Given what a discarded message said, so it can be written again. */
  onDiscard?: (content: UserContent) => void;
  /** How a ui block sends the turn its form asks for: the composer's own send path. */
  sendTurn?: (text: string) => Promise<void>;
  composerHeight?: number;
  composerCardHeight?: number;
  /** Shown under the last message, such as suggested replies. */
  footer?: ReactNode;
  /** Opens a `codemode` call in the canvas beside the chat, by call id. */
  onOpenCodemode?: (callId: string) => void;
  /** Opens the chat's REPL from a codemode inspector, optionally running its script there. */
  onOpenCodemodeRepl?: (request: CodemodeReplRequest) => void;
}) {
  const { t } = useI18n();
  const terminal = useTerminal(sessionId, view.running, !visit);

  // A run whose model request failed for good waits where it stopped, for a
  // person to ask again; its error shows like a failed run's.
  const held = view.retry !== null && view.retry.at === 0;
  const shownError: ViewError | null =
    view.retry !== null && held
      ? {
          problem: view.retry.problem,
          code: view.retry.code,
          detail: view.retry.detail,
        }
      : view.running
        ? null
        : view.error;
  const retry = useMutation({
    mutationFn: () => pim.retry(sessionId),
    onError: (error) => toast.error(error.message),
  });
  const { fork, edit } = useForkChat(sessionId);
  const { mutateAsync: retryFrom } = useMutation({
    mutationFn: (message: string) => pim.retryFrom(sessionId, message),
    onError: (error) => toast.error(error.message),
  });
  // Stable, so the messages that take it don't draw again with every change to the chat.
  const retryFromMessage = useCallback(
    (message: string) =>
      retryFrom(message).then(
        () => undefined,
        () => undefined,
      ),
    [retryFrom],
  );

  const entries = useMemo<ThreadEntry[]>(() => {
    const all = [...view.entries];
    for (const send of pending) {
      all.push({
        key: `pending:${send.operationId}`,
        kind: "item",
        source: "user",
        item: userItem(send.content),
        // Sent just now; Pim's own time replaces it once it places the message.
        at: Date.now(),
      });
    }
    return [...all, ...view.live];
  }, [view.entries, view.live, pending]);

  /**
   * What each entry's ui blocks' forms were answered, by block, as the user
   * turns after it say: a form that was submitted re-locks where its answers
   * stand, without asking Pim to remember them. Only this page's history is
   * scanned; state lives in memory for now.
   */
  const submittedAfter = useMemo(() => {
    const after = new Map<string, ReadonlyMap<string, UiResponse>>();
    let later = new Map<string, UiResponse>();
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];
      if (entry === undefined) continue;
      if (
        entry.kind === "item" &&
        entry.source === "user" &&
        entry.item.type === "message"
      ) {
        const response = uiResponseOf(messageText(entry.item as MessageItem));
        if (response) later = new Map([...later, [response.block, response]]);
        continue;
      }
      after.set(entry.key, later);
    }
    return after;
  }, [entries]);

  // The entries the chat had when it was shown: an app made after them,
  // while the person watches, opens in the canvas by itself. A chat shown as
  // it was left counts from its snapshot, which has what was made meanwhile.
  const shownWith = useRef<{ session: string; keys: Set<string> } | null>(null);
  if (
    synced &&
    view.entries.length > 0 &&
    shownWith.current?.session !== sessionId
  ) {
    shownWith.current = {
      session: sessionId,
      keys: new Set(view.entries.map((entry) => entry.key)),
    };
  }

  /* A tool call renders with its result (call ids are unique per session). */
  const outputs = useMemo(() => {
    const map = new Map<string, FunctionCallOutputItem & { at: number }>();
    for (const entry of entries) {
      if (entry.kind === "item" && entry.item.type === "function_call_output") {
        const output = entry.item as FunctionCallOutputItem;
        map.set(output.call_id, { ...output, at: entry.at });
      }
    }
    return map;
  }, [entries]);
  const { data: tasks = [] } = useQuery({
    queryKey: ["tasks", sessionId],
    queryFn: () => pim.tasks(sessionId),
    enabled: !visit,
    refetchInterval: (query) =>
      view.running || query.state.data?.some((task) => task.state === "working")
        ? TASK_POLL_MS
        : false,
  });
  const history = useMemo(() => taskHistory(entries, tasks), [entries, tasks]);
  // The card each task is handed out in, which its answer's notice jumps back to.
  const cardOf = useMemo(
    () =>
      new Map(
        [...history.delegations].flatMap(([call, handed]) =>
          handed.map((task) => [task.id, call] as const),
        ),
      ),
    [history],
  );
  /* A gated tool call is a step like any other, marked with the answer to its approval, which waits in the activity box. */
  const { data: allApprovals } = useQuery(approvalsQuery());
  // Requests from people in your circles belong to their conversations, not yours.
  const approvals = useMemo(
    () => allApprovals?.filter((approval) => !approval.requestedBy),
    [allApprovals],
  );
  const approvalsByCall = useMemo(
    () =>
      new Map(
        // A team member's call ids are its own conversation's, not this one's.
        (approvals ?? []).flatMap((approval) =>
          approval.callId && !approval.member
            ? [[approval.callId, approval] as const]
            : [],
        ),
      ),
    [approvals],
  );
  const placed = useMemo(
    () => new Set([...approvalsByCall.values()].map((approval) => approval.id)),
    [approvalsByCall],
  );
  /* The connector of each connector tool, for the steps that used it. */
  const { data: connected } = useQuery(appsQuery());
  const { data: directory } = useQuery(appDirectoryQuery());
  const toolApps = useMemo<ToolApps>(
    () =>
      new Map(
        (connected ?? []).flatMap((server) => {
          const app = directory?.find((entry) => entry.ref === server.app);
          const look = {
            name: app?.name ?? server.name,
            icon: app?.icon ?? null,
          };
          return server.tools.map((tool) => [tool.name, look] as const);
        }),
      ),
    [connected, directory],
  );
  const { data: agents } = useQuery(agentsQuery());
  const liveKeys = useMemo(
    () => new Set(view.live.map((entry) => entry.key)),
    [view.live],
  );
  /* A message that mentions the person is marked, for the button to the next one. */
  const userNames = useUserNames();
  const mention = (key: string, text: string) =>
    !visit && mentionsUser(text, userNames) ? key : undefined;
  // A chat with someone else's agent isn't forked: a fork has only the chat's own agent.
  const forkable = !visit;

  /*
   * Only user-facing approvals, tasks, apps and images are drawn from tool
   * calls. An image a visit's agent made is in that space's files, which
   * this app can't open.
   */
  const rows = useMemo(
    () =>
      layoutThread(entries, {
        shown: (call) =>
          call.name === "shell" ||
          // An email the agent sent, unless it could not go.
          (emailOf(call) !== null &&
            outputs.get(call.call_id)?.status !== "incomplete") ||
          history.delegations.has(call.call_id) ||
          (ARTIFACT_TOOLS.has(call.name) &&
            artifactReference(outputs.get(call.call_id)?.output) !== null) ||
          (!visit &&
            call.name === IMAGE_TOOL &&
            generatedImagePath(outputs.get(call.call_id)?.output) !== null),
        refused: (call) => outputs.get(call.call_id)?.status === "incomplete",
        work: {
          running: view.running,
          // What the person approved is read as it was asked, not as the utility model put it.
          lines: {
            ...view.lines,
            ...Object.fromEntries(
              [...approvalsByCall].map(([call, approval]) => [
                call,
                approval.summary,
              ]),
            ),
          },
          approvals: Object.fromEntries(
            [...approvalsByCall].map(([call, approval]) => [
              call,
              {
                status: approval.status,
                createdAt: approval.createdAt,
                decidedAt: approval.decidedAt,
              },
            ]),
          ),
        },
      }),
    [
      entries,
      approvalsByCall,
      history.delegations,
      outputs,
      visit,
      view.running,
      view.lines,
    ],
  );

  // While none of its calls goes on, the model is on its answer: since the latest thing said or result.
  const thinking = useMemo(
    () => (view.running ? thinkingSince(entries) : null),
    [entries, view.running],
  );

  // A reply being written in the chat shows the work going on by itself.
  const replying = rows.some(
    (row) =>
      row.kind === "reply" &&
      row.sent?.sent.channel !== "email" &&
      liveKeys.has(row.key),
  );

  // One stable fork callback for every reply row, keyed by message id, so a
  // row's memo holds across the thread's other changes.
  const forkMessage = useCallback(
    (messageId: string) => fork(messageId),
    [fork],
  );

  const earlierOnServer = usePimClient((state) => state.earlier);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [earlierError, setEarlierError] = useState(false);
  const loadingEarlierRef = useRef(false);
  // No automatic page load again until the reader scrolls away from the top:
  // anchoring writes scrollTop itself (a prepend, the error row appearing),
  // and those writes must not read as "scrolled to the top" and cascade.
  const autoLoadLatchRef = useRef(false);

  const loadServerEarlier = useCallback(() => {
    if (loadingEarlierRef.current) return;
    loadingEarlierRef.current = true;
    autoLoadLatchRef.current = true;
    setLoadingEarlier(true);
    setEarlierError(false);
    pimClient
      .loadEarlier()
      .catch(() => {
        setEarlierError(true);
      })
      .finally(() => {
        loadingEarlierRef.current = false;
        setLoadingEarlier(false);
      });
  }, []);

  const clearEarlierError = useCallback(() => {
    setEarlierError(false);
  }, []);

  // Image maps are parsed from a tool result's text; kept by that text, so a
  // row's memo holds while the result stands.
  const imagesCache = useRef(
    new Map<string, Readonly<Record<string, string>>>(),
  );
  const imagesFor = (output: unknown): Readonly<Record<string, string>> => {
    const cacheKey = typeof output === "string" ? output : "";
    const cached = imagesCache.current.get(cacheKey);
    if (cached) return cached;
    const parsed = sentImages(output);
    const stable = Object.keys(parsed).length === 0 ? EMPTY_IMAGES : parsed;
    imagesCache.current.set(cacheKey, stable);
    return stable;
  };
  const handedCache = useRef(
    new Map<string, Readonly<Record<string, string>>>(),
  );
  const handedFor = (text: string): Readonly<Record<string, string>> => {
    const cached = handedCache.current.get(text);
    if (cached) return cached;
    const parsed = handedImages(text);
    const stable = Object.keys(parsed).length === 0 ? EMPTY_IMAGES : parsed;
    handedCache.current.set(text, stable);
    return stable;
  };

  // While a newly submitted message is in flight or accepted, show the thinking indicator right
  // away so there is no blank gap while a brand-new chat is created and its partition boots.
  const awaitingReply = pending.some((send) => send.status !== "failed");
  const empty =
    !view.running &&
    !awaitingReply &&
    entries.every((entry) => entry.kind === "notice");

  // With suggestions under it, the last message keeps its actions in view.
  const lastRow = rows.at(-1);
  const latestKey =
    footer && lastRow
      ? lastRow.kind === "reply" || lastRow.kind === "work"
        ? lastRow.key
        : lastRow.entry.key
      : null;

  /** What a thread row draws as, for spacing; `none` draws nothing (see `renderThreadRow`). */
  const rowKindOf = (row: ThreadRow): RowKind => {
    if (row.kind === "reply") {
      return row.sent?.sent.channel === "email" ? "other" : "assistant";
    }
    if (row.kind === "work") return "work";
    const { entry } = row;
    if (entry.kind === "handoff") return "assistant";
    if (entry.kind === "notice") {
      if (entry.notice.model) return "other";
      if (entry.notice.approval && placed.has(entry.notice.approval)) {
        return "none";
      }
      return entry.notice.kind === "task" ? "task" : "other";
    }
    const { item } = entry;
    if (item.type === "message") {
      return entry.source === "user" ? "user" : "assistant";
    }
    if (item.type === "function_call") {
      const call = item as FunctionCallItem;
      if (call.name === "shell") return "other";
      if (emailOf(call)) return "other";
      if (history.delegations.has(call.call_id)) return "other";
      if (artifactReference(outputs.get(call.call_id)?.output)) return "other";
      if (
        call.name === IMAGE_TOOL &&
        !visit &&
        generatedImagePath(outputs.get(call.call_id)?.output)
      ) {
        return "other";
      }
    }
    return "none";
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: `retry.mutate` is stable, and the thinking row reads `thinking` when drawn.
  const displayRows = useMemo<DisplayRow[]>(() => {
    const list: DisplayRow[] = [];
    if (earlierError)
      list.push({ type: "earlier-error", key: "earlier-error" });
    if (startedBy) {
      list.push({
        type: "header",
        key: "header-started",
        node: <StartedFrom startedBy={startedBy} />,
      });
    }
    if (continuedFrom) {
      list.push({
        type: "header",
        key: "header-continued",
        node: <ContinuedFrom session={continuedFrom} />,
      });
    }
    for (const row of rows) {
      list.push({
        type: "row",
        key: row.kind === "entry" ? row.entry.key : row.key,
        row,
      });
    }
    if (empty && visit) {
      list.push({
        type: "trailing",
        key: "empty-visit",
        node: (
          <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
            <p className="font-medium text-xl">
              {t("visitEmptyTitle", { username: visit })}
            </p>
            <p className="max-w-sm text-muted-foreground text-sm">
              {t("visitEmptyHint", { username: visit })}
            </p>
          </div>
        ),
      });
    }
    if ((view.running || awaitingReply) && !replying && !held) {
      list.push({ type: "thinking", key: "thinking" });
    }
    if (view.retry && !held) {
      list.push({
        type: "trailing",
        key: "retrying",
        node: (
          <div className="flex items-center justify-center gap-2 text-muted-foreground text-[13px]">
            <Clock className="size-4 shrink-0" />
            {t("retryingAfterError")}
          </div>
        ),
      });
    }
    if (shownError) {
      list.push({
        type: "trailing",
        key: "model-error",
        node: (
          <ModelErrorNotice
            error={shownError}
            held={held}
            retrying={retry.isPending}
            onRetry={() => retry.mutate()}
          />
        ),
      });
    }
    if (footer) list.push({ type: "trailing", key: "footer", node: footer });
    return list;
  }, [
    earlierError,
    startedBy,
    continuedFrom,
    rows,
    empty,
    visit,
    view.running,
    view.retry,
    awaitingReply,
    replying,
    held,
    shownError,
    retry.isPending,
    footer,
    t,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `rowKindOf` reads this render's placements and outputs.
  const spacings = useMemo(() => {
    const result: Array<{ paddingTop: number; borderTop: boolean }> = [];
    let prev: RowKind | null = null;
    for (const display of displayRows) {
      const kind: RowKind =
        display.type === "thinking"
          ? "thinking"
          : display.type === "row"
            ? rowKindOf(display.row)
            : "other";
      result.push(spacingAbove(prev, kind));
      if (kind !== "none") prev = kind;
    }
    return result;
  }, [displayRows, placed, outputs, history.delegations, visit]);

  /** Where a persistent anchor id (`task-call-…`, `task-update-…`) sits in the virtual list, mounted or not. */
  const anchorIndexById = useMemo(() => {
    const map = new Map<string, number>();
    displayRows.forEach((display, index) => {
      if (display.type !== "row" || display.row.kind !== "entry") return;
      const { entry } = display.row;
      if (
        entry.kind === "item" &&
        entry.item.type === "function_call" &&
        history.delegations.has((entry.item as FunctionCallItem).call_id)
      ) {
        map.set(`task-call-${(entry.item as FunctionCallItem).call_id}`, index);
      }
      if (entry.kind === "notice" && entry.notice.kind === "task") {
        map.set(`task-update-${entry.key}`, index);
      }
    });
    return map;
  }, [displayRows, history.delegations]);

  /** Reply rows that mention the person, by virtual index and mention key. */
  // biome-ignore lint/correctness/useExhaustiveDependencies: `mention` reads this render's names and visit.
  const mentionRows = useMemo(() => {
    const result: Array<{ index: number; key: string }> = [];
    displayRows.forEach((display, index) => {
      if (display.type !== "row" || display.row.kind !== "reply") return;
      if (display.row.sent?.sent.channel === "email") return;
      const key = mention(display.row.key, display.row.text);
      if (key) result.push({ index, key });
    });
    return result;
  }, [displayRows, userNames, visit]);

  const renderThreadRow = (row: ThreadRow): ReactNode => {
    // In a chat from before agents answered in plain text, an email is a `send_to_user` call with the inbox as its channel.
    if (row.kind === "reply" && row.sent?.sent.channel === "email") {
      return (
        <EmailedMessage
          key={row.key}
          subject={
            row.sent.sent.title ?? row.sent.sent.message.split("\n")[0] ?? ""
          }
          text={row.sent.sent.message}
        />
      );
    }
    if (row.kind === "reply") {
      const { sent } = row;
      return (
        <AssistantMessage
          key={row.key}
          text={row.text}
          at={row.at}
          provenance={row.provenance}
          mention={mention(row.key, row.text)}
          streaming={liveKeys.has(row.key)}
          pinned={row.key === latestKey}
          // Its key is its block's: the transcript entry's id, then the block's place in it.
          onForkMessage={forkable ? forkMessage : undefined}
          // The copies Pim keeps are in the text itself; a chat from before that has them in the call's result, which comes once the call has run.
          images={
            sent
              ? outputs.has(sent.call.call_id)
                ? imagesFor(outputs.get(sent.call.call_id)?.output)
                : null
              : liveKeys.has(row.key)
                ? null
                : EMPTY_IMAGES
          }
          submitted={submittedAfter.get(row.key)}
          messageId={row.key.split(":")[0]}
          uiSend={sendTurn}
          chat={visit ? undefined : sessionId}
          attachments={
            sent && sent.sent.widgets.length > 0 ? (
              <ReplyAttachments
                requested={sent.sent.widgets.length}
                output={outputs.get(sent.call.call_id)?.output}
              />
            ) : null
          }
        />
      );
    }
    if (row.kind === "work") {
      return (
        <WorkedSteps
          key={row.key}
          steps={row.steps}
          ms={row.ms}
          time={row.time}
          live={row.live}
          apps={toolApps}
          stateKey={row.key}
          onOpenCodemode={onOpenCodemode}
          onOpenCodemodeRepl={onOpenCodemodeRepl}
        />
      );
    }
    const { entry } = row;
    // The task another agent handed over, said by that agent.
    if (entry.kind === "handoff") {
      const from = agents?.find((candidate) => candidate.name === entry.from);
      return (
        <AssistantMessage
          key={entry.key}
          speaker={<Speaker name={entry.from} agent={from} />}
          text={entry.text}
          at={entry.at}
          pinned={entry.key === latestKey}
          images={handedFor(entry.text)}
          submitted={submittedAfter.get(entry.key)}
          messageId={entry.key}
          uiSend={sendTurn}
        />
      );
    }
    // Told between an agent's messages and its next.
    if (entry.kind === "notice" && entry.notice.model) {
      return <ModelSwitchNotice key={entry.key} notice={entry.notice.model} />;
    }
    if (entry.kind === "notice") {
      // A decision whose approval is a step in the work is told there.
      if (entry.notice.approval && placed.has(entry.notice.approval)) {
        return null;
      }
      return (
        <EventNotice
          key={entry.key}
          notice={entry.notice}
          id={
            entry.notice.kind === "task"
              ? `task-update-${entry.key}`
              : undefined
          }
          at={entry.at}
        >
          {(history.notices.get(entry.key)?.length ?? 0) > 0 && (
            <div className="flex flex-col items-center gap-2 text-xs">
              {history.notices.get(entry.key)?.map((task) => (
                <TaskJump
                  key={task.id}
                  target={`task-call-${cardOf.get(task.id)}`}
                >
                  <ArrowUp className="size-3" />
                  {t("backToTask", { agent: task.agent.name })}
                </TaskJump>
              ))}
            </div>
          )}
        </EventNotice>
      );
    }
    const { item } = entry;
    if (item.type === "message") {
      const send = pending.find(
        (send) => `pending:${send.operationId}` === entry.key,
      );
      // An agent's message kept in the transcript draws its own blocks;
      // what a person said is theirs.
      if (entry.source === "user") {
        return (
          <UserMessage
            key={entry.key}
            item={item as MessageItem}
            at={entry.at}
            via={entry.via}
            onEdit={forkable && !liveKeys.has(entry.key) ? edit : undefined}
            onRetry={
              forkable && !liveKeys.has(entry.key)
                ? retryFromMessage
                : undefined
            }
            busy={view.running && !held}
            status={
              send && send.status !== "sent" ? (
                <SendStatus send={send} onDiscard={onDiscard} />
              ) : undefined
            }
          />
        );
      }
      return (
        <AssistantMessage
          key={entry.key}
          text={messageText(item as MessageItem)}
          at={entry.at}
          submitted={submittedAfter.get(entry.key)}
          messageId={item.id}
          uiSend={sendTurn}
        />
      );
    }
    if (item.type === "function_call") {
      const call = item as FunctionCallItem;
      if (call.name === "shell") {
        return (
          <ShellCall
            key={entry.key}
            call={call}
            at={entry.at}
            result={outputs.get(call.call_id)}
            approval={approvalsByCall.get(call.call_id)?.status}
            command={terminal.commands.find(
              (command) => command.callId === call.call_id,
            )}
          />
        );
      }
      const emailed = emailOf(call);
      if (emailed) {
        return (
          <EmailedMessage
            key={entry.key}
            subject={emailed.subject}
            text={emailed.text}
          />
        );
      }
      const delegated = history.delegations.get(call.call_id);
      if (delegated) {
        return (
          <TaskCard
            key={entry.key}
            id={`task-call-${call.call_id}`}
            sessionId={sessionId}
            tasks={delegated}
            completions={history.completions}
          />
        );
      }
      const artifact = artifactReference(outputs.get(call.call_id)?.output);
      if (artifact) {
        return (
          <ArtifactCard
            key={entry.key}
            reference={artifact}
            sessionId={sessionId}
            live={synced && !shownWith.current?.keys.has(entry.key)}
          />
        );
      }
      const image =
        call.name === IMAGE_TOOL &&
        generatedImagePath(outputs.get(call.call_id)?.output);
      if (image && !visit) {
        return (
          <GeneratedImage
            key={entry.key}
            path={image}
            prompt={promptOf(call)}
          />
        );
      }
    }
    return null;
  };

  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const scrollElRef = useRef<HTMLDivElement | null>(null);
  scrollElRef.current = scrollEl;
  const displayRowsRef = useRef(displayRows);
  displayRowsRef.current = displayRows;
  const anchorIndexRef = useRef(anchorIndexById);
  anchorIndexRef.current = anchorIndexById;
  const indexByKey = useMemo(
    () => new Map(displayRows.map((display, index) => [display.key, index])),
    [displayRows],
  );
  const indexByKeyRef = useRef(indexByKey);
  indexByKeyRef.current = indexByKey;
  // Follow is released when the person stops it (expanding a tool, jumping to
  // a task) or reads history away from the bottom; sending a message, reaching
  // the bottom, or the scroll-to-bottom button takes it back.
  const [released, setReleased] = useState(() =>
    scrollPositions.has(sessionId),
  );
  const releasedRef = useRef(released);
  releasedRef.current = released;
  const [atBottom, setAtBottom] = useState(
    () => !scrollPositions.has(sessionId),
  );
  const atBottomRef = useRef(atBottom);
  const userNearTopRef = useRef(false);
  const autoPrefetchRef = useRef(0);
  const earlierOnServerRef = useRef(earlierOnServer);
  earlierOnServerRef.current = earlierOnServer;
  const earlierErrorRef = useRef(earlierError);
  earlierErrorRef.current = earlierError;

  const paddingBottom =
    (composerHeight ?? DEFAULT_COMPOSER_INSET) + COMPOSER_INSET_GAP;

  const virtualizer = useVirtualizer({
    count: displayRows.length,
    getScrollElement: () => scrollElRef.current,
    estimateSize: (index) => estimateDisplayRow(displayRowsRef.current[index]),
    getItemKey: (index) => displayRowsRef.current[index]?.key ?? index,
    overscan: OVERSCAN,
    paddingStart: HEADER_INSET,
    paddingEnd: paddingBottom,
    // Anchored to the end, the list keeps the read row in place when older
    // pages prepend and when a streamed row grows above the fold, and it
    // follows appends only within the threshold of the bottom.
    anchorTo: released ? "start" : "end",
    followOnAppend: released ? false : "auto",
    scrollEndThreshold: NEAR_BOTTOM,
  });

  // A chat opens where it was left: at its bottom, or at the row and offset
  // it was left at, before paint.
  const restoredRef = useRef(false);
  useLayoutEffect(() => {
    if (restoredRef.current || !scrollEl || displayRows.length === 0) return;
    restoredRef.current = true;
    const cached = scrollPositions.get(sessionId);
    const index = cached ? indexByKeyRef.current.get(cached.key) : undefined;
    if (cached && index !== undefined) {
      const target = virtualizer.getOffsetForIndex(index, "start");
      if (target) {
        virtualizer.scrollToOffset(target[0] + cached.offset, {
          behavior: "instant",
        });
        return;
      }
    }
    virtualizer.scrollToEnd({ behavior: "instant" });
  }, [scrollEl, displayRows.length, sessionId, virtualizer]);

  // Sending a message goes to the bottom and follows the reply, even from further up the chat.
  const pendingCountRef = useRef(pending.length);
  useEffect(() => {
    const grew = pending.length > pendingCountRef.current;
    pendingCountRef.current = pending.length;
    if (!grew) return;
    setReleased(false);
    virtualizer.scrollToEnd({ behavior: "auto" });
  }, [pending.length, virtualizer]);

  // Remembers where reading stopped, follows again at the bottom, and loads
  // older server pages as the top of the loaded rows nears the view.
  useEffect(() => {
    if (!scrollEl) return;
    const onScroll = () => {
      const distance = virtualizer.getDistanceFromEnd();
      const nearBottom = distance <= NEAR_BOTTOM;
      if (nearBottom !== atBottomRef.current) {
        atBottomRef.current = nearBottom;
        setAtBottom(nearBottom);
      }
      if (nearBottom) {
        scrollPositions.delete(sessionId);
        if (releasedRef.current) setReleased(false);
      } else {
        // Reading away from the bottom: follow stays released only until the
        // reader moves, so end-anchoring (which also holds the read row in
        // place when older pages prepend) is back in charge.
        if (releasedRef.current) setReleased(false);
        const offset = virtualizer.scrollOffset ?? scrollEl.scrollTop;
        const item = virtualizer.getVirtualItemForOffset(offset);
        if (item) {
          scrollPositions.set(sessionId, {
            key: String(item.key),
            offset: offset - item.start,
          });
        }
      }
      // The element's own offset, not the virtualizer's last rendered one:
      // anchoring writes land here first.
      const offset = scrollEl.scrollTop;
      if (offset >= PREFETCH_MARGIN_PX) {
        userNearTopRef.current = false;
        autoPrefetchRef.current = 0;
        autoLoadLatchRef.current = false;
        if (earlierErrorRef.current) clearEarlierError();
        return;
      }
      userNearTopRef.current = true;
      if (autoLoadLatchRef.current) return;
      const firstIndex =
        virtualizer.getVirtualItemForOffset(offset)?.index ??
        virtualizer.range?.startIndex ??
        0;
      if (firstIndex <= 2 && earlierOnServerRef.current) {
        loadServerEarlier();
      }
    };
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    return () => scrollEl.removeEventListener("scroll", onScroll);
  }, [scrollEl, virtualizer, sessionId, loadServerEarlier, clearEarlierError]);

  // Bounded fill: a page that barely fills the viewport pulls the next one,
  // so scrolling up works at once; never a cascade past the bound.
  useEffect(() => {
    if (
      !scrollEl ||
      loadingEarlier ||
      earlierError ||
      !earlierOnServer ||
      displayRows.length === 0
    ) {
      return;
    }
    if (autoLoadLatchRef.current) return;
    const shortViewport =
      virtualizer.getTotalSize() <=
      scrollEl.clientHeight + FILL_VIEWPORT_MARGIN_PX;
    if (!shortViewport && !userNearTopRef.current) return;
    if (autoPrefetchRef.current >= MAX_AUTO_PREFETCH) return;
    autoPrefetchRef.current += 1;
    loadServerEarlier();
  }, [
    scrollEl,
    displayRows.length,
    loadingEarlier,
    earlierError,
    earlierOnServer,
    loadServerEarlier,
    virtualizer,
  ]);

  const controller = useMemo<ThreadScrollController>(
    () => ({
      stopScroll: () => setReleased(true),
      scrollToBottom: (behavior) => {
        setReleased(false);
        virtualizer.scrollToEnd({ behavior: behavior ?? "smooth" });
      },
      scrollToAnchor: (id) => {
        const index = anchorIndexRef.current.get(id);
        if (index === undefined) return false;
        setReleased(true);
        const reduced = window.matchMedia(
          "(prefers-reduced-motion: reduce)",
        ).matches;
        virtualizer.scrollToIndex(index, {
          align: "center",
          behavior: reduced ? "instant" : "smooth",
          onSettled: () => {
            const element = document.getElementById(id);
            if (!element) return;
            element.focus({ preventScroll: true });
            if (!reduced && typeof element.animate === "function") {
              element.animate(
                [
                  { outline: "2px solid var(--ring)", outlineOffset: "4px" },
                  { outline: "2px solid transparent", outlineOffset: "4px" },
                ],
                { duration: 1200, easing: "ease-out" },
              );
            }
          },
        });
        return true;
      },
    }),
    [virtualizer],
  );

  // A mention seen in the actual visible range (not overscan) is read.
  const rangeStart = virtualizer.range?.startIndex ?? null;
  const rangeEnd = virtualizer.range?.endIndex ?? null;
  useEffect(() => {
    if (rangeStart === null || rangeEnd === null) return;
    for (const seen of mentionRows) {
      if (seen.index >= rangeStart && seen.index <= rangeEnd) {
        seenMentions.add(seen.key);
      }
    }
  }, [mentionRows, rangeStart, rangeEnd]);
  const nextMention =
    rangeEnd === null
      ? undefined
      : mentionRows.find(
          (candidate) =>
            candidate.index > rangeEnd && !seenMentions.has(candidate.key),
        );

  const renderDisplayRow = (display: DisplayRow): ReactNode => {
    switch (display.type) {
      case "earlier-error":
        return (
          <div className="flex items-center justify-center gap-2 py-2 text-muted-foreground text-xs">
            <span>{t("earlierMessagesFailed")}</span>
            <Button variant="ghost" size="xs" onClick={loadServerEarlier}>
              {t("retry")}
            </Button>
          </div>
        );
      case "header":
      case "trailing":
        return display.node;
      case "thinking":
        return <ThinkingDot since={thinking} />;
      case "row":
        return renderThreadRow(display.row);
    }
  };

  return (
    <ThreadScrollContext.Provider value={controller}>
      <div className="relative flex min-h-0 flex-1 flex-col" role="log">
        <div
          ref={setScrollEl}
          data-thread-scroller
          className="scrollbar-thin min-h-0 flex-1 overflow-auto [overflow-anchor:none]"
        >
          <div
            className="relative mx-auto w-full max-w-4xl"
            style={{ height: virtualizer.getTotalSize() }}
          >
            {virtualizer.getVirtualItems().map((item) => {
              const display = displayRows[item.index];
              if (!display) return null;
              const spacing = spacings[item.index] ?? {
                paddingTop: 0,
                borderTop: false,
              };
              return (
                <div
                  key={item.key}
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  className="absolute left-0 top-0 w-full px-4 md:px-8"
                  style={{
                    transform: `translateY(${item.start}px)`,
                    // The gap above the row (and above its border, when it has one).
                    paddingTop: spacing.paddingTop,
                  }}
                >
                  <div
                    className={
                      spacing.borderTop
                        ? "border-border/60 border-t pt-4"
                        : undefined
                    }
                  >
                    {renderDisplayRow(display)}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        {loadingEarlier && (
          <div
            data-thread-chrome="top"
            className="pointer-events-none absolute inset-x-0 top-1.5 z-10 flex items-center justify-center text-muted-foreground"
            role="status"
            aria-label={t("loadingEarlierMessages")}
          >
            <Loader2 className="size-3.5 animate-spin" />
          </div>
        )}
        <div
          className="pointer-events-none absolute left-[50%] z-20 flex translate-x-[-50%]"
          style={{
            bottom:
              (composerCardHeight ?? DEFAULT_COMPOSER_CARD_HEIGHT) +
              SCROLL_BUTTON_GAP,
          }}
        >
          {nextMention && (
            <Button
              className="pointer-events-auto mx-1 size-8 rounded-full shadow-md"
              onClick={() => {
                setReleased(true);
                virtualizer.scrollToIndex(nextMention.index, {
                  align: "center",
                  behavior: "smooth",
                });
              }}
              size="icon"
              type="button"
              variant="outline"
              aria-label={t("scrollToMention")}
              title={t("scrollToMention")}
            >
              <AtSign className="size-4" />
            </Button>
          )}
          <Button
            className={floatingButtonClass(!atBottom)}
            onClick={() => {
              setReleased(false);
              virtualizer.scrollToEnd({ behavior: "smooth" });
            }}
            size="icon"
            type="button"
            variant="outline"
            aria-hidden={atBottom}
            tabIndex={atBottom ? -1 : 0}
          >
            <ArrowDownIcon className="size-4" />
          </Button>
        </div>
      </div>
    </ThreadScrollContext.Provider>
  );
});

/** How sending a message goes: quietly while it does, and with Retry and Discard once it fails. */
function SendStatus({
  send,
  onDiscard,
}: {
  send: PendingSend;
  onDiscard?: (content: UserContent) => void;
}) {
  const { t } = useI18n();
  if (send.status !== "failed") {
    // Late, so a message that goes at once doesn't flash it.
    return (
      <span className="animate-in delay-1000 duration-300 fade-in fill-mode-backwards">
        {t("sending")}
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1">
      <span className="text-destructive">{t("notSent")}</span>
      <Button
        variant="ghost"
        size="xs"
        onClick={() =>
          pimClient
            .retry(send.operationId)
            .catch((error: Error) => toast.error(error.message))
        }
      >
        {t("retry")}
      </Button>
      <Button
        variant="ghost"
        size="xs"
        onClick={() => {
          const content = pimClient.discard(send.operationId);
          if (content !== null) onDiscard?.(content);
        }}
      >
        {t("discard")}
      </Button>
    </span>
  );
}
