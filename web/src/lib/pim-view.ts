import type {
  AssistantMessage,
  Message,
  UserMessage,
} from "@earendil-works/pi-ai";
import type {
  AgentEvent,
  EntryRecord,
  MessageChange,
} from "@earendil-works/pi-durable";
import { redactSecrets } from "@pim/shared/redact";
import {
  APP_POST,
  compactionText,
  DIRECT_REPLY,
  fromPerson,
  HANDOFF,
  INTRODUCTION,
  isReplyReminder,
  type ModelNotice,
  modelNoticesOf,
  NOTICE_PREFIXES,
  type Provenance,
  reasoningHeadings,
  withoutFileChanges,
} from "@pim/shared/transcript";
import {
  type FunctionCallItem,
  type FunctionCallOutputItem,
  type MessageItem,
  messageText,
  type ORItem,
  type ReasoningItem,
} from "~/lib/openresponses";
import type { AgentTask, ApprovalStatus } from "~/lib/pim-api";

/**
 * Folds Pim's WebSocket stream (pi's agent events: a snapshot, then one batch
 * per commit) into what the chat shows. Pure, so it is tested without a
 * browser. pi's transcript entries become the Open Responses items parley's
 * components render: text → message, thinking → reasoning, tool calls →
 * function_call / function_call_output.
 */

/** Something Pim fed itself: an approval decision, a scheduled task, a connector event, tasks' answers, a reset. */
export type PimNotice = {
  kind:
    | "approval"
    | "schedule"
    | "event"
    | "task"
    | "coding"
    | "reset"
    | "compaction"
    | "model";
  /** One line, without the machine prefix. */
  title: string;
  /** The full text Pim received. */
  text: string;
  /** For an approval decision, the approval's id. */
  approval?: string;
  /** For a coding thread's turn ending, what the message says (see `codingNoticeOf`). */
  coding?: CodingNotice;
  /** For a model that was asked again or replaced, what happened; the line is worded where it is shown, in the person's language. */
  model?: ModelNotice;
};

/** What the message that tells an agent a coding thread it started ended a turn says (see turnEndedMessage in src/coding/supervisor.ts). Parts an older or shorter message lacks are absent. */
export type CodingNotice = {
  threadId: string;
  /** How the turn ended, such as "finished its turn". */
  outcome: string;
  state?: string;
  /** The link, as the message gave it: a path when the deployment has no public URL. */
  link?: string;
  /** The short commit its changes are committed as. */
  commit?: string;
  said?: string;
};

/** Reads the text of a coding thread's turn-ended message; null when it isn't one. */
export function codingNoticeOf(text: string): CodingNotice | null {
  const head = /^\[Coding thread ([^\]\n]+)\] It ([^\n]*?)\.?(?:\n|$)/.exec(
    text,
  );
  if (!head) return null;
  const rest = text.slice(head[0].length);
  const saidAt = rest.search(/^It last said:\n/m);
  const said =
    saidAt < 0
      ? undefined
      : rest
          .slice(saidAt)
          .replace(/^It last said:\n/, "")
          .replace(/\nLook with coding_[^\n]*$/, "")
          .trim();
  const before = saidAt < 0 ? rest : rest.slice(0, saidAt);
  const state = /^State: ([^\s.]+)\./m.exec(before)?.[1];
  const link = /^Link: (\S+)/m.exec(before)?.[1];
  const commit = /^Its changes are committed as ([0-9a-f]+)\./m.exec(
    before,
  )?.[1];
  return {
    threadId: head[1] as string,
    outcome: head[2] as string,
    ...(state ? { state } : {}),
    ...(link ? { link } : {}),
    ...(commit ? { commit: commit.slice(0, 7) } : {}),
    ...(said ? { said } : {}),
  };
}

export type ThreadEntry =
  | {
      key: string;
      kind: "item";
      item: ORItem;
      source: "user" | "agent";
      /** When it was said, in ms: when the person sent it, or when the agent finished writing it. */
      at: number;
      /** For an agent's text: who is behind the reply, as the server kept it with the message (a `send_to_user` call of the old protocol carries its own); absent when none was kept. */
      provenance?: Provenance;
      /** For a block of an assistant message: which message it is, and how it was written. */
      message?: {
        key: string /** Written as a plain-text answer, so its last text may be the reply; false for a chat from before that, whose text is private. */;
        direct: boolean;
        stop: string;
      };
      /** For the person's message that a computer app sent for them: the app's title. */
      via?: string;
    }
  /** `at` is when Pim gave it, except for a reset. */
  | { key: string; kind: "notice"; notice: PimNotice; at?: number }
  /** The task another agent handed over to this chat, by its name. */
  | { key: string; kind: "handoff"; from: string; text: string; at: number };

export type RunningTool = { callId: string; name: string; output: string };

