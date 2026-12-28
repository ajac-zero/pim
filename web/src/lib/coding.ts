import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentEvent, EntryRecord } from "@earendil-works/pi-durable";
import type { Activity } from "@pim/shared/activity-types";
import { maskCode } from "@pim/shared/markdown-code";
import type {
  HarnessQuotaDelta,
  HarnessQuotaSnapshot,
} from "@pim/shared/quota";
import {
  ampProjectUrl,
  isAmpProject,
  isRepository,
} from "@pim/shared/repository";
import {
  type MessagePart,
  projectEntries,
  type TranscriptMessage,
} from "@pim/shared/transcript";
import { queryOptions } from "@tanstack/react-query";
import type { TranslationKey } from "~/components/i18n";
import { ApiError, call, refusalMessage, SignInRequired } from "~/lib/pim-api";
import { applyChanges } from "~/lib/pim-view";

/*
 * Coding threads, as the API in docs/coding-api.md gives them: the types,
 * a client for its routes, and how the thread's page reads its live stream
 * Pure apart from the client, so it is tested without Pim.
 */

export type CodingThreadState =
  | "provisioning"
  | "queued"
  | "idle"
  | "running"
  | "waiting_input"
  | "failed"
  | "archived";

export type CodingHarness =
  | "pi"
  | "claude-code"
  | "codex"
  | "antigravity"
  | "muse"
  | "mistral-vibe"
  | "amp";

export const HARNESS_NAMES: Record<CodingHarness, string> = {
  pi: "Pi",
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  muse: "Muse Code",
  "mistral-vibe": "Mistral Vibe",
  amp: "Amp",
};

/** The workspace providers a thread runs on, by id, as the admin's compute settings name them; another shows its id. */
export const WORKSPACE_PROVIDER_NAMES: Record<string, string> = {
  compose: "Sandbox manager",
  cloudflare: "Cloudflare Containers",
};

export const workspaceProviderName = (id: string): string =>
  WORKSPACE_PROVIDER_NAMES[id] ??
  (id.startsWith("outpost:") ? "Your Outpost" : id);

export type CodingCreator =
  | { type: "person" }
  | { type: "agent"; agent: string; chat: string };

export type QueuePlace = { position: number; reason: string; detail?: string };

export type AgentProfile = {
  providerId: string;
  model: string;
  thinking?: "minimal" | "low" | "medium" | "high" | "xhigh";
};

export type CodingThreadSummary = {
  resolvedProfile?: CodingThreadView["resolvedProfile"];
  activity?: Activity;
  id: string;
  url: string;
  repo: string;
  ref: string;
  branch: string;
  task: string;
  state: CodingThreadState;
  stateReason: string | null;
  queue: QueuePlace | null;
  createdBy: CodingCreator;
  parent: string | null;
  /** The chat it was started from, which the chat list shows it under. */
  chat: string | null;
  harness: CodingHarness;
  spentUsd: number;
  /** The most it may spend; null when none was set. */
  budgetUsd: number | null;
  createdAt: number;
  updatedAt: number;
  /** When its latest turn ended; null before its first. */
  lastTurnEndedAt: number | null;
  /** When the person last viewed it; null if never. */
  lastSeenAt: number | null;
};

export type CodingCheckpoint = {
  seq: number;
  sha: string;
  message: string;
  operationId: string | null;
  createdAt: number;
};

/** The repository's prepared environment in a thread's workspace (docs/coding-api.md). Durations are milliseconds. */
export type CodingEnvironment = {
  state:
    | "none"
    | "unsupported"
    | "restoring"
    | "cached"
    | "building"
    | "failed";
  reason?: string;
  key: string | null;
  source: "settings" | "env" | "repository" | "mise" | "devcontainer" | null;
  builtAt: number | null;
  pool?: string | null;
  restoredFromKey: string | null;
  provisionMs: number | null;
  restoreMs: number | null;
  setupMs: number | null;
  snapshotMs: number | null;
  snapshotBytes: number | null;
  snapshotKept: boolean | null;
  readyFrom: "snapshot" | "setup" | null;
  preparedAt: number | null;
  rebuildRequested: boolean;
  error?: string;
  toolchains: CodingToolchain[];
  dependencies: CodingDependencies[];
  testCommands: CodingTestCommand[];
  notes: string[];
  services: CodingEnvService[];
  cachePaths: string[];
};

/** A service the repository's .pim/env.json declares; it is described, not started. */
export type CodingEnvService = {
  name: string;
  command: string;
  port: number;
  ready?: string;
  preview?: boolean;
};

/** How far a toolchain's or the dependencies' install got; `present` is the workspace image's own, and `cached` came with the snapshot. */
export type CodingProvisionStatus =
  | "pending"
  | "installed"
  | "cached"
  | "failed"
  | "skipped"
  | "present";

/** A toolchain the repository pins, where its version came from, and how its install went. */
export type CodingToolchain = {
  tool: string;
  version: string | null;
  source:
    | "mise"
    | "devcontainer"
    | "manifest"
    | "dockerfile"
    | "default"
    | "image";
  from: string;
  status: CodingProvisionStatus;
  error?: string;
};

/** A dependency install run for one of the repository's lockfiles. */
export type CodingDependencies = {
  tool: string;
  command: string;
  from: string;
  status: CodingProvisionStatus;
  error?: string;
};

/** A command the repository checks itself with, and the file it was found in. */
export type CodingTestCommand = {
  command: string;
  source: "mise" | "make" | "package.json" | "ci" | "default" | "pim";
  from: string;
};

