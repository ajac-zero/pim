import { type UiResponse, uiResponseOf } from "@pim/ui-lang";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Fragment,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { toast } from "sonner";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { ArtifactCard, artifactReference } from "~/components/artifact";
import {
  AssistantMessage,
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
import { mentionsUser, useUserNames } from "~/components/chat/user-names";
import { CHATGPT_USAGE_URL } from "~/components/chatgpt-logo";
import { type TranslationKey, useI18n } from "~/components/i18n";
import { AlertCircle, ArrowUp, ChevronRight, Clock } from "~/components/icons";
import { Button } from "~/components/ui/button";
import {
  Conversation,
  ConversationContent,
  ConversationMentionButton,
  ConversationScrollButton,
} from "~/components/ui/conversation";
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
import { useTranscriptWindow } from "~/lib/transcript-window";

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
 * Where each chat was scrolled to, by session, for this page's lifetime. A
 * chat read to the bottom has no entry: it opens at the bottom and follows
 * new messages.
 */
const scrollPositions = new Map<string, number>();
/** How close to the bottom counts as there, as `use-stick-to-bottom` counts it. */
const NEAR_BOTTOM = 70;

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

  const { start: windowStart, earlier: showEarlier } = useTranscriptWindow(
    sessionId,
    rows.length,
  );
  const earlierRows = windowStart;

  const earlierOnServer = usePimClient((state) => state.earlier);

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

  return (
    <Conversation
      className="scrollbar-thin"
      // A chat opens where it was left, already there: gliding down through
      // the whole transcript reads as loading.
      initial={scrollPositions.has(sessionId) ? false : "instant"}
    >
      <ConversationContent
        scrollClassName="overflow-auto"
        className="mx-auto min-h-full w-full max-w-4xl px-4 md:px-8 [&>[data-speaker=assistant]+[data-notice=task]]:-mt-5 [&>[data-speaker=assistant]+[data-speaker=assistant]]:-mt-2 [&>[data-speaker=assistant]+[data-speaker=assistant]]:border-border/60 [&>[data-speaker=assistant]+[data-speaker=assistant]]:border-t [&>[data-speaker=assistant]+[data-speaker=assistant]]:pt-4 [&>[data-speaker=user]+[data-speaker=assistant]]:-mt-5 [&>[data-speaker=user]+[data-speaker=user]]:-mt-3 [&>[data-speaker=user]+[data-work]]:-mt-5 [&>[data-work]+[data-speaker=assistant]]:-mt-2 [&>[data-work]+[data-thinking]]:-mt-3"
        style={{
          paddingTop: HEADER_INSET,
          paddingBottom:
            (composerHeight ?? DEFAULT_COMPOSER_INSET) + COMPOSER_INSET_GAP,
        }}
      >
        {startedBy && <StartedFrom startedBy={startedBy} />}
        {continuedFrom && <ContinuedFrom session={continuedFrom} />}
        {earlierRows > 0 ? (
          <EarlierRows hidden={earlierRows} onShow={showEarlier} />
        ) : (
          // Pim v2 holds older messages than the snapshot had: they come a page at a time.
          earlierOnServer && (
            <EarlierRows hidden={null} onShow={() => pimClient.loadEarlier()} />
          )
        )}
        {rows.slice(windowStart).map((row) => {
          // In a chat from before agents answered in plain text, an email is a `send_to_user` call with the inbox as its channel.
          if (row.kind === "reply" && row.sent?.sent.channel === "email") {
            return (
              <EmailedMessage
                key={row.key}
                subject={
                  row.sent.sent.title ??
                  row.sent.sent.message.split("\n")[0] ??
                  ""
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
                item={{
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: row.text }],
                }}
                at={row.at}
                provenance={row.provenance}
                mention={mention(row.key, row.text)}
                streaming={liveKeys.has(row.key)}
                pinned={row.key === latestKey}
                // Its key is its block's: the transcript entry's id, then the block's place in it.
                onFork={
                  forkable
                    ? () => fork(row.key.split(":")[0] as string)
                    : undefined
                }
                // The copies Pim keeps are in the text itself; a chat from before that has them in the call's result, which comes once the call has run.
                images={
                  sent
                    ? outputs.has(sent.call.call_id)
                      ? sentImages(outputs.get(sent.call.call_id)?.output)
                      : null
                    : liveKeys.has(row.key)
                      ? null
                      : {}
                }
                submitted={submittedAfter.get(row.key)}
                messageId={row.key.split(":")[0]}
                uiSend={sendTurn}
                chat={visit ? undefined : sessionId}
                attachments={
                  sent && sent.sent.widgets.length > 0 ? (
                    <SentWidgets
                      requested={sent.sent.widgets.length}
                      widgets={shownWidgets(
                        outputs.get(sent.call.call_id)?.output,
                      )}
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
              />
            );
          }
          const { entry } = row;
          // The task another agent handed over, said by that agent.
          if (entry.kind === "handoff") {
            const from = agents?.find(
              (candidate) => candidate.name === entry.from,
            );
            return (
              <AssistantMessage
                key={entry.key}
                speaker={<Speaker name={entry.from} agent={from} />}
                item={{
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: entry.text }],
                }}
                at={entry.at}
                pinned={entry.key === latestKey}
                images={handedImages(entry.text)}
                submitted={submittedAfter.get(entry.key)}
                messageId={entry.key}
                uiSend={sendTurn}
              />
            );
          }
          // Told between an agent's messages and its next.
          if (entry.kind === "notice" && entry.notice.model) {
            return (
              <ModelSwitchNotice key={entry.key} notice={entry.notice.model} />
            );
          }
          if (entry.kind === "notice") {
            // A decision whose approval is a step in the work is told there.
            if (entry.notice.approval && placed.has(entry.notice.approval)) {
              return <Fragment key={entry.key} />;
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
                  onEdit={
                    forkable && !liveKeys.has(entry.key) ? edit : undefined
                  }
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
                item={item as MessageItem}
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
            const artifact = artifactReference(
              outputs.get(call.call_id)?.output,
            );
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
        })}

        {empty && visit && (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 py-16 text-center">
            <p className="font-medium text-xl">
              {t("visitEmptyTitle", { username: visit })}
            </p>
            <p className="max-w-sm text-muted-foreground text-sm">
              {t("visitEmptyHint", { username: visit })}
            </p>
          </div>
        )}

        {(view.running || awaitingReply) && !replying && !held && (
          <ThinkingDot since={thinking} />
        )}

        {view.retry && !held && (
          <div className="flex items-center justify-center gap-2 text-muted-foreground text-[13px]">
            <Clock className="size-4 shrink-0" />
            {t("retryingAfterError")}
          </div>
        )}

        {shownError && (
          <ModelErrorNotice
            error={shownError}
            held={held}
            retrying={retry.isPending}
            onRetry={() => retry.mutate()}
          />
        )}

        {footer}
      </ConversationContent>
      {/* After the content, whose scroller its effects need. */}
      <ScrollMemory sessionId={sessionId} loaded={rows.length > 0} />
      <FollowOwnMessage sent={pending.length > 0} />

      <ConversationScrollButton
        bottomOffset={
          (composerCardHeight ?? DEFAULT_COMPOSER_CARD_HEIGHT) +
          SCROLL_BUTTON_GAP
        }
        mention={
          <ConversationMentionButton
            label={t("scrollToMention")}
            changes={rows.length}
          />
        }
      />
    </Conversation>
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

/**
 * Where the transcript's drawn rows begin, when older ones are held back
 * (see `transcript-window.ts`): scrolling up to it draws the next ones, and
 * so does the button, for those who can't scroll.
 */
function EarlierRows({
  hidden,
  onShow,
}: {
  hidden: number | null;
  onShow: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const button = ref.current;
    if (!button || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (seen) => {
        if (seen.some((one) => one.isIntersecting)) onShow();
      },
      { rootMargin: "400px 0px 0px 0px" },
    );
    observer.observe(button);
    return () => observer.disconnect();
  }, [onShow]);
  return (
    <Button
      ref={ref}
      variant="ghost"
      size="sm"
      className="mx-auto text-muted-foreground"
      onClick={onShow}
    >
      {hidden === null
        ? t("earlierMessagesMore")
        : t("earlierMessages", { count: String(hidden) })}
    </Button>
  );
}

/** Sending a message goes to the bottom and follows the reply, even from further up the chat. */
function FollowOwnMessage({ sent }: { sent: boolean }) {
  const { scrollToBottom } = useStickToBottomContext();
  useEffect(() => {
    if (sent) scrollToBottom();
  }, [sent, scrollToBottom]);
  return null;
}

/** Remembers where a chat is scrolled to, and goes back there when the chat opens again. */
function ScrollMemory({
  sessionId,
  loaded,
}: {
  sessionId: string;
  /** The transcript has rendered, so there is somewhere to go back to. */
  loaded: boolean;
}) {
  const { scrollRef } = useStickToBottomContext();

  // Only the first render with the transcript restores; `loaded` doesn't turn false again.
  // A chat read to the bottom goes there before it paints, not a frame later.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the session is fixed for this thread.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!loaded || !scroller) return;
    scroller.scrollTop =
      scrollPositions.get(sessionId) ?? scroller.scrollHeight;
  }, [loaded]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const remember = () => {
      const fromBottom =
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      if (fromBottom < NEAR_BOTTOM) scrollPositions.delete(sessionId);
      else scrollPositions.set(sessionId, scroller.scrollTop);
    };
    scroller.addEventListener("scroll", remember, { passive: true });
    return () => scroller.removeEventListener("scroll", remember);
  }, [scrollRef, sessionId]);

  return null;
}