/** Connects each handoff and its later answers, without treating a waiting task as answered. */
export function taskHistory(
  entries: readonly ThreadEntry[],
  tasks: readonly AgentTask[],
) {
  const delegations = new Map<string, AgentTask[]>();
  const notices = new Map<string, AgentTask[]>();
  const completions = new Map<string, string>();
  const calls = new Set(
    entries.flatMap((entry) =>
      entry.kind === "item" &&
      entry.item.type === "function_call" &&
      entry.item.name === "delegate"
        ? [entry.item.call_id as string]
        : [],
    ),
  );
  // A task names the call that handed it out, so a call still waiting for its answers shows them at work.
  const handedOut = new Map<string, Set<string>>();
  for (const task of tasks) {
    if (task.call === null || !calls.has(task.call)) continue;
    handedOut.set(
      task.call,
      new Set([...(handedOut.get(task.call) ?? []), task.id]),
    );
  }
  for (const entry of entries) {
    if (
      entry.kind === "item" &&
      entry.item.type === "function_call_output" &&
      calls.has(entry.item.call_id as string)
    ) {
      const output = entry.item as FunctionCallOutputItem;
      if (output.status === "incomplete" || typeof output.output !== "string")
        continue;
      // Older tasks name no call: these lines are the delegate tool's receipt, not the model's arguments.
      handedOut.set(
        output.call_id,
        new Set([
          ...(handedOut.get(output.call_id) ?? []),
          ...[...output.output.matchAll(/^Task (\S+): /gm)].map(
            (match) => match[1] as string,
          ),
        ]),
      );
    }
    if (entry.kind === "notice" && entry.notice.kind === "task") {
      const ids = new Set(
        [
          ...entry.notice.text.matchAll(
            /^(?:.+ (?:finished|didn't finish) task (\S+):|Task (\S+) for .+ was canceled:)/gm,
          ),
        ].map((match) => match[1] ?? match[2]),
      );
      const answered = tasks.filter((task) => ids.has(task.id));
      notices.set(entry.key, answered);
      for (const task of answered) completions.set(task.id, entry.key);
    }
  }
  for (const [call, ids] of handedOut) {
    const group = tasks.filter((task) => ids.has(task.id));
    // Descendants work in their own transcripts, but belong under this handoff.
    for (const task of group) {
      group.push(...tasks.filter((child) => child.parent === task.id));
    }
    if (group.length > 0) delegations.set(call, group);
  }
  const placed = new Set(
    [...delegations.values()].flat().map((task) => task.id),
  );
  return {
    delegations,
    completions,
    notices: new Map(
      [...notices].map(([key, answered]) => [
        key,
        answered.filter((task) => placed.has(task.id)),
      ]),
    ),
  };
}

export type SessionView = {
  /** The committed transcript, since the newest reset. */
  entries: readonly ThreadEntry[];
  /** The assistant message being streamed, as entries. */
  live: readonly ThreadEntry[];
  running: boolean;
  tools: readonly RunningTool[];
  /** The person's messages queued behind the running work, oldest first. */
  queue: readonly QueuedMessage[];
  /** A failed model request to be asked again: at `at`, or, at 0, when the person says so. */
  retry: ({ at: number } & ModelFailure) | null;
  error: ViewError | null;
  /**
   * The utility model's line for each tool call it described, by call id
   * (see src/progress.ts). Lines aren't stored: they last as long as the app.
   */
  lines: Readonly<Record<string, string>>;
};

/** Why a model request failed, read from its error text. */
export type ModelProblem =
  | "usage_limit"
  | "quota"
  | "unauthorized"
  | "too_long"
  | "busy"
  | "undelivered"
  | "out_of_output"
  | "other";

/**
 * A failed model request: why, its HTTP status and error type when the
 * problem is unclassified, and the provider's own answer, its credentials
 * taken out, for the person to read or pass on.
 */
export type ModelFailure = {
  problem: ModelProblem;
  code?: string;
  detail?: string;
};

export type ViewError =
  /** A failed or faulted model request. */
  | ModelFailure
  /** Any other faulted task, such as a tool's. Its message is never shown. */
  | { taskFailed: true }
  /** pi's code for any other unanswered input. */
  | { reason: string };

/** The task kinds whose work is a model request. */
const MODEL_TASKS = new Set(["pi.generation", "pi.compaction"]);

/** First match wins. */
const MODEL_PROBLEMS: ReadonlyArray<[ModelProblem, RegExp]> = [
  // OUT_OF_OUTPUT_TOKENS in @pim/shared/transcript: two answers in a row were cut off at the output limit. First, since its limit's digits could read as a status.
  ["out_of_output", /^The model ran out of output tokens/],
  // Sign in with ChatGPT: the plan's usage, or Pim's own App limit, is used up.
  [
    "usage_limit",
    /subscription_sharing_usage_limit_exceeded|Subscription Sharing usage limit/i,
  ],
  // Pim's own daily limits (QUOTA_MESSAGE in src/usage.ts).
  ["quota", /^Pim usage quota exceeded\b/],
  // The provider refused the credentials: a ChatGPT sign-in that lapsed, or a wrong or missing API key.
  [
    "unauthorized",
    /OpenAI token request failed|refresh response|Sign in to ChatGPT|invalid_grant|\b40[13]\b|unauthori[sz]ed|authentication_error|forbidden|invalid.{0,10}api.?key|missing_credentials/i,
  ],
  [
    "too_long",
    /context.?(length|window)|maximum context|too many tokens|prompt is too long/i,
  ],
  // NOT_ANSWERED in @pim/shared/transcript: the agent ended its turn without answering; and, in chats from before replies were plain text, without sending its reply.
  [
    "undelivered",
    /ended its turn without answering|did not deliver its reply/i,
  ],
  [
    "busy",
    /rate.?limit|too many requests|\b429\b|overloaded|capacity|\b50[0234]\b|unavailable|timed? ?out|network|fetch failed|connection/i,
  ],
];

/**
 * An unclassified model error's HTTP status and error type, such as
 * "400 invalid_request_error": what went wrong at a glance.
 */
export function modelErrorCode(text: string): string | undefined {
  const status = /\b([1-5]\d\d)\b/.exec(text)?.[1];
  const kind = /"(?:type|code)"\s*:\s*"(?!error")([a-z][a-z_]{2,39})"/i.exec(
    text,
  )?.[1];
  return [status, kind].filter(Boolean).join(" ") || undefined;
}

/** The most characters of a provider's answer a failure shows. */
const DETAIL_MAX = 8_000;

/** The error a model failure shows: its problem, for an unclassified one its code, and the provider's answer without its credentials. */
export function modelError(text: string): ModelFailure {
  const problem = modelProblem(text);
  const code = problem === "other" ? modelErrorCode(text) : undefined;
  const said = redactSecrets(text.trim());
  const detail =
    said.length > DETAIL_MAX ? `${said.slice(0, DETAIL_MAX)}…` : said;
  return {
    problem,
    ...(code ? { code } : {}),
    ...(detail ? { detail } : {}),
  };
}

export function modelProblem(text: string): ModelProblem {
  return (
    MODEL_PROBLEMS.find(([, pattern]) => pattern.test(text))?.[0] ?? "other"
  );
}

export const EMPTY_VIEW: SessionView = {
  entries: [],
  live: [],
  running: false,
  tools: [],
  queue: [],
  retry: null,
  error: null,
  lines: {},
};

function textOf(content: Message["content"]): string {
  if (typeof content === "string") return content;
  return content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
}