/** The person's settings for one repository. */
export type CodingRepoSettings = {
  repo: string;
  setupScript: string | null;
  updatedAt: number | null;
};

/** The most a setup script may be, as the API enforces it. */
export const MAX_SETUP_SCRIPT_BYTES = 64 * 1024;

export const setupScriptBytes = (script: string) =>
  new TextEncoder().encode(script).byteLength;

/** `acme/widgets` from a repository's address, in the form the settings routes take. */
export const repoSettingsPath = (url: string) =>
  `/coding/repos/${repoName(url).split("/").map(encodeURIComponent).join("/")}/settings`;

/** How long ago `at` was, in the locale's words ("3 hours ago"). */
export function formatAgo(at: number, now: number, locale: string): string {
  const seconds = Math.round((at - now) / 1000);
  const units = [
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
  ] as const;
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size)
      return format.format(Math.round(seconds / size), unit);
  }
  return format.format(Math.min(seconds, 0), "second");
}

export type CodingThreadView = {
  activity?: Activity;
  id: string;
  threadId: string;
  url: string;
  task: string;
  status: CodingThreadState;
  position?: number;
  reason?: string;
  state: CodingThreadState;
  stateReason: string | null;
  stateDetail: string | null;
  repo: { url: string; ref: string; branch: string; baseSha: string | null };
  profile: AgentProfile;
  resolvedProfile?: {
    provider: string;
    model: string;
    source: "explicit" | "space default" | "harness default" | null;
  } | null;
  harness: CodingHarness;
  /** The harness's subscription quota as last read for the person, when it can be asked (Muse Code, Codex, Antigravity, Mistral Vibe). */
  quota?: HarnessQuotaSnapshot | null;
  /** What the thread's last turn consumed of that quota, when it was read around the turn. */
  lastQuotaDelta?: HarnessQuotaDelta | null;
  workspaceProvider: string;
  provider: string;
  pool: string;
  placementReason: "pinned" | "priority" | "overflow";
  /** The same, in full: the pool and the provider behind it, the pool's priority, and the pools it couldn't and why. Null until the thread is placed. */
  placement: {
    kind: "pinned" | "priority" | "overflow";
    pool: string;
    provider: string;
    priority: number;
    skipped: { pool: string; reason: string }[];
  } | null;
  providerKind?: "workspace" | "agent-hosted";
  orb?: { url: string } | null;
  cost?: number | null;
  costNote?: string | null;
  slot: "none" | "queued" | "held";
  /** Whether the thread's workspace files are still there (an outpost thread's persist whether or not it holds anything). */
  workspacePresent?: boolean;
  queue: QueuePlace | null;
  budgetUsd: number | null;
  spentUsd: number;
  currentOperation: string | null;
  inbox: number;
  checkpoint: CodingCheckpoint | null;
  createdBy: CodingCreator;
  parentThread: string | null;
  environment: CodingEnvironment;
  createdAt: number;
  updatedAt: number;
};

/** A pool a thread may be pinned to, from `/coding/destinations`: the deployment's pools and the person's own outpost pools. */
export type CodingDestinationPool = {
  id: string;
  provider: string;
  ownerId: string | null;
  computerId: string | null;
  size: number;
  priority: number;
  enabled: boolean;
  held: number;
  waiting: number;
};

/** One paired outpost from `/coding/destinations`, with why it cannot run a thread yet when it cannot. */
export type CodingDestinationOutpost = {
  computerId: string;
  name: string;
  online: boolean;
  platform: string;
  supportsCoding: boolean;
  blockedReason: string | null;
  codingProjectsDir?: string | null;
  poolId: string | null;
};

export type StartCodingThread = {
  provider?: string;
  /** The pool to pin the thread to (a deployment pool, or the person's registered outpost pool). */
  pool?: string;
  repo: string;
  ref?: string;
  task: string;
  /** The model it runs on: always named, since no thread starts on whatever a harness or the deployment would pick. */
  profile: AgentProfile;
  harness?: CodingHarness;
  chat?: string;
  budgetUsd?: number;
  parent?: string;
  operationId?: string;
};

export type CodingPushRequested = {
  approval: string;
  status: "pending" | "approved" | "denied";
  branch: string;
  head: string;
  bytes: number;
  summary: string;
};

export type CodingErrorCode =
  | "invalid"
  | "unsupported"
  | "forbidden"
  | "not_found"
  | "archived"
  | "budget_spent"
  | "not_cancellable"
  | "workspace_not_running"
  | "nothing_to_push"
  | "github_app_not_configured"
  | "push_refused"
  | "conflict";

/** One line of `GET …/events`: pi's agent events, what `bash` and `test` print as they run, and a CLI harness's text as it writes it. */
export type CodingStreamMessage =
  | Extract<AgentEvent, { type: "snapshot" }>
  | { type: "events"; events: AgentEvent[] }
  | { type: "output"; tool: "bash" | "test"; callId: string; data: string }
  | { type: "partial"; kind: "text" | "thinking"; text: string };

/**
 * Which harness logins the person has, as `GET /api/coding/vault/:harness` says it; never what one holds.
 * Muse Code takes a login or an API key, and says which one it is connected with.
 */
export type HarnessLoginStatus = {
  harness: ConnectableHarness;
  connected: boolean;
  updatedAt: number | null;
  byteLength: number | null;
  method?: "subscription" | "api_key";
  /** The subscription quota last read for the harness, when it can be asked and one was read. */
  quota?: HarnessQuotaSnapshot | null;
};

/** The harnesses a person connects with their own account: every one but Pi. */
export type ConnectableHarness = Exclude<CodingHarness, "pi">;