/** A user-role message Pim submitted itself, recognized by its prefix. */
export function noticeOf(text: string): PimNotice | null {
  for (const [prefix, kind] of NOTICE_PREFIXES) {
    const match = prefix.exec(text);
    if (match) {
      const coding = kind === "coding" ? codingNoticeOf(text) : null;
      if (coding)
        return {
          kind,
          title: `Coding thread ${coding.threadId} ${coding.outcome}`,
          text,
          coding,
        };
      const line = text.slice(match[0].length).split("\n")[0]?.trim() ?? "";
      return {
        kind,
        title: line.length > 120 ? `${line.slice(0, 119)}…` : line,
        text,
        ...(kind === "approval" && match[1] ? { approval: match[1] } : {}),
      };
    }
  }
  return null;
}

/** One of the person's messages waiting for the agent to finish what it's doing. */
export type QueuedMessage = {
  /** Its id in pi's inbox, which the API's `/sessions/:s/queue/:id` takes. */
  id: number;
  text: string;
  images: number;
  /** Steered: it joins the running work after the agent's current step. */
  steer: boolean;
};

type InboxItem = Extract<AgentEvent, { type: "inbox_update" }>["items"][number];

/** The person's own inputs in pi's inbox; what Pim queues for itself, such as tasks' answers, isn't theirs to change. */
function queueOf(items: readonly InboxItem[]): QueuedMessage[] {
  return items.flatMap((item) => {
    if (item.mode === "write") return [];
    const content = withoutFileChanges(item.content as UserMessage["content"]);
    const text = textOf(content);
    if (!fromPerson(text)) return [];
    const images =
      typeof content === "string"
        ? 0
        : content.filter((part) => part.type === "image").length;
    return [{ id: item.id, text, images, steer: item.mode === "steer" }];
  });
}

/** `content` without `prefix`, which its text starts with. */
function withoutPrefix(
  content: UserMessage["content"],
  prefix: string,
): UserMessage["content"] {
  if (typeof content === "string") return content.slice(prefix.length);
  let left = prefix.length;
  return content.map((part) => {
    if (part.type !== "text" || left === 0) return part;
    const cut = Math.min(left, part.text.length);
    left -= cut;
    return { ...part, text: part.text.slice(cut) };
  });
}

/**
 * Where an image part of a message is shown from: its URL when it has one, else the address Pim serves a picture it keeps in its object store from
 * (an entry names it by `mediaRef`, as `/api/media/<sha256>`), else the picture itself, still inline, as one written before pictures moved out is.
 */
export function imageSrc(part: {
  mimeType: string;
  data?: string;
  url?: unknown;
  mediaRef?: { sha256?: unknown };
}): string {
  if (typeof part.url === "string") return part.url;
  if (
    typeof part.data !== "string" &&
    typeof part.mediaRef?.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(part.mediaRef.sha256)
  )
    return `/api/media/${part.mediaRef.sha256}`;
  return `data:${part.mimeType};base64,${part.data}`;
}

/** What the person sent, as an item: its text, then its images. */
export function userItem(
  content: UserMessage["content"],
  id?: string,
): MessageItem {
  const parts = typeof content === "string" ? [] : content;
  return {
    type: "message",
    ...(id === undefined ? {} : { id }),
    role: "user",
    content: [
      { type: "input_text", text: textOf(content) },
      ...parts.flatMap((part) =>
        part.type === "image"
          ? [
              {
                type: "input_image" as const,
                image_url: imageSrc(part),
              },
            ]
          : [],
      ),
    ],
  };
}

/** One assistant content block as an item. */
function blockItem(
  block: AssistantMessage["content"][number],
  id: string,
): ORItem | null {
  switch (block.type) {
    case "text":
      return {
        type: "message",
        id,
        role: "assistant",
        content: [{ type: "output_text", text: block.text }],
      } satisfies MessageItem;
    case "thinking":
      return {
        type: "reasoning",
        id,
        summary: [{ type: "summary_text", text: block.thinking }],
      } satisfies ReasoningItem;
    case "toolCall":
      return {
        type: "function_call",
        id,
        call_id: block.id,
        name: block.name,
        arguments: JSON.stringify(block.arguments ?? {}),
      } satisfies FunctionCallItem;
    default:
      return null;
  }
}

/** The provenance the server kept with a message or one of its calls, which the projection carries on the pi message it was put back into. */
const provenanceOf = (carrier: object): { provenance?: Provenance } => {
  const { provenance } = carrier as { provenance?: Provenance };
  return provenance ? { provenance } : {};
};

/** What a message says of its models when the server kept nothing: that they are not known. Never worked out from anything else. */
export const UNKNOWN_PROVENANCE: Provenance = {
  emitter: null,
  contributors: [],
  complete: false,
};

/** One pi message as thread entries, keyed under `key`. */
export function projectMessage(message: Message, key: string): ThreadEntry[] {
  switch (message.role) {
    case "user": {
      // Pim's note of files that changed since the agent's last turn isn't the person's to read.
      const content = withoutFileChanges(message.content);
      const text = textOf(content);
      // Pim's own prompts: the introduction older chats opened with starts with its message.
      if (isReplyReminder(text) || text.startsWith(INTRODUCTION)) return [];
      const notice = noticeOf(text);
      if (notice)
        return [{ key, kind: "notice", notice, at: message.timestamp }];
      const handoff = HANDOFF.exec(text);
      if (handoff)
        return [
          {
            key,
            kind: "handoff",
            from: handoff[1] as string,
            text: text.slice(handoff[0].length),
            at: message.timestamp,
          },
        ];
      // A message a computer app sent for the person is theirs, shown with the app's name in place of the line that says it.
      const app = APP_POST.exec(text);
      return [
        {
          key,
          kind: "item",
          source: "user",
          item: userItem(app ? withoutPrefix(content, app[0]) : content, key),
          at: message.timestamp,
          ...(app && { via: app[1] as string }),
        },
      ];
    }
    case "assistant": {
      // Its timestamp is when the request started; a response being written has no duration yet.
      const at = message.timestamp + (message.durationMs ?? 0);
      // A model that was asked again or replaced for this answer is told before it, in the notice's own place in the entry.
      const told = modelNoticesOf(message).map(
        (model, index): ThreadEntry => ({
          key: `${key}:n${index}`,
          kind: "notice",
          notice: {
            kind: "model",
            title: modelNoticeText(model),
            text: modelNoticeText(model),
            model,
          },
          at: message.timestamp,
        }),
      );
      // A message the Runner wrote as a plain-text answer says so; so does the one being written, unless it is sending the old way. Any other keeps its text private, as it always was.
      const direct =
        (message as unknown as Record<string, unknown>)[DIRECT_REPLY] ===
          true ||
        (key === LIVE &&
          !message.content.some(
            (block) => block.type === "toolCall" && block.name === SEND_TO_USER,
          ));
      const blocks = message.content.flatMap((block, index): ThreadEntry[] => {
        // Empty text blocks are placeholders while a block starts.
        if (block.type === "text" && block.text === "") return [];
        const item = blockItem(block, `${key}:${index}`);
        return item
          ? [
              {
                key: `${key}:${index}`,
                kind: "item",
                source: "agent",
                item,
                at,
                ...provenanceOf(message),
                ...provenanceOf(block),
                message: { key, direct, stop: message.stopReason },
              },
            ]
          : [];
      });
      return [...told, ...blocks];
    }
    case "toolResult": {
      const rawDetails = (message as unknown as { details?: unknown }).details;
      const details =
        typeof rawDetails === "object" &&
        rawDetails !== null &&
        !Array.isArray(rawDetails)
          ? (rawDetails as Record<string, unknown>)
          : undefined;
      return [
        {
          key,
          kind: "item",
          source: "agent",
          item: {
            type: "function_call_output",
            id: key,
            call_id: message.toolCallId,
            output: textOf(message.content),
            status: message.isError ? "incomplete" : "completed",
            ...(details ? { details } : {}),
          } satisfies FunctionCallOutputItem,
          at: message.timestamp,
        },
      ];
    }
    default:
      // System prompt changes are bookkeeping.
      return [];
  }
}

/** What a model notice says in English, for a reader without the app's wording, such as the notice's own title; the chat words it in the person's language. */
function modelNoticeText(notice: ModelNotice): string {
  if (notice.kind === "retry")
    return `${notice.model} stopped responding; trying it once more`;
  return `${notice.from} ${notice.cause === "stalled" ? "stalled twice" : "wasn't available"}; continuing with ${notice.to} for the rest of this chat`;
}

export function projectEntry(entry: EntryRecord): ThreadEntry[] {
  const key = String(entry.id);
  if (entry.kind === "pi.reset") {
    return [
      {
        key,
        kind: "notice",
        notice: { kind: "reset", title: "New context", text: "" },
      },
    ];
  }
  if (entry.kind === "pi.compaction") {
    return [
      {
        key,
        kind: "notice",
        notice: {
          kind: "compaction",
          title: "Compacted earlier conversation",
          text: compactionText(entry.model?.[0]),
        },
        ...(entry.model?.[0]?.timestamp === undefined
          ? {}
          : { at: entry.model[0].timestamp }),
      },
    ];
  }
  if (entry.kind === "pi.system") return [];
  const message = entry.model?.[0];
  return message ? projectMessage(message, key) : [];
}

function appendEntry(view: SessionView, entry: EntryRecord): SessionView {
  const projected = projectEntry(entry);
  if (projected.length === 0) return view;
  // A reset starts a new context; the view shows only the active one.
  if (entry.kind === "pi.reset") return { ...view, entries: projected };
  // A compaction puts its summary in place of what it summarized: the entries before its head.
  if (entry.kind === "pi.compaction" && entry.head !== undefined) {
    const head = Number(entry.head);
    // A key is its entry's id, followed by the message's place in the entry for an assistant's.
    const kept = view.entries.filter((existing) => {
      const id = /^(\d+)(:|$)/.exec(existing.key)?.[1];
      return id === undefined || Number(id) >= head;
    });
    return {
      ...view,
      entries: [
        ...projected,
        ...kept.filter((e) => e.key !== projected[0]?.key),
      ],
    };
  }
  const known = new Set(view.entries.map((existing) => existing.key));
  const fresh = projected.filter((candidate) => !known.has(candidate.key));
  return fresh.length === 0
    ? view
    : { ...view, entries: [...view.entries, ...fresh] };
}

const LIVE = "live";

function emptyAssistant(): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "",
    provider: "",
    model: "",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
  } as AssistantMessage;
}

/** `value` with `delta` appended to the string at `path`, copying only what changes. */
function appendAt(
  value: unknown,
  path: readonly (string | number)[],
  delta: string,
): unknown {
  if (path.length === 0)
    return (typeof value === "string" ? value : "") + delta;
  const [key, ...rest] = path as [string | number, ...(string | number)[]];
  if (Array.isArray(value)) {
    const copy = [...value];
    copy[key as number] = appendAt(copy[key as number], rest, delta);
    return copy;
  }
  const object = (value ?? {}) as Record<string, unknown>;
  return { ...object, [key]: appendAt(object[key], rest, delta) };
}

/** Applies streamed changes to the message being generated. */
export function applyChanges(
  message: AssistantMessage | null,
  changes: readonly MessageChange[],
): AssistantMessage | null {
  let current = message;
  for (const change of changes) {
    if (change.type === "message") {
      current = change.message;
      continue;
    }
    const base = current ?? emptyAssistant();
    const content = [...base.content];
    const previous = content[change.contentIndex];
    switch (change.type) {
      case "text_start":
      case "thinking_start":
      case "toolcall_start":
      case "block":
        content[change.contentIndex] = change.block;
        break;
      case "text_delta":
        content[change.contentIndex] = {
          type: "text",
          text: (previous?.type === "text" ? previous.text : "") + change.delta,
        };
        break;
      case "thinking_delta":
        content[change.contentIndex] = {
          ...(previous?.type === "thinking" ? previous : {}),
          type: "thinking",
          thinking:
            (previous?.type === "thinking" ? previous.thinking : "") +
            change.delta,
        };
        break;
      case "toolcall_delta":
        // Text appended to one string in the call's arguments, such as the
        // message `send_to_user` is writing.
        if (previous?.type === "toolCall") {
          content[change.contentIndex] = {
            ...previous,
            arguments: appendAt(
              previous.arguments,
              change.path,
              change.delta,
            ) as typeof previous.arguments,
          };
        }
        break;
    }
    current = { ...base, content };
  }
  return current;
}