/** The harnesses a person connects with an API key they give Pim: Amp only that way, Muse Code and Mistral Vibe also with a subscription sign-in. */
export type ApiKeyHarness = "mistral-vibe" | "amp" | "muse";

export function isApiKeyHarness(
  harness: CodingHarness,
): harness is ApiKeyHarness {
  return harness === "mistral-vibe" || harness === "amp" || harness === "muse";
}

/**
 * A sign-in to a harness with the person's subscription, through the CLI's
 * own sign-in. With `userCode`, the person enters that code on the page at
 * `url` and the CLI finishes by itself (Codex's device code); without it,
 * they paste the code the page shows (Claude Code).
 */
export type HarnessSignIn = {
  harness: ConnectableHarness;
  state:
    | "none"
    | "starting"
    | "waiting_code"
    | "completing"
    | "connected"
    | "failed";
  url: string | null;
  userCode: string | null;
  error: string | null;
};

/** The coding vault's routes the web app uses: a harness's login, connecting it and disconnecting it. */
export type CodingVaultApi = {
  status: (harness: ConnectableHarness) => Promise<HarnessLoginStatus>;
  disconnect: (harness: ConnectableHarness) => Promise<HarnessLoginStatus>;
  signIn: (harness: ConnectableHarness) => Promise<HarnessSignIn>;
  /** Where a sign-in is, for one that finishes by itself. */
  signInStatus: (harness: ConnectableHarness) => Promise<HarnessSignIn>;
  sendCode: (
    harness: ConnectableHarness,
    code: string,
  ) => Promise<HarnessSignIn>;
  cancelSignIn: (harness: ConnectableHarness) => Promise<HarnessSignIn>;
  /** Stores the harness's API key; the answer says only that it is connected. */
  saveApiKey: (
    harness: ApiKeyHarness,
    apiKey: string,
  ) => Promise<HarnessLoginStatus>;
  /** Reads the harness's subscription quota now; the answer is the fresh reading, or null when none could be read. */
  refreshQuota: (harness: ConnectableHarness) => Promise<{
    harness: ConnectableHarness;
    quota: HarnessQuotaSnapshot | null;
  }>;
};

/** The deployment's Gitea connection, as `GET /api/coding/gitea/status` says it; never a token. */
export type GiteaStatus = {
  configured: boolean;
  connected: boolean;
  login: string | null;
  needsReconnect: boolean;
};

export type { MessagePart, TranscriptMessage };

/** Every route of the coding threads API the web app uses. Tests give the pages a fake. */
export type CodingApi = {
  list: () => Promise<{ threads: CodingThreadSummary[] }>;
  /** Where a thread may run, and the person's paired outposts with their live state; absent in older fakes. */
  destinations?: () => Promise<{
    pools: CodingDestinationPool[];
    outposts: CodingDestinationOutpost[];
  }>;
  /** Registers one paired outpost as the person's own pool, answering its pool id. */
  registerOutpost?: (
    computerId: string,
  ) => Promise<{ poolId: string; computerId: string; name: string }>;
  start: (input: StartCodingThread) => Promise<CodingThreadView>;
  thread: (id: string) => Promise<CodingThreadView>;
  transcript: (id: string) => Promise<{ messages: TranscriptMessage[] }>;
  steer: (
    id: string,
    body: { text: string; interrupt?: boolean; operationId?: string },
  ) => Promise<CodingThreadView>;
  abort: (id: string) => Promise<CodingThreadView>;
  continue: (
    id: string,
    body: { budgetUsd?: number; operationId?: string },
  ) => Promise<CodingThreadView>;
  cancel: (id: string) => Promise<CodingThreadView>;
  archive: (
    id: string,
    opts?: { discardUnsaved?: boolean },
  ) => Promise<CodingThreadView>;
  /** Says the person has viewed the thread, so it is no longer unread. */
  seen: (id: string) => Promise<{ seen: true }>;
  push: (
    id: string,
    body?: { branch?: string },
  ) => Promise<CodingPushRequested>;
  rebuildEnvironment: (id: string) => Promise<CodingEnvironment>;
  repoSettings: (repoUrl: string) => Promise<CodingRepoSettings>;
  setRepoSettings: (
    repoUrl: string,
    setupScript: string | null,
  ) => Promise<CodingRepoSettings>;
  /** The live stream until `signal` aborts or Pim closes it. */
  events: (
    id: string,
    signal: AbortSignal,
  ) => AsyncIterable<CodingStreamMessage>;
  vault: CodingVaultApi;
  gitea: {
    status: () => Promise<GiteaStatus>;
    /** Admin only. */
    disconnect: () => Promise<GiteaStatus>;
  };
};

/** Where the admin's browser goes to sign Pim in to Gitea. */
export const GITEA_AUTHORIZE_PATH = "/api/coding/gitea/authorize";

const vaultPath = (harness: string, rest = "") =>
  `/coding/vault/${encodeURIComponent(harness)}${rest}`;

const path = (id: string, rest = "") =>
  `/coding/threads/${encodeURIComponent(id)}${rest}`;
const post = (body?: unknown): RequestInit => ({
  method: "POST",
  body: JSON.stringify(body ?? {}),
});