/** The message being streamed lives outside the view, so deltas can apply to it. */
export type StreamState = {
  view: SessionView;
  message: AssistantMessage | null;
};

export const EMPTY_STREAM: StreamState = { view: EMPTY_VIEW, message: null };

function withLive(
  state: StreamState,
  message: AssistantMessage | null,
): StreamState {
  return {
    message,
    view: {
      ...state.view,
      live: message ? projectMessage(message, LIVE) : [],
    },
  };
}

export function reduce(state: StreamState, event: AgentEvent): StreamState {
  const { view } = state;
  switch (event.type) {
    case "snapshot": {
      const message = event.generation?.message ?? null;
      return {
        message,
        view: {
          entries: event.entries.reduce(
            (next, entry) => appendEntry(next, entry),
            EMPTY_VIEW,
          ).entries,
          live: message ? projectMessage(message, LIVE) : [],
          running: event.run !== undefined,
          tools: event.tools
            .filter((slot) => slot.status === "running")
            .map((slot) => ({
              callId: slot.callId,
              name: slot.name,
              output: slot.output ?? "",
            })),
          queue: queueOf(event.inbox),
          retry: event.generation?.retry
            ? {
                at: event.generation.retry.at,
                ...modelError(event.generation.retry.error),
              }
            : null,
          error: null,
          lines: view.lines,
        },
      };
    }
    case "run_start":
      return { ...state, view: { ...view, running: true, error: null } };
    case "run_end":
      return withLive(
        { ...state, view: { ...view, running: false, tools: [], retry: null } },
        null,
      );
    case "message_start":
      return event.message.role === "assistant"
        ? withLive(state, event.message)
        : state;
    case "message_update":
      return withLive(state, applyChanges(state.message, event.changes));
    case "message_end": {
      const next = { ...state, view: appendEntry(view, event.entry) };
      return event.entry.model?.[0]?.role === "assistant"
        ? withLive(next, null)
        : next;
    }
    case "entry_appended":
      return { ...state, view: appendEntry(view, event.entry) };
    case "tool_execution_start":
      return {
        ...state,
        view: {
          ...view,
          tools: [
            ...view.tools.filter((tool) => tool.callId !== event.toolCallId),
            { callId: event.toolCallId, name: event.toolName, output: "" },
          ],
        },
      };
    case "tool_execution_update": {
      const output = event.output;
      if (!output) return state;
      return {
        ...state,
        view: {
          ...view,
          tools: view.tools.map((tool) => {
            if (tool.callId !== event.toolCallId) return tool;
            if ("set" in output) return { ...tool, output: output.set };
            return {
              ...tool,
              output:
                tool.output.slice(output.trimStart ?? 0) +
                (output.append ?? ""),
            };
          }),
        },
      };
    }
    case "tool_execution_end": {
      const next = {
        ...view,
        tools: view.tools.filter((tool) => tool.callId !== event.toolCallId),
      };
      return {
        ...state,
        view: event.entry ? appendEntry(next, event.entry) : next,
      };
    }
    case "inbox_update":
      return { ...state, view: { ...view, queue: queueOf(event.items) } };
    case "auto_retry_start":
      return {
        ...state,
        view: {
          ...view,
          retry: { at: event.at, ...modelError(event.errorMessage) },
        },
      };
    case "auto_retry_end":
      return { ...state, view: { ...view, retry: null } };
    case "task_failed": {
      // A fault's message can be a provider's or OpenAI's raw response.
      const error: ViewError = MODEL_TASKS.has(event.kind)
        ? modelError(event.message)
        : { taskFailed: true };
      return { ...state, view: { ...view, error } };
    }
    case "submission": {
      const record = event.record;
      if (
        record.status === "unanswered" &&
        record.reason !== "aborted" &&
        record.reason !== "withdrawn"
      ) {
        // A model error's detail is the provider's error text, and says
        // what happened to this input.
        if (record.reason === "model_error") {
          const detail = typeof record.detail === "string" ? record.detail : "";
          return {
            ...state,
            view: { ...view, error: modelError(detail) },
          };
        }
        // Another reason, such as "faulted", follows the task_failed of the
        // same commit, which already said more.
        if (view.error !== null) return state;
        return {
          ...state,
          view: { ...view, error: { reason: record.reason } },
        };
      }
      return state;
    }
    default:
      return state;
  }
}

export function reduceAll(
  state: StreamState,
  events: readonly AgentEvent[],
): StreamState {
  return events.reduce(reduce, state);
}

/** The tool agents spoke with before they answered in plain text: chats that hold its calls show them as replies. */
export const SEND_TO_USER = "send_to_user";

/** What a `send_to_user` call of such a chat sends; partial while it streams. */
export type Sent = {
  message: string;
  /** Where it went: this conversation, or the person's inbox. */
  channel: "chat" | "email";
  title: string | null;
  /** The widgets asked to go with it, by name; what they showed comes in the call's result. */
  widgets: string[];
};

export function sentOf(call: FunctionCallItem): Sent | null {
  if (call.name !== SEND_TO_USER) return null;
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
  } catch {
    // Not whole yet.
  }
  return {
    message: typeof args.message === "string" ? args.message : "",
    channel: args.channel === "email" ? "email" : "chat",
    title: typeof args.title === "string" ? args.title : null,
    widgets: Array.isArray(args.widgets)
      ? args.widgets.filter((ref): ref is string => typeof ref === "string")
      : [],
  };
}

/** The tool that emails the person a message: its calls are shown in the thread, as an email sent. */
export const EMAIL_ME = "email_me";

/** What an `email_me` call emails: its subject (its title, else the message's first line) and message; null until its message has started to arrive. */
export function emailOf(
  call: FunctionCallItem,
): { subject: string; text: string } | null {
  if (call.name !== EMAIL_ME) return null;
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
  } catch {
    // Not whole yet.
  }
  const text = typeof args.message === "string" ? args.message : "";
  if (text === "") return null;
  const title = typeof args.title === "string" ? args.title.trim() : "";
  return { subject: title || (text.split("\n")[0] ?? ""), text };
}

/**
 * One step of an agent's work the person doesn't read: a heading of its
 * summarized reasoning (`text` alone), a note it wrote beside its tool calls
 * (`said`), or a tool it called (`tool`), with
 * the utility model's line for the call as `text` when there is one; the
 * app names the others. A gated tool also has its approval's `status`.
 */
/** One nested capability call made inside a `codemode` script, with its Outpost label when device-bound. */
export type NestedWorkStep = {
  tool: string;
  args?: string;
  status: "running" | "ok" | "error" | "cancelled";
  ms?: number;
  error?: string;
  outpost?: string;
};

export type WorkStep = {
  tool: string | null;
  text: string | null;
  /** The agent's own words between its tool calls, as a progress note: `text` alone, in full. */
  said?: true;
  approval?: ApprovalStatus;
  /** A tool call's: when it began, as the model's answer ended. */
  at?: number;
  /** A tool call's: how long it took, until its result; null while it goes on. */
  ms?: number | null;
  /** How long of that it waited for its approval to be decided. */
  waitedMs?: number;
  /** Nested tool calls recorded by a `codemode` execution, preserving inspectable actions and Outpost labels. */
  nested?: NestedWorkStep[];
  /** Human-readable Outpost label when this step (or its nested calls) targeted a single Outpost. */
  outpost?: string;
  /** A `codemode` call's id, so its step can open the inspector and the call can be kept open in the canvas while it runs. */
  callId?: string;
  /** A `codemode` call's script, from its arguments: known as soon as the call starts, before its result arrives. */
  code?: string;
  /** A `codemode` call's output text, from its result once it finishes. */
  output?: string;
  /** Whether a `codemode` call's result was an error. */
  isError?: boolean;
};

/** An approval as the work reads it: how it stands, and when it was asked and decided. */
export type WorkApproval = {
  status: ApprovalStatus;
  createdAt: number;
  decidedAt: number | null;
};

/** Where a stretch of work's time went: the model's answers, its tool calls apart from approvals, and waiting for those. */
export type WorkTime = { thinking: number; tools: number; approvals: number };

/** One row of the chat as the person reads it. */
export type ThreadRow =
  /** Something they said, a notice, or a user-facing approval or app. */
  | { kind: "entry"; key: string; entry: ThreadEntry }
  /** What the agent replied: the text of its final answer in a turn. */
  | {
      kind: "reply";
      key: string;
      text: string;
      /** When it was written, in ms. */
      at: number;
      /** Who is behind it, as the server kept it with the message. */
      provenance: Provenance;
      /** In a chat from before agents answered in plain text, the `send_to_user` call it is: where it went, and what it asked to show. */
      sent?: { call: FunctionCallItem; sent: Sent };
    }
  /** The work the agent did before the next row, or is doing now (`live`). */
  | {
      kind: "work";
      key: string;
      steps: WorkStep[];
      /** How long it took, in ms; null while it goes on, or when it's unknown where it began. */
      ms: number | null;
      /** Where that time went, once it's known. */
      time: WorkTime | null;
      live: boolean;
    };

/**
 * When the agent's model began the answer it is on now: the latest thing said
 * or result that came since the person last spoke, while none of the calls
 * made since then goes on; null while one does.
 */
export function thinkingSince(entries: readonly ThreadEntry[]): number | null {
  const going = new Set<string>();
  let latest: number | null = null;
  for (const entry of entries) {
    if (entry.at !== undefined) latest = Math.max(latest ?? entry.at, entry.at);
    if (entry.kind !== "item") continue;
    if (entry.source === "user") going.clear();
    else if (entry.item.type === "function_call")
      going.add((entry.item as FunctionCallItem).call_id);
    else if (entry.item.type === "function_call_output")
      going.delete((entry.item as FunctionCallOutputItem).call_id);
  }
  return going.size === 0 ? latest : null;
}

/**
 * The steps an assistant block shows: its reasoning's headings, or a tool it
 * called other than to send, as the utility model's line for it if there is one.
 */
/** Finds the approval(s) matching a call ID directly or via a nested codemode call ID (`<callId>/...`). */
function approvalsForCall(
  callId: string,
  approvals: Readonly<Record<string, WorkApproval>>,
): WorkApproval[] {
  const direct = approvals[callId];
  const nested = Object.entries(approvals)
    .filter(([key]) => key.startsWith(`${callId}/`))
    .map(([, value]) => value);
  return direct ? [direct, ...nested] : nested;
}

/** The script a `codemode` call carries in its arguments, while they may still be streaming in. */
function codemodeCodeOf(call: FunctionCallItem): string | undefined {
  try {
    const args = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
    return typeof args.code === "string" && args.code ? args.code : undefined;
  } catch {
    return undefined;
  }
}

/** A tool result's text: its output as the string it was projected to, or its text parts joined. */
function outputTextOf(output: FunctionCallOutputItem): string {
  if (typeof output.output === "string") return output.output;
  return output.output
    .flatMap((part) =>
      part.type === "output_text" || part.type === "input_text"
        ? [(part as { text: string }).text]
        : [],
    )
    .join("");
}

/** Extracts inspectable nested calls from a `codemode` tool result's `details.calls`. */
function nestedStepsOf(
  details: Record<string, unknown> | undefined,
): NestedWorkStep[] {
  const raw = details?.calls;
  if (!Array.isArray(raw)) return [];
  const out: NestedWorkStep[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item))
      continue;
    const r = item as Record<string, unknown>;
    if (typeof r.name !== "string" || !r.name) continue;
    const status =
      r.status === "ok" ||
      r.status === "error" ||
      r.status === "cancelled" ||
      r.status === "running"
        ? r.status
        : "ok";
    const outpostObj =
      typeof r.outpost === "object" &&
      r.outpost !== null &&
      !Array.isArray(r.outpost)
        ? (r.outpost as Record<string, unknown>)
        : undefined;
    const outpost =
      typeof outpostObj?.label === "string" && outpostObj.label
        ? outpostObj.label
        : undefined;
    out.push({
      tool: r.name,
      ...(typeof r.args === "string" && r.args ? { args: r.args } : {}),
      status,
      ...(typeof r.durationMs === "number" ? { ms: r.durationMs } : {}),
      ...(typeof r.error === "string" && r.error ? { error: r.error } : {}),
      ...(outpost ? { outpost } : {}),
    });
  }
  return out;
}