export const codingApi: CodingApi = {
  list: () => call("/coding/threads"),
  destinations: () => call("/coding/destinations"),
  registerOutpost: (computerId) =>
    call("/coding/destinations", post({ computerId })),
  start: (input) => call("/coding/threads", post(input)),
  thread: (id) => call(path(id)),
  transcript: (id) => call(path(id, "/transcript")),
  steer: (id, body) => call(path(id, "/steer"), post(body)),
  abort: (id) => call(path(id, "/abort"), post()),
  continue: (id, body) => call(path(id, "/continue"), post(body)),
  cancel: (id) => call(path(id, "/cancel"), post()),
  archive: (id, opts) =>
    call(
      path(id, "/archive"),
      post(opts?.discardUnsaved ? { discardUnsaved: true } : {}),
    ),
  seen: (id) => call(path(id, "/seen"), post()),
  push: (id, body) => call(path(id, "/push"), post(body)),
  rebuildEnvironment: (id) => call(path(id, "/environment/rebuild"), post()),
  repoSettings: (repoUrl) => call(repoSettingsPath(repoUrl)),
  setRepoSettings: (repoUrl, setupScript) =>
    call(repoSettingsPath(repoUrl), {
      method: "PUT",
      body: JSON.stringify({ setupScript }),
    }),
  events: async function* (id, signal) {
    const response = await fetch(`/api${path(id, "/events")}`, {
      signal,
      redirect: "manual",
      headers: { accept: "application/x-ndjson" },
    });
    if (response.type === "opaqueredirect" || response.status === 401) {
      throw new SignInRequired();
    }
    if (!response.ok || !response.body) {
      const body = (await response.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      throw new ApiError(
        response.status,
        refusalMessage(body, response.status),
        body,
      );
    }
    yield* ndjson<CodingStreamMessage>(response.body);
  },
  gitea: {
    status: () => call("/coding/gitea/status"),
    disconnect: () => call("/coding/gitea/connection", { method: "DELETE" }),
  },
  vault: {
    status: (harness) => call(vaultPath(harness)),
    disconnect: (harness) => call(vaultPath(harness), { method: "DELETE" }),
    signIn: (harness) => call(vaultPath(harness, "/login"), post()),
    signInStatus: (harness) => call(vaultPath(harness, "/login")),
    sendCode: (harness, code) =>
      call(vaultPath(harness, "/login/code"), post({ code })),
    cancelSignIn: (harness) =>
      call(vaultPath(harness, "/login"), { method: "DELETE" }),
    saveApiKey: (harness, apiKey) =>
      call(vaultPath(harness, "/api-key"), {
        method: "PUT",
        body: JSON.stringify({ apiKey }),
      }),
    refreshQuota: (harness) =>
      call(vaultPath(harness, "/quota/refresh"), post()),
  },
};

/** The objects of a newline-delimited JSON body, one a line; a line that isn't JSON is skipped. */
export async function* ndjson<T>(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<T> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const parse = (line: string): T[] => {
    const text = line.trim();
    if (!text) return [];
    try {
      return [JSON.parse(text) as T];
    } catch {
      return [];
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) yield* parse(line);
    }
    yield* parse(buffer + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

/** The code a refusal came with, from the API's table of errors; null for anything else. */
export function codingErrorCode(error: unknown): CodingErrorCode | null {
  if (!(error instanceof ApiError)) return null;
  const code = error.body?.code;
  return typeof code === "string" ? (code as CodingErrorCode) : null;
}

/** States where the thread's work hasn't started or is under way, so its page and the list check back often. */
export const ACTIVE_STATES: readonly CodingThreadState[] = [
  "provisioning",
  "queued",
  "running",
];

export const STATE_TEXT: Record<CodingThreadState, TranslationKey> = {
  provisioning: "codingStateProvisioning",
  queued: "codingStateQueued",
  idle: "codingStateIdle",
  running: "codingStateRunning",
  waiting_input: "codingStateWaitingInput",
  failed: "codingStateFailed",
  archived: "codingStateArchived",
};

/**
 * A thread's state as the mark on its icon says it, the one a chat's icon
 * has: a running thread is working (the spinner), a queued one waits for a slot, and a provisioning one is setting up its environment; one waiting for the
 * person needs attention; a failed one is an error. Between turns and
 * archived ones show nothing, or the unread mark when the thread has
 * output the person hasn't viewed (`codingUnread`).
 */
export function codingStateBadge(
  state: CodingThreadState,
  unread = false,
):
  | "working"
  | "queued"
  | "setting-up"
  | "attention"
  | "error"
  | "unread"
  | null {
  switch (state) {
    case "provisioning":
      return "setting-up";
    case "queued":
      return "queued";
    case "running":
      return "working";
    case "waiting_input":
      return "attention";
    case "failed":
      return "error";
    case "idle":
      return unread ? "unread" : null;
    case "archived":
      return null;
  }
}

/** Whether a thread's last turn ended after the person last viewed it. */
export function codingUnread(
  thread: Pick<CodingThreadSummary, "lastTurnEndedAt" | "lastSeenAt">,
): boolean {
  return (
    thread.lastTurnEndedAt !== null &&
    thread.lastTurnEndedAt > (thread.lastSeenAt ?? 0)
  );
}

/** The threads started from each chat, oldest first, for the chat list to nest under it. */
export function codingByChat(
  threads: readonly CodingThreadSummary[],
): Map<string, CodingThreadSummary[]> {
  const byChat = new Map<string, CodingThreadSummary[]>();
  for (const thread of [...threads].sort((a, b) => a.createdAt - b.createdAt)) {
    if (thread.chat) {
      byChat.set(thread.chat, [...(byChat.get(thread.chat) ?? []), thread]);
    }
  }
  return byChat;
}

/** What a queued thread waits for, in words. */
export function queueReasonKey(reason: string): TranslationKey {
  switch (reason) {
    case "slots_full":
      return "codingQueueSlotsFull";
    case "low_disk":
      return "codingQueueLowDisk";
    case "budget_cap":
      return "codingQueueBudgetCap";
    default:
      return "codingQueueOther";
  }
}

/** Why a thread stopped or failed, in words: a key and what fills it. Null where the state says enough. */
export function stateReasonKey(
  reason: string | null,
): { key: TranslationKey; reason?: string } | null {
  // The environment banner says it, with the error and a retry.
  if (reason === null || reason === "environment_failed") return null;
  if (reason.startsWith("queue_expired")) {
    const waited = reason.split(":")[1] ?? "";
    return { key: "codingReasonQueueExpired", reason: waited };
  }
  switch (reason) {
    case "budget":
      return { key: "codingReasonBudget" };
    case "no_backend":
      return { key: "codingReasonNoBackend" };
    case "compute_quota":
      return { key: "codingReasonComputeQuota" };
    case "aborted":
      return { key: "codingReasonAborted" };
    case "cancelled":
      return { key: "codingReasonCancelled" };
    case "low_disk":
    case "workspace_capacity":
      return { key: "codingReasonCapacity" };
    case "workspace":
      return { key: "codingReasonWorkspace" };
    case "login_required":
      return { key: "codingReasonLoginRequired" };
    case "harness_busy":
      return { key: "codingReasonHarnessBusy" };
    case "interrupted":
      return { key: "codingReasonInterrupted" };
    case "timeout":
      return { key: "codingReasonTimeout" };
    case "stalled":
      return { key: "codingReasonStalled" };
    case "workspace_retained":
      return { key: "codingReasonWorkspaceRetained" };
    default:
      return { key: "codingReasonOther", reason };
  }
}

/** `https://github.com/acme/widgets` as `acme/widgets`, whichever host it is on. */
export function repoName(url: string): string {
  return url.replace(/^https:\/\/[^/]+\//, "").replace(/\/$/, "");
}

/** Whether a repository's address is on Gitea (any host but GitHub's and Amp's). */
export const isGiteaRepo = (url: string) =>
  new URL(url).hostname !== "github.com" && !isAmpProject(url);

export type StartForm = {
  repo: string;
  ref: string;
  task: string;
  budget: string;
  /** The coding agent that runs it; Pi when absent. */
  harness?: CodingHarness;
  /** The model's provider, set along with `model` by choosing one of the space's models (Pi). */
  modelProvider?: string;
  /** The model it runs on, which has to be chosen or typed: Pi's is one of the space's models, another harness's is its CLI's model (`default` for the CLI's own), and Amp's is `provider/model`. */
  model?: string;
  /** Where it runs: empty for automatic placement, a pool id, or `computer:<id>` for a paired outpost not yet registered as a pool. */
  destination?: string;
};

/** The harnesses a thread can be started on. */
export const START_HARNESSES: readonly CodingHarness[] = [
  "pi",
  "claude-code",
  "codex",
  "antigravity",
  "muse",
  "mistral-vibe",
  "amp",
];

export type StartProblems = Partial<Record<keyof StartForm, TranslationKey>>;

const REPO_URL = /^https:\/\/[a-z0-9.-]+(:\d+)?\/[\w.-]+\/[\w.-]+\/?$/;
export const MAX_TASK = 2000;

/** The vendor each CLI harness's profile names as its provider (docs/coding-api.md). */
const CLI_PROVIDERS: Partial<Record<CodingHarness, string>> = {
  "claude-code": "claude-code",
  codex: "codex",
  antigravity: "antigravity",
  muse: "meta",
  "mistral-vibe": "mistral-vibe",
};

/**
 * The model the form names, as the API takes it, or null while none is named: a Pi thread's is the model
 * chosen from the space's, a CLI's is the model typed for it, and an Amp thread's is typed as `provider/model`.
 */
export function startProfile(form: StartForm): AgentProfile | null {
  const model = (form.model ?? "").trim();
  if (!model) return null;
  const harness = form.harness ?? "pi";
  if (harness === "pi") {
    const provider = (form.modelProvider ?? "").trim();
    return provider ? { providerId: provider, model } : null;
  }
  if (harness === "amp") {
    const slash = model.indexOf("/");
    const providerId = model.slice(0, slash).trim();
    const name = model.slice(slash + 1).trim();
    return slash > 0 && name ? { providerId, model: name } : null;
  }
  return { providerId: CLI_PROVIDERS[harness] ?? harness, model };
}

/** What's wrong with the start form, by field; empty when it can be sent. */
export function startProblems(form: StartForm): StartProblems {
  const problems: StartProblems = {};
  const repo = form.repo.trim();
  if (!repo) problems.repo = "codingRepoMissing";
  else if (!ampProjectUrl(repo) && !(REPO_URL.test(repo) && isRepository(repo)))
    problems.repo = "codingRepoInvalid";
  else if (isAmpProject(repo) && form.harness !== "amp")
    problems.repo = "codingRepoAmpOnly";
  const task = form.task.trim();
  if (!task) problems.task = "codingTaskMissing";
  else if (task.length > MAX_TASK) problems.task = "codingTaskTooLong";
  const budget = form.budget.trim();
  if (budget && !(Number(budget) > 0)) problems.budget = "codingBudgetInvalid";
  if (!startProfile(form)) {
    problems.model =
      form.harness === "amp" && (form.model ?? "").trim()
        ? "codingAmpModelInvalid"
        : "codingModelMissing";
  }
  return problems;
}

/** The start form as the API takes it; `pool` is the destination already resolved to a pool id, when the form named one that needed registering first. */
export function startInput(
  form: StartForm,
  operationId: string,
  pool?: string,
): StartCodingThread {
  const ref = form.ref.trim();
  const budget = form.budget.trim();
  const profile = startProfile(form);
  // A form without a model can't be sent: the person is asked for one first.
  if (!profile) throw new Error("A coding thread needs a model");
  return {
    repo: form.repo.trim().replace(/\/$/, ""),
    task: form.task.trim(),
    profile,
    ...(ref ? { ref } : {}),
    ...(budget ? { budgetUsd: Number(budget) } : {}),
    ...(form.harness && form.harness !== "pi" ? { harness: form.harness } : {}),
    ...(form.harness === "amp" ? { provider: "orbs" } : {}),
    ...(form.harness === "amp"
      ? {}
      : pool
        ? { pool }
        : form.destination && !form.destination.startsWith("computer:")
          ? { pool: form.destination }
          : {}),
    operationId,
  };
}

/* The live transcript. */

export type RunningTool = { callId: string; name: string; output: string };

/**
 * The thread's conversation as its page shows it: the messages, each once by
 * its pi entry id however often it arrives (the transcript route, the
 * stream's snapshot after every reconnect, and its events), the message
 * being written, and the tools at work with what they printed.
 */
export type LiveTranscript = {
  messages: TranscriptMessage[];
  writing: AssistantMessage | null;
  tools: RunningTool[];
  running: boolean;
};

export const EMPTY_LIVE: LiveTranscript = {
  messages: [],
  writing: null,
  tools: [],
  running: false,
};

/** How much of a running command's output the page keeps. */
const OUTPUT_TAIL = 8000;

/** Messages added in order, each replacing the one with its id in place. */
export function mergeMessages(
  messages: readonly TranscriptMessage[],
  incoming: readonly TranscriptMessage[],
): TranscriptMessage[] {
  if (incoming.length === 0) return messages as TranscriptMessage[];
  const next = [...messages];
  const at = new Map(next.map((message, index) => [message.id, index]));
  for (const message of incoming) {
    const index = at.get(message.id);
    if (index === undefined) {
      at.set(message.id, next.length);
      next.push(message);
    } else next[index] = message;
  }
  return next;
}

/** pi entries as the transcript route projects them, with the thread's own notices. A queued steer's entry keeps its mark, so its row says the agent has not read it yet; the user message delivery writes has the same id and replaces it. */
export function projectCodingEntries(
  entries: readonly EntryRecord[],
): TranscriptMessage[] {
  return entries.flatMap((entry): TranscriptMessage[] => {
    if (entry.kind === "steer.queued") {
      const model = entry.model?.[0];
      const text =
        model?.role === "user"
          ? typeof model.content === "string"
            ? model.content
            : model.content
                .flatMap((part) => (part.type === "text" ? [part.text] : []))
                .join("\n")
          : "";
      return text
        ? [
            {
              id: String(entry.id),
              role: "user",
              parts: [{ type: "text", text }],
              timestamp: model?.role === "user" ? model.timestamp : 0,
              steerQueued: true,
            },
          ]
        : [];
    }
    if (entry.kind === "app.budget_stop") {
      // Tokens only in the entries of older threads, stopped at a token ceiling Pim no longer sets.
      const data = (entry.data ?? {}) as {
        budgetUsd?: number;
        spentUsd?: number;
        tokens?: number;
        tokenCeiling?: number;
      };
      return [
        {
          id: String(entry.id),
          role: "notice",
          parts: [
            {
              type: "text",
              text:
                data.tokenCeiling !== undefined
                  ? `Stopped: the thread used ${(data.tokens ?? 0).toLocaleString("en-US")} of the ${data.tokenCeiling.toLocaleString("en-US")} tokens its $${data.budgetUsd ?? 0} budget allows.`
                  : `Stopped: the thread spent $${(data.spentUsd ?? 0).toFixed(2)} of its $${data.budgetUsd ?? 0} budget.`,
            },
          ],
          timestamp: 0,
        },
      ];
    }
    return projectEntries([entry]);
  });
}

function reduceEvent(state: LiveTranscript, event: AgentEvent): LiveTranscript {
  switch (event.type) {
    case "snapshot":
      return {
        messages: mergeMessages(
          state.messages,
          projectCodingEntries(event.entries),
        ),
        writing: event.generation?.message ?? null,
        tools: event.tools
          .filter((slot) => slot.status === "running")
          .map((slot) => ({
            callId: slot.callId,
            name: slot.name,
            output: (slot.output ?? "").slice(-OUTPUT_TAIL),
          })),
        running: event.run !== undefined,
      };
    case "run_start":
      return { ...state, running: true };
    case "run_end":
      return { ...state, running: false, writing: null, tools: [] };
    case "message_start":
      return event.message.role === "assistant"
        ? { ...state, writing: event.message }
        : state;
    case "message_update":
      return { ...state, writing: applyChanges(state.writing, event.changes) };
    case "message_end":
      return {
        ...state,
        messages: mergeMessages(
          state.messages,
          projectCodingEntries([event.entry]),
        ),
        writing:
          event.entry.model?.[0]?.role === "assistant" ? null : state.writing,
      };
    case "entry_appended":
      // A CLI harness's message, once complete, replaces the text it was writing.
      return {
        ...state,
        messages: mergeMessages(
          state.messages,
          projectCodingEntries([event.entry]),
        ),
        writing:
          event.entry.model?.[0]?.role === "assistant" ? null : state.writing,
      };
    case "tool_execution_start":
      return {
        ...state,
        tools: [
          ...state.tools.filter((tool) => tool.callId !== event.toolCallId),
          { callId: event.toolCallId, name: event.toolName, output: "" },
        ],
      };
    case "tool_execution_end":
      return {
        ...state,
        tools: state.tools.filter((tool) => tool.callId !== event.toolCallId),
        messages: event.entry
          ? mergeMessages(state.messages, projectCodingEntries([event.entry]))
          : state.messages,
      };
    default:
      return state;
  }
}

/** One line of the live stream folded into the transcript. */
export function reduceLive(
  state: LiveTranscript,
  message: CodingStreamMessage,
): LiveTranscript {
  switch (message.type) {
    case "snapshot":
      return reduceEvent(state, message);
    case "events":
      return message.events.reduce(reduceEvent, state);
    case "partial":
      return { ...state, writing: appendPartial(state.writing, message) };
    case "output": {
      const known = state.tools.some((tool) => tool.callId === message.callId);
      const tools = known
        ? state.tools
        : [
            ...state.tools,
            { callId: message.callId, name: message.tool, output: "" },
          ];
      return {
        ...state,
        tools: tools.map((tool) =>
          tool.callId === message.callId
            ? {
                ...tool,
                output: (tool.output + message.data).slice(-OUTPUT_TAIL),
              }
            : tool,
        ),
      };
    }
    default:
      return state;
  }
}

/** A CLI harness's piece of text or thinking added to the message it is writing, which starts with it. */
function appendPartial(
  writing: AssistantMessage | null,
  piece: { kind: "text" | "thinking"; text: string },
): AssistantMessage {
  const message =
    writing ??
    ({
      role: "assistant",
      content: [],
      api: "anthropic-messages",
      provider: "claude-code",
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
    } as AssistantMessage);
  const content = [...message.content];
  const last = content.at(-1);
  if (piece.kind === "text") {
    if (last?.type === "text") {
      content[content.length - 1] = { ...last, text: last.text + piece.text };
    } else content.push({ type: "text", text: piece.text });
  } else if (last?.type === "thinking") {
    content[content.length - 1] = {
      ...last,
      thinking: last.thinking + piece.text,
    };
  } else content.push({ type: "thinking", thinking: piece.text });
  return { ...message, content };
}

/** The message being written, as the transcript route would give it once written. */
export function writingMessage(
  message: AssistantMessage | null,
): TranscriptMessage | null {
  if (!message) return null;
  return (
    projectEntries([
      {
        id: "writing",
        conversationId: "writing",
        kind: "message",
        model: [message],
      } as unknown as EntryRecord,
    ])[0] ?? null
  );
}

type ToolResult = Extract<MessagePart, { type: "tool-result" }>;

/** A row of the transcript on the thread's page. A steer row carries `queued` while the agent has not read it yet; delivery turns it into an ordinary steer row. */
export type TranscriptRow =
  | { key: string; kind: "task" | "steer"; text: string; queued?: boolean }
  | {
      key: string;
      kind: "text";
      text: string;
      writing: boolean;
      /** What the agent offered the person to say next, with its tags taken out of `text`. */
      replies: SuggestedReply[];
    }
  | {
      key: string;
      kind: "thinking";
      /** What the agent reasoned before it answered or acted. */
      text: string;
      writing: boolean;
    }
  | {
      key: string;
      kind: "tool";
      name: string;
      args: unknown;
      result: ToolResult | null;
    }
  | { key: string; kind: "notice"; text: string }
  | { key: string; kind: "error"; text: string };

const textOf = (parts: readonly MessagePart[]) =>
  parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

/**
 * The rows to show: the person's first message is the task and later ones
 * are steers; each tool call carries its result, so results aren't rows of
 * their own; what the agent reasoned is a row of its own, before what it said
 * or did next.
 */
export function transcriptRows(
  messages: readonly TranscriptMessage[],
  writing: TranscriptMessage | null = null,
): TranscriptRow[] {
  const all = writing ? [...messages, writing] : messages;
  const results = new Map<string, ToolResult>();
  const called = new Set<string>();
  for (const message of all) {
    for (const part of message.parts) {
      if (part.type === "tool-result") results.set(part.id, part);
      if (part.type === "tool-call") called.add(part.id);
    }
  }
  let seenTask = false;
  const rows: TranscriptRow[] = [];
  for (const message of all) {
    const live = message === writing;
    if (message.role === "user") {
      const text = textOf(message.parts);
      if (!text) continue;
      if (message.steerQueued) {
        // Sent while the agent is at work: shown where it was written, marked queued, and never mistaken for the task.
        rows.push({ key: message.id, kind: "steer", text, queued: true });
        continue;
      }
      rows.push({
        key: message.id,
        kind: seenTask ? "steer" : "task",
        text,
      });
      seenTask = true;
      continue;
    }
    if (message.role === "notice") {
      rows.push({
        key: message.id,
        kind: "notice",
        text: textOf(message.parts),
      });
      continue;
    }
    message.parts.forEach((part, index) => {
      const key = `${message.id}:${index}`;
      if (part.type === "thinking" && part.text.trim()) {
        rows.push({
          key,
          kind: "thinking",
          text: part.text.trim(),
          writing: live,
        });
      } else if (part.type === "text" && part.text.trim()) {
        const { text, replies } = splitSuggestedReplies(part.text, live);
        // A message of nothing but suggestions keeps its row, with no text, to say they end the conversation.
        rows.push({ key, kind: "text", text, writing: live, replies });
      } else if (part.type === "tool-call") {
        rows.push({
          key,
          kind: "tool",
          name: part.name,
          args: part.arguments,
          result: results.get(part.id) ?? null,
        });
      } else if (part.type === "tool-result" && !called.has(part.id)) {
        rows.push({
          key,
          kind: "tool",
          name: part.name,
          args: null,
          result: part,
        });
      }
    });
    if (message.role === "assistant" && message.error) {
      rows.push({
        key: `${message.id}:error`,
        kind: "error",
        text: message.error,
      });
    }
  }
  return rows;
}

/** A tool result's text. */
export function resultText(result: ToolResult): string {
  return result.content
    .flatMap((part) =>
      part.type === "text" && typeof part.text === "string" ? [part.text] : [],
    )
    .join("\n");
}

/* Queries. Each takes the client, so tests can give the pages a fake. */

export const codingThreadsQuery = (api: CodingApi) =>
  queryOptions({
    queryKey: ["coding", "threads"],
    queryFn: () => api.list().then((body) => body.threads),
  });

export const codingThreadQuery = (api: CodingApi, id: string) =>
  queryOptions({
    queryKey: ["coding", "thread", id],
    queryFn: () => api.thread(id),
    retry: false,
  });

export const codingTranscriptQuery = (api: CodingApi, id: string) =>
  queryOptions({
    queryKey: ["coding", "transcript", id],
    queryFn: () => api.transcript(id).then((body) => body.messages),
  });

/* Suggested replies: what an agent offers the person to say next. */

/** A run of a suggestion's words, with the inline formatting the agent gave it. */
export type InlineSpan = {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
};

/** One suggested reply: its words as the agent formatted them, and the plain text that is sent. */
export type SuggestedReply = { spans: InlineSpan[]; prompt: string };

const INLINE: [RegExp, Partial<InlineSpan> | null][] = [
  [/`([^`]+)`/y, { code: true }],
  [/\*\*(?=\S)(.+?)(?<=\S)\*\*/y, { bold: true }],
  [/__(?=\S)(.+?)(?<=\S)__/y, { bold: true }],
  [/\*(?=\S)(.+?)(?<=\S)\*/y, { italic: true }],
  [/(?<![\w])_(?=\S)(.+?)(?<=\S)_(?![\w])/y, { italic: true }],
  // A link or image keeps its label and loses its address.
  [/!?\[([^\]]*)\]\([^)]*\)/y, null],
];

/** Inline Markdown as spans: emphasis, code and the labels of links, and nothing that loads or links. */
export function inlineSpans(
  raw: string,
  style: Omit<InlineSpan, "text"> = {},
): InlineSpan[] {
  const spans: InlineSpan[] = [];
  let plain = "";
  const flush = () => {
    if (plain) spans.push({ text: plain, ...style });
    plain = "";
  };
  for (let at = 0; at < raw.length; ) {
    const found =
      raw[at] === "\\" && at + 1 < raw.length
        ? null
        : INLINE.flatMap(([pattern, add]) => {
            pattern.lastIndex = at;
            const match = pattern.exec(raw);
            return match ? [{ match, add }] : [];
          })[0];
    if (!found) {
      // A backslash escapes the character after it.
      plain += raw[at] === "\\" && at + 1 < raw.length ? raw[++at] : raw[at];
      at++;
      continue;
    }
    flush();
    const inner = found.match[1] ?? "";
    if (found.add?.code) spans.push({ text: inner, ...style, code: true });
    else spans.push(...inlineSpans(inner, { ...style, ...found.add }));
    at += found.match[0].length;
  }
  flush();
  return spans;
}

const OPENING = "<suggested-replies";

/**
 * A message with its `<suggested-replies>` blocks taken out, and the replies they hold, one per line
 * (a list marker is dropped). Tags in code are left, as text about them. While the message is being
 * `writing`, an unclosed block, or the start of its tag, is taken out too, so no tag shows as it arrives.
 */
export function splitSuggestedReplies(
  text: string,
  writing = false,
): { text: string; replies: SuggestedReply[] } {
  if (!text.includes("<")) return { text, replies: [] };
  const masked = maskCode(text);
  const cuts: [number, number][] = [];
  const bodies: string[] = [];
  let from = 0;
  for (const match of masked.matchAll(
    /<suggested-replies(?:\s[^>]*)?>([\s\S]*?)<\/suggested-replies\s*>/gi,
  )) {
    cuts.push([match.index, match.index + match[0].length]);
    bodies.push(
      text.slice(
        match.index + match[0].indexOf(">") + 1,
        match.index + match[0].lastIndexOf("</"),
      ),
    );
    from = match.index + match[0].length;
  }
  if (writing) {
    const open = /<suggested-replies(?:\s[^>]*)?>/i.exec(masked.slice(from));
    if (open) cuts.push([from + open.index, text.length]);
    else {
      const tail = masked.slice(Math.max(from, masked.lastIndexOf("<")));
      if (tail.length >= 2 && OPENING.startsWith(tail.toLowerCase())) {
        cuts.push([text.length - tail.length, text.length]);
      }
    }
  }
  if (cuts.length === 0) return { text, replies: [] };
  let kept = "";
  let at = 0;
  for (const [start, end] of cuts) {
    const before = text.slice(at, start);
    kept = kept ? `${kept.trimEnd()}\n\n${before.trimStart()}` : before;
    at = end;
  }
  const after = text.slice(at);
  kept = kept.trimEnd() + (after.trim() ? `\n\n${after.trimStart()}` : "");
  const replies = bodies
    .flatMap((body) => body.split(/\r?\n/))
    .map((line) => line.trim().replace(/^(?:[-*•]\s+|\d+[.)]\s+)/, ""))
    .filter(Boolean)
    .map((line) => {
      const spans = inlineSpans(line);
      return { spans, prompt: spans.map((span) => span.text).join("") };
    });
  return { text: kept, replies };
}