function stepsOf(
  item: ORItem,
  lines: Readonly<Record<string, string>>,
  approvals: Readonly<Record<string, WorkApproval>>,
): WorkStep[] {
  if (item.type === "reasoning") {
    return reasoningHeadings(
      ((item as ReasoningItem).summary ?? [])
        .map((part) => part.text)
        .join("\n\n"),
    ).map((text) => ({ tool: null, text }));
  }
  if (item.type === "function_call") {
    const call = item as FunctionCallItem;
    if (call.name === SEND_TO_USER) return [];
    const matched = approvalsForCall(call.call_id, approvals);
    const status = matched.some((a) => a.status === "pending")
      ? ("pending" as const)
      : matched.some((a) => a.status === "denied")
        ? ("denied" as const)
        : matched.length > 0
          ? ("approved" as const)
          : undefined;
    // A `codemode` call keeps its id and script on its step from the start, so the step can be opened while it runs.
    const code = call.name === "codemode" ? codemodeCodeOf(call) : undefined;
    return [
      {
        tool: call.name,
        text: lines[call.call_id] ?? null,
        ...(status && { approval: status }),
        ...(call.name === "codemode"
          ? { callId: call.call_id, ...(code ? { code } : {}) }
          : {}),
      },
    ];
  }
  return [];
}

/**
 * Which messages of the thread are the final answer of their turn: for each stretch of the agent's work between the things the person or Pim said, its last plain-text
 * answer that made no tool call, and which of its text is the reply. Text in any earlier message, and text beside a tool call, is a progress note.
 */
function repliesOf(
  entries: readonly ThreadEntry[],
): Map<string, { key: string; text: string }> {
  const final = new Map<string, { key: string; text: string }>();
  const messages = new Map<
    string,
    { first: string; text: string[]; calls: boolean }
  >();
  let turn: string | null = null;
  const end = () => {
    const found = turn === null ? undefined : messages.get(turn);
    if (found && !found.calls) {
      const text = found.text.join("\n\n");
      final.set(turn as string, { key: found.first, text });
    }
    turn = null;
  };
  for (const entry of entries) {
    if (entry.kind !== "item" || entry.source !== "agent" || !entry.message) {
      // Told in its place, a model's notice is not something said: it ends nothing.
      if (entry.kind === "notice" && entry.notice.kind === "model") continue;
      if (entry.kind !== "item" || entry.source === "user") end();
      continue;
    }
    const { message } = entry;
    if (!message.direct || message.stop === "error") continue;
    const known = messages.get(message.key) ?? {
      first: "",
      text: [],
      calls: false,
    };
    messages.set(message.key, known);
    // A later message of the turn makes the one before it a progress note.
    turn = message.key;
    if (entry.item.type === "function_call") known.calls = true;
    else if (entry.item.type === "message") {
      // The reply is drawn where its first text is, which a thinking block before it does not move.
      if (known.first === "") known.first = entry.key;
      known.text.push(messageText(entry.item as MessageItem));
    }
  }
  end();
  return final;
}

/**
 * Lays the thread out as the person reads it: what they said and what the
 * agent replied. `shown` picks user-facing apps and the like, never raw tool
 * calls.
 *
 * A reply is the text of the final answer of a turn: the last assistant
 * message that makes no tool call. Everything else the agent wrote is private
 * working notes, raw reasoning and tool arguments and results, and none of it
 * is a reply: with `work`, the agent's work before each row is a work row of its
 * steps: its reasoning's headings, the notes it wrote beside its tool calls,
 * and the tools it used, or the utility model's `lines` for them. While it is
 * `running`, the work after the last row is a live work row, which grows as it
 * goes.
 *
 * Chats from before agents answered in plain text hold their replies in
 * `send_to_user` calls, which are laid out as replies as they always were; the
 * text beside them is private.
 */
export function layoutThread(
  entries: readonly ThreadEntry[],
  options: {
    shown: (call: FunctionCallItem) => boolean;
    /** A `send_to_user` call the tool refused (an unknown widget, an email that couldn't go): nothing reached the person. */
    refused?: (call: FunctionCallItem) => boolean;
    work?: {
      running: boolean;
      lines?: Readonly<Record<string, string>>;
      /** The approval each gated call (by call id) filed. */
      approvals?: Readonly<Record<string, WorkApproval>>;
    };
  },
): ThreadRow[] {
  const rows: ThreadRow[] = [];
  let steps: WorkStep[] = [];
  /** The work's tool calls, by call id, for their results to end. */
  let calls = new Map<string, WorkStep>();
  /** When each answer that called tools ended, and when the last of its calls did: calls of one answer may run side by side. */
  let rounds = new Map<number, number>();
  /** How long the work's calls waited for their approvals. */
  let waited = 0;
  let workKey = "";
  /** When the last row was said, where the work after it began. */
  let since: number | null = null;
  /** When the work's latest step ended. */
  let until: number | null = null;
  const lines = options.work?.lines ?? {};
  const approvals = options.work?.approvals ?? {};
  const replies = repliesOf(entries);
  const fold = (end: number | null, live = false) => {
    if (options.work && steps.length > 0) {
      const ms =
        !live && since !== null && end !== null
          ? Math.max(0, end - since)
          : null;
      // What the tools didn't take, the model did: writing its answers, and waiting to try again.
      const tools = [...rounds].reduce(
        (sum, [began, ended]) => sum + Math.max(0, ended - began),
        0,
      );
      rows.push({
        kind: "work",
        key: `work:${workKey}`,
        steps,
        ms,
        time:
          ms === null
            ? null
            : {
                thinking: Math.max(0, ms - tools),
                tools: Math.max(0, tools - waited),
                approvals: waited,
              },
        live,
      });
    }
    steps = [];
    calls = new Map();
    rounds = new Map();
    waited = 0;
  };
  const own = (entry: ThreadEntry) => {
    fold(until);
    rows.push({ kind: "entry", key: entry.key, entry });
    since = entry.at ?? null;
  };
  for (const entry of entries) {
    // Told in its place, but it is not something the agent or the person said: it neither ends the work before it nor starts the time of the work after it.
    if (entry.kind === "notice" && entry.notice.kind === "model") {
      fold(until);
      rows.push({ kind: "entry", key: entry.key, entry });
      continue;
    }
    if (entry.kind === "notice" || entry.kind === "handoff") {
      own(entry);
      continue;
    }
    const { item } = entry;
    switch (item.type) {
      case "message":
      case "reasoning":
        if ((item as MessageItem).role === "user") own(entry);
        else if (entry.source === "agent" && item.type === "reasoning") {
          if (steps.length === 0) workKey = entry.key;
          steps.push(...stepsOf(item, lines, approvals));
          until = entry.at;
        } else if (entry.source === "agent") {
          const { message } = entry;
          const text = messageText(item as MessageItem);
          // Text of a chat from before replies were plain text is private, and so is a failed answer's: no step of its own.
          if (!message?.direct || message.stop === "error") {
            if (steps.length === 0) workKey = entry.key;
            until = entry.at;
            break;
          }
          const reply = replies.get(message.key);
          if (reply === undefined) {
            // A note beside its tool calls, or before a later answer: the agent's own words, in the work.
            if (steps.length === 0) workKey = entry.key;
            if (text.trim() !== "")
              steps.push({ tool: null, text: text.trim(), said: true });
            until = entry.at;
          } else if (reply.key === entry.key) {
            // Nothing to read until its text starts streaming.
            if (reply.text.trim() === "") break;
            fold(entry.at);
            rows.push({
              kind: "reply",
              key: entry.key,
              text: reply.text,
              at: entry.at,
              provenance: entry.provenance ?? UNKNOWN_PROVENANCE,
            });
            since = entry.at;
          }
        }
        break;
      case "function_call": {
        const call = item as FunctionCallItem;
        const message = sentOf(call);
        if (message) {
          // Failed sends stay private too: nothing reached the person.
          if (options.refused?.(call)) break;
          // Nothing to read until its message starts streaming.
          if (message.message === "") break;
          fold(entry.at);
          rows.push({
            kind: "reply",
            key: entry.key,
            text: message.message,
            at: entry.at,
            provenance: entry.provenance ?? UNKNOWN_PROVENANCE,
            sent: { call, sent: message },
          });
          since = entry.at;
        } else if (options.shown(call)) own(entry);
        else {
          if (steps.length === 0) workKey = entry.key;
          // The call began as the model's answer that made it ended.
          for (const step of stepsOf(item, lines, approvals)) {
            step.at = entry.at;
            step.ms = null;
            calls.set(call.call_id, step);
            steps.push(step);
          }
          rounds.set(entry.at, rounds.get(entry.at) ?? entry.at);
          until = entry.at;
        }
        break;
      }
      case "function_call_output": {
        // Shown with its call; the step it ends lasted until it came.
        const output = item as FunctionCallOutputItem;
        const step = calls.get(output.call_id);
        if (step) {
          // A `codemode` step ends with its script's output and whether it errored.
          if (step.tool === "codemode") {
            step.output = outputTextOf(output);
            step.isError = output.status === "incomplete";
          }
          const nested = nestedStepsOf(output.details);
          if (nested.length > 0) {
            step.nested = nested;
            const outposts = [
              ...new Set(nested.map((n) => n.outpost).filter(Boolean)),
            ] as string[];
            if (outposts.length === 1) step.outpost = outposts[0];
          }
        }
        if (step?.at !== undefined) {
          step.ms = Math.max(0, entry.at - step.at);
          rounds.set(
            step.at,
            Math.max(rounds.get(step.at) ?? step.at, entry.at),
          );
          const matched = approvalsForCall(output.call_id, approvals);
          const totalWaited = matched.reduce(
            (sum, approval) =>
              approval.decidedAt != null
                ? sum + Math.max(0, approval.decidedAt - approval.createdAt)
                : sum,
            0,
          );
          if (totalWaited > 0) {
            step.waitedMs = totalWaited;
            waited += step.waitedMs;
          }
        }
        until = entry.at;
        break;
      }
      default:
        // Unknown internal items are not a user-facing message either.
        break;
    }
  }
  fold(until, options.work?.running);
  return rows;
}

/** The `codemode` step with `callId` among `entries`' work, committed or still live: how the inspector (modal or canvas) finds its call as the run goes on. */
export function findCodemodeStep(
  entries: readonly ThreadEntry[],
  callId: string,
): WorkStep | undefined {
  for (const row of layoutThread(entries, {
    shown: () => false,
    work: { running: true },
  })) {
    if (row.kind !== "work") continue;
    const step = row.steps.find((candidate) => candidate.callId === callId);
    if (step) return step;
  }
  return undefined;
}

/** The readable conversation as Markdown, never the agent's private working transcript. */
export function conversationMarkdown(
  entries: readonly ThreadEntry[],
  agent: string,
): string {
  const refused = new Set(
    entries.flatMap((entry) =>
      entry.kind === "item" &&
      entry.item.type === "function_call_output" &&
      entry.item.status === "incomplete"
        ? [entry.item.call_id]
        : [],
    ),
  );
  // Names are headings, not Markdown supplied by the conversation.
  const heading = (name: string) =>
    name.replace(/[\r\n]+/g, " ").replace(/[\\`*_{}[\]<>()#!|]/g, "\\$&");
  const name = heading(agent);
  return (
    layoutThread(entries, {
      shown: () => false,
      refused: (call) => refused.has(call.call_id),
    })
      // A model asked again or replaced is the app's own line, not part of what was said.
      .flatMap((row) =>
        row.kind === "work" ||
        (row.kind === "entry" &&
          row.entry.kind === "notice" &&
          row.entry.notice.kind === "model")
          ? []
          : [row],
      )
      .map((row) => {
        if (row.kind === "reply") {
          const email = row.sent?.sent.channel === "email" ? " (email)" : "";
          return `## Agent: ${name}${email}\n\n${row.text}`;
        }
        const { entry } = row;
        if (entry.kind === "notice") {
          return `## System\n\n${entry.notice.text || entry.notice.title}`;
        }
        if (entry.kind === "handoff") {
          return `## Agent: ${heading(entry.from)}\n\n${entry.text}`;
        }
        const item = entry.item as MessageItem;
        const images =
          typeof item.content === "string"
            ? []
            : item.content
                .filter((part) => part.type === "input_image")
                .map(() => "[Attached image]");
        return `## User\n\n${[messageText(item), ...images].filter(Boolean).join("\n\n")}`;
      })
      .join("\n\n---\n\n")
  );
}
