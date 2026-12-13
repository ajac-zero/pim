# Coding threads API

A coding thread is an agent that works on a GitHub repository in a workspace of its own, on a branch of its own, until it is archived. The web app shows each at `/coding/<id>`. This is the API it and other clients use, under `/api/coding/threads`, signed in as every other `/api` route is: the browser's session cookie, or `Authorization: Bearer <token>`. A guest's account has no coding threads (`403`). The routes are in [`packages/forge/src/http/rest.ts`](../packages/forge/src/http/rest.ts); how threads work is in [reference.md](reference.md#coding-threads).

Each thread belongs to the space that started it. Every route checks that the thread is in the caller's space: another space's thread, or one that doesn't exist, is `404`.

Placement skips an unhealthy pool with `placement.skipped[].reason: "unhealthy"`. Three consecutive workspace infrastructure failures open a pool for five minutes; after that only one thread probes it. A successful workspace start closes it, and a failed probe restarts the cooldown. Capacity and low-disk refusals do not count. A thread pinned to an open pool stays queued with `queue.reason: "unhealthy"` rather than failing or moving to another pool, subject to the usual queue deadline. Breaker state belongs to the space’s scheduler and survives its restart.

## Refreshing an existing pull request

The default push target remains the thread's generated branch. To authorize an existing sandbox thread to refresh one open GitHub PR in its own repository, call `coding_steer` with `{ thread: "<id>", update_pull_request: 57 }`, or send `{ "update_pull_request": 57 }` to `POST /api/coding/threads/:id/steer`. No `text` is needed. This checks both `coding:steer` and repository-scoped `coding:push`, including applicable push approvals. An approval-required answer grants nothing: the person decides it in Approvals, then the caller repeats the same request. With text, the steer is sent only after the grant succeeds.

The runner installs `coding_steer`'s schema from the deployed server code when it constructs its tool registry. Roll out the runner as well as the gate, and check that the next model request offers `update_pull_request` as a positive integer or null. A turn still running old code or an external client with cached tool definitions may not offer the field yet. Use the same REST steer route with the person's existing authenticated session or API token and normal permissions/approvals if definitions are stale; a workspace's `pimgit_` credential cannot authorize its own additional head. Do not rebuild the coding workspace to refresh a chat tool schema.

The grant is persisted on this thread as `pullRequestGrant: { repo, number, branch, grantedBy }`; `coding_inspect`'s status exposes it as `update_pull_request`. The exact head is read from GitHub, never from the caller. It must belong to the same repository, be unprotected and not be `main`, `master`, the default branch or a Pim staging ref. Unsupported hosts and Amp threads cannot use this sandbox-broker grant. Invalid PR numbers are refused. Set the field to `null` to revoke it immediately.

This does not restart, rebuild, rename or archive the thread or its workspace. Its saved work and original branch remain. Steer the existing coding agent to fetch the authorized head, confirm its saved commit is a descendant of that remote tip, and push that commit with `git push origin <saved-commit>:refs/heads/<authorized-head>`. If it is not a descendant, stop and reconcile the history without forcing. Existing and renewed broker credentials read the live grant, so no credential copying or cache reset is needed. Expired broker credentials still need the normal workspace credential renewal; the grant does not extend their lifetime.

Every additional-head push rechecks that the PR is still open, in the same repository, on the exact authorized head, and unprotected. Only a fast-forward update is accepted; creation of a deleted head, deletion, another branch, tags, malformed refs and force pushes remain forbidden. The generated branch remains usable under the original rules. The person's ordinary Push and Merge controls still use that original branch.

Issuing or renewing a credential does not snapshot branch authority. Receive-pack reads the live grant, and after uploading the pack to a staging ref and checking ancestry it checks the live grant, PR protection and default branch again before moving the target. A revocation or protection change observed at that check refuses the update and still cleans up staging. Revocation cannot recall an upstream write already sent; GitHub still enforces protection and the expected old tip at the write itself.

Once authorized, the existing workspace helper `node ../.config/pim/git/helper.mjs pull-request --title … --body …` returns the authorized existing PR and updates only the supplied title and description. Its broker endpoint remains `POST /api/coding/git/<owner>/<name>.git/pull-request`; it cannot choose another repository, PR, head, base or state. Omitting title and body only returns the existing PR. Nothing here merges it. GitHub workflow-file edits also require the installation's **Workflows: Read and write** grant, as described in [GitHub for coding threads](reference.md#github-for-coding-threads).

The helper already installed in an existing workspace needs no new fields or code. It renews its broker credential and sends the same title/body-only request as before; the server reads the thread's grant to select the existing PR. Grant authority through `coding_steer` or REST first, then use the unchanged helper. Do not pass `update_pull_request` or a head ref to the helper.

## Errors

Every error is JSON with the HTTP status:

```json
{ "error": "GitHub App not configured: ask the Pim owner to set it up", "code": "github_app_not_configured" }
```

| `code` | Status | When |
| --- | --- | --- |
| `invalid` | 400 | The body or query is wrong: a missing `task`, a repository not on GitHub, a budget that isn't a positive number |
| `forbidden` | 403 | No coding grant covers that repository, or a guest asked |
| `not_found` | 404 | No such thread in this space |
| `archived` | 409 | The thread is archived: only reading it works |
| `budget_spent` | 409 | Steering a thread that spent its budget, or continuing it without a bigger `budgetUsd` |
| `not_cancellable` | 409 | Cancelling a thread whose turn has started: abort it instead |
| `workspace_not_running` | 409 | A diff from a commit other than the start, a push or a merge, when the thread's workspace can't be resumed (archived or failed thread, or a workspace that won't open) |
| `workspace_queued` | 409 | The same, when the suspended thread is still queued for a sandbox slot or resuming after about two minutes: try again later. A suspended workspace is otherwise resumed automatically |
| `nothing_to_push` | 409 | A push before the thread has committed a checkpoint |
| `github_app_not_configured` | 409 | A push on a Pim whose GitHub App isn't set up; nothing was asked |
| `push_refused` | 403 | A push (merging is a person's, on the git host) to `main`, `master`, the default branch, or any branch but the thread's own |
| `conflict` | 409 | The thread refused the call as it is now; `error` says why |

## Types

```ts
type CodingThreadState = "provisioning" | "queued" | "idle" | "running" | "waiting_input" | "failed" | "archived";

/** Who started a thread: the person (web app or API) or one of their agents, from a chat. */
type CodingCreator = { type: "person" } | { type: "agent"; agent: string; chat: string };

/** Its place in the space's queue, while it waits for a workspace slot. */
type QueuePlace = { position: number; reason: string; detail?: string };

/** Which model the thread runs on: a provider id of the space (`/api/model`'s `providers`) and a model of it. */
type AgentProfile = { providerId: string; model: string; thinking?: "minimal" | "low" | "medium" | "high" | "xhigh" };

/** A thread as `GET /api/coding/threads` lists it. Times are ms since the epoch; money is US dollars. */
type CodingThreadSummary = {
  id: string;
  url: string;              // "/coding/<id>", the web app's page
  repo: string;             // "https://github.com/<owner>/<name>"
  ref: string;              // what it started from, "main" unless given
  branch: string;           // "<slug>-<id prefix>"
  task: string;             // the task it was started with, at most 2,000 characters
  state: CodingThreadState;
  stateReason: string | null; // such as "budget", "no_backend", "aborted", "cancelled", "no_capacity", "login_required", "environment_failed" (the environment's setup failed and the thread went on without it; `stateDetail` is the error; retry with POST …/environment/rebuild)
  queue: QueuePlace | null;
  createdBy: CodingCreator;
  parent: string | null;    // the thread that started this one
  chat: string | null;      // the chat it was started from, which the chat list shows it under as a subthread
  harness: "pi" | "claude-code" | "codex" | "antigravity" | "muse" | "mistral-vibe" | "amp"; // the coding agent that runs it
  spentUsd: number;
  budgetUsd: number | null; // null when none was set
  createdAt: number;
  updatedAt: number;
  lastTurnEndedAt: number | null; // when its latest turn ended; null before its first
  lastSeenAt: number | null;      // when the person last viewed it (`POST …/seen`); null if never
};

/** One thread in full: what the routes below answer with unless they say otherwise. */
type CodingThreadView = {
  id: string;
  threadId: string;         // the same as id
  url: string;
  task: string;
  status: CodingThreadState; // the same as state
  position?: number;        // while queued, queue.position
  reason?: string;          // while queued, queue.reason
  state: CodingThreadState;
  stateReason: string | null;
  stateDetail: string | null; // what to tell the person, such as how to set up a workspace backend; for a `model_error`, the provider's HTTP status, error type and code and message, secrets taken out and cut to 500 characters (or the provider and model when it said nothing)
  repo: { url: string; ref: string; branch: string; baseSha: string | null };
  profile: AgentProfile;
  resolvedProfile: { provider: string; model: string; source: "explicit" | "space default" | "harness default" | null } | null;
  workspaceProvider: string; // the backend it runs on, such as "compose" or "cloudflare"; while it waits for its first slot, the one it tries first
  provider: string;           // the same as `workspaceProvider`: the sandbox provider's id, such as "compose" or "cloudflare"
  pool: string;               // the pool it takes slots from: a pool of the deployment's registry (see coding-pools.md), or its provider's id while one provider is one pool
  placementReason: "pinned" | "priority" | "overflow"; // pinned: the start named it; priority: the first pool with room; overflow: moved on from a full one
  placement: { kind: "pinned" | "priority" | "overflow"; pool: string; provider: string; priority: number; skipped: { pool: string; reason: "disabled" | "provider_unavailable" | "unhealthy" | "full" }[] } | null;
  // the same as `placementReason` in full: the pool it took a slot in, the provider behind it, where the pool stands among the deployment's pools, and the pools it couldn't and why. Null until the thread is placed
  slot: "none" | "queued" | "held";
  queue: QueuePlace | null;
  budgetUsd: number | null; // null when none was set
  spentUsd: number;
  currentOperation: string | null; // the turn under way, null between turns
  inbox: number;            // inputs waiting for a turn
  checkpoint: { seq: number; sha: string; message: string; operationId: string | null; createdAt: number } | null;
  lastPushedSha: string | null; // the commit its own branch was last pushed at (automatic push, below); null until then
  environment: CodingEnvironment;
  createdBy: CodingCreator;
  harness: "pi" | "claude-code" | "codex" | "antigravity" | "muse" | "mistral-vibe" | "amp";
  parentThread: string | null;
  createdAt: number;
  updatedAt: number;
};

/**
 * The repository's prepared environment in the thread's workspace: the toolchains and dependencies its files pin,
 * provisioned, then its setup script run, in the thread's own sandbox every time (nothing is kept between threads; see Coding threads in
 * reference.md, and coding-environment.md). Durations are milliseconds; times are ms since the epoch.
 */
type CodingEnvironment = {
  state: "none" | "unsupported" | "restoring" | "cached" | "building" | "failed"; // none: nothing to provision and no setup script; unsupported: no longer produced, kept for threads saved before; restoring and cached: no longer produced either, since there are no environment snapshots; failed: the setup script failed (a failed provisioning step is on its item)
  reason?: string;               // why, for a thread saved as "unsupported"
  key: string | null;           // 64 hex digits: the person, the repository, the provisioning steps, the script, its lockfiles and the workspace image
  source: "settings" | "env" | "repository" | "mise" | "devcontainer" | null; // the person's setting, the repository's .pim/env.json `setup`, its .pim/setup.sh, its mise task `setup`, or its dev container's lifecycle commands (the first that exists); null without a setup
  pool: string | null;          // the sandbox pool the thread set up in; null until ready
  builtAt: number | null;       // when the environment was set up
  restoredFromKey: string | null; // always null: there are no snapshots to restore
  provisionMs: number | null;   // making the workspace and checking the repository out
  restoreMs: number | null;      // always null
  setupMs: number | null;       // provisioning and the setup script together
  snapshotMs: number | null;     // always null; the snapshot fields stay so that clients and saved threads read the same shape
  snapshotBytes: number | null;  // always null
  snapshotKept: boolean | null;  // always null
  readyFrom: "snapshot" | "setup" | null; // "setup": provisioned and set up in this workspace
  preparedAt: number | null;    // when the thread last readied it; null before its first turn
  rebuildRequested: boolean;
  error?: string;               // why it failed, at most 500 characters; the end of the script's output is the repository's
  toolchains: {                 // what the repository's files pin, strongest source first, and the image's own Node, pnpm and Yarn
    tool: string;               // "go", "node", "pnpm", "python", "uv", "rust", or a name from mise's configuration such as "npm:prettier"
    version: string | null;     // as mise takes it ("1.22.5", "20", "lts", "stable"); null for the image's own
    source: "mise" | "devcontainer" | "manifest" | "dockerfile" | "default" | "image";
    from: string;               // the file it was read from, such as "go.mod"
    status: ProvisionStatus;
    error?: string;             // the step's command, how it ended and the end of what it printed
  }[];
  dependencies: { tool: string; command: string; from: string; status: ProvisionStatus; error?: string }[]; // such as "go mod download" from "go.sum"
  testCommands: { command: string; source: "mise" | "make" | "package.json" | "ci" | "default" | "pim"; from: string }[]; // the checks the coding agent is told; "pim" is the `check` list of .pim/env.json
  notes: string[];              // what was found and isn't provisioned, such as a CI workflow's services; what .pim/env.json left out or ignored; and, without one, what was detected
  services: { name: string; command: string; port: number; ready?: string; preview?: boolean }[]; // declared in .pim/env.json; described to the agent, not started
  cachePaths: string[];         // the paths .pim/env.json says are worth caching
};

// pending: not run yet; installed: in this workspace; cached: no longer produced; failed; skipped: a toolchain it needs failed; present: the image has it
type ProvisionStatus = "pending" | "installed" | "cached" | "failed" | "skipped" | "present";

/** The person's settings for one of their repositories. */
type CodingRepoSettings = {
  repo: string;                 // "owner/name", in lowercase
  setupScript: string | null;   // run in place of the repository's own .pim/setup.sh; at most 64 KiB
  updatedAt: number | null;
};
```

## Routes

Paths are under `/api`. Bodies are JSON. `operationId` makes a call idempotent: the same one again changes nothing and answers as the first did. It is optional; without one, each call is new.

| Method | Path | Body / query | Answers |
| --- | --- | --- | --- |
| GET | `/coding/threads` | | `{ threads: CodingThreadSummary[] }`, newest first, archived ones included |
| POST | `/coding/threads` | `{ repo, ref?, task, profile, harness?, chat?, budgetUsd?, parent?, operationId?, pool?, provider?, rebuildEnvironment? }` | `201` with `CodingThreadView`, or `200` with the same thread when `operationId` started one already. It returns at once: the thread is `provisioning`, or `queued` with `position` and `reason` when the space's slots are taken. When `rebuildEnvironment` is true, the thread starts with a freshly rebuilt environment, skipping any cached snapshot. `pool` pins the thread to one sandbox pool by its id, such as `compose` or `cloudflare-2` (case-insensitive); `provider` pins it to a provider, which is that provider's first pool. Naming both, they must agree (the admin's name for the provider works too). A pinned thread is placed only in that pool and waits in the queue when it is full, never overflowing. A name the space has no enabled pool for is refused with `400 invalid`, saying which pools it has. Left out, the thread walks the deployment's pools in their order of priority and takes the first with room, moving on to the next when one is full (see [coding-pools.md](coding-pools.md)) |
| GET | `/coding/threads/:id` | | `CodingThreadView` |
| GET | `/coding/threads/:id/transcript` | | `{ messages: TranscriptMessage[] }`, as `/sessions/:s/messages` has them, with the thread's own notices (a budget stop) as `role: "notice"`. What an agent reasoned comes as a `thinking` part of its message (`{ type: "thinking", thinking }`), which the thread page shows folded above the reply; it is not in what `coding_inspect` reads back to an agent |
| GET | `/coding/threads/:id/diff` | `?since=<sha>&head=<branch-or-sha>` | `{ since, head, diff, truncated }`: `git diff` from `since` (the commit it started from, by default) to its latest checkpoint, at most 256 KiB. From the start it is kept for every checkpoint; from another commit it needs the workspace (`workspace_not_running`). An agent-hosted (Amp Orb) thread has no workspace or checkpoints: its diff is read from the git host, from `since` to `head`, by default its own branch or a branch or commit its agent said it pushed; `head: null` with `unpushedOrb: true` says nothing is pushed yet |
| GET | `/coding/threads/:id/tests` | | `{ runs: [{ seq, command, exitCode, timedOut, startedAt, durationMs, summary: { format, passed, failed, skipped, total } \| null, output }] }`, oldest first; `output` is the end of what it printed |
| GET | `/coding/threads/:id/log` | `?since=<seq>` | `{ events: CodingEvent[], next }`: the thread's log after `since` (0), at most 500, and the `since` for the next page. See below |
| GET | `/coding/threads/:id/events` | `Accept: text/event-stream` for SSE | The live stream, as below, until the client closes it |
| POST | `/coding/threads/:id/steer` | `{ text, interrupt?, operationId? }` (the `coding_steer` tool also takes `retry_environment`: true runs the environment setup again, as `POST …/environment/rebuild`, and `text` is then optional; with neither, `400 invalid`: "Say something, or set retry_environment") | `202` with `{ queued, delivery, pendingBefore }`: whether this call queued the text, when the agent will read it, and how many steers already waited. `delivery` is `mid-turn` (pi, during the turn, after its current step), `next-turn` (a vendor CLI during a turn: only as its next turn, when the current turn ends, however long that takes), `queued-at-remote` (amp), `immediate-new-turn` (between turns: a new turn starts with it) or `interrupting` (with `interrupt` during a turn: the turn stops and a new one starts with the text). A queued steer is in the transcript from the moment it is sent, marked `queued`/`steerQueued`, until the turn that reads it records it as an ordinary user message |
| POST | `/coding/threads/:id/abort` | | `CodingThreadView`: stops the turn under way and every command it runs, and withdraws inputs waiting |
| POST | `/coding/threads/:id/continue` | `{ budgetUsd?, operationId? }` | `CodingThreadView`: goes on after a failure or a stop, with a bigger budget if given. A thread `waiting_input` for a login goes on with the input it waited with |
| POST | `/coding/threads/:id/cancel` | | `CodingThreadView`: a thread whose task hasn't started yet (`queued` or `provisioning`) leaves the queue or gives its slot back, withdraws its inputs, and ends with `thread.turn_ended`, `outcome: "cancelled"`; it is then `idle` with `stateReason: "cancelled"`. Again, it changes nothing. A thread whose turn started: `not_cancellable` |
| POST | `/coding/threads/:id/seen` | | `{ seen: true }`: says the person has viewed the thread, setting its `lastSeenAt` to now. A thread is unread while its `lastTurnEndedAt` is later than its `lastSeenAt`; the web app marks it on the icon, and every open page hears of the change on the chat list's socket |
| POST | `/coding/threads/:id/archive` | | `CodingThreadView`: ends the thread, deleting its workspace. Reading it still works |
| GET | `/coding/threads/:id/environment` | | `CodingEnvironment` |
| POST | `/coding/threads/:id/environment/rebuild` | | `CodingEnvironment`, now `building` with `rebuildRequested`: provisions the toolchains and dependencies and runs the setup script again in the thread's workspace between turns. A thread without a slot asks for one; a failed one rebuilds once continued. During a turn: `conflict` |
| GET | `/coding/repos/:owner/:name/settings` | | `CodingRepoSettings`, the person's own; empty when they set none |
| PUT | `/coding/repos/:owner/:name/settings` | `{ setupScript: string \| null }` | `CodingRepoSettings`. A null or blank script clears it. A repository the deployment doesn't allow is `forbidden`; a script over 64 KiB, `invalid` |
| POST | `/coding/threads/:id/push` | `{ branch? }` | `202` with `{ approval, status, branch, head, bytes, summary }`: asks the person to approve pushing the thread's latest checkpoint to `branch` (its own branch by default) on GitHub. `approval` is the id of the approval to decide with `POST /approvals/:id/approve` or `/deny`, as any other; `status` is `pending` until then. The same push asked again is the same approval. Pushing needs the thread's workspace running. Errors: `github_app_not_configured`, `push_refused`, `nothing_to_push`, `workspace_not_running` |
| POST | `/coding/threads/:id/pull-request` | `{ title?, body? }` | `200` with `{ title, base, url, number }`: opens a pull request on the thread's git host (GitHub or Gitea) from its pushed branch into the branch it started from (the default branch when it started from a commit), with no approval. The title defaults to the thread's task, and the body to the task with a note that Pim opened it. The pull request's URL and number are also in the thread's `pullRequest`; if one from the branch is open already, that one is used. Errors: `github_app_not_configured`, `not_pushed` (push the branch first), `archived`, `conflict` (such as Gitea not connected) |

### The log

`CodingEvent` is `{ seq, kind, at, provider, model, input, output, cacheRead, cacheWrite, costUsd, data }`. `kind` is one of:

- `model.resolved`: `data: { provider, model, source }`, recorded at start and whenever the runtime identity changes. The thread page shows these as model notices.
- `model_call`: one call to the model, with its tokens and cost. `data` is null for the thread's own calls; a call a CLI in the workspace made through the model gateway has `data: { via: "gateway", api, pricing, pricedAs?, estimated? }` (see Model gateway for coding threads in [reference.md](reference.md)).
- `thread.no_capacity`: `data: { attempt, retrying, pools, message }`: a 30-minute queue window expired with no capacity. `pools` is a readable list of pool ids and skip reasons; `message` includes corrective actions. The first timeout automatically requeues at the FIFO tail for another 30 minutes, retaining `stateReason: "no_capacity"` and the message in `stateDetail`. The second fails with that reason and emits the normal `thread.turn_ended` failure to wake the parent/chat. Admission or manually continuing after failure resets the retry limit. This window is a constant, not a deployment flag.
- `thread.queued`: `data: { position, reason }`, each time the thread waits for a slot.
- `thread.turn_started`: `data: { operationId }`.
- `thread.turn_ended`: `data: { type, threadId, space, operationId, outcome, reason?, checkpoint?, at }`, where `outcome` is `completed`, `error`, `cancelled` or `needs_approval`.
- `app.budget_stop`: `data: { budgetUsd, spentUsd }`. Threads stopped before 2026-11-10 at a token ceiling also have `tokens` and `tokenCeiling`.
- `thread.pushed`: `data: { repo, branch, before, after, outcome }`, where `outcome` is `created`, `updated` or `unchanged`. It is logged when Pim pushes after approval and when the workspace pushes its own branch through the git broker (`git push` from the thread; fast-forward only, see "Git access inside a thread" in coding-environment.md).
- `thread.autopush_failed`: `data: { branch, sha, error, failures }`. Pim pushes the thread's own branch by itself (`git push origin HEAD:refs/heads/<branch>` in the workspace, through the git broker, never forced) after a command that may have committed, at most once per 20 seconds, and at the end of each turn, whenever HEAD is on that branch past its base and not at `lastPushedSha`. It never pushes from a detached HEAD or another branch. A failed push (a rejection because the remote branch moved, say) is logged here with a redacted, short `error` and doesn't fail the turn; it is tried again at the next trigger, and after three failures in a row only at the end of a turn. A successful push logs `thread.pushed` and sets `lastPushedSha`.
- `thread.merged`: `data: { repo, branch, before, after, outcome, rebased }`, a merge into the default branch (`branch`); `rebased` says whether the thread's commits were rebased onto it first. A rebase also adds a checkpoint, `Rebased onto <branch>`.
- `environment.started`: `data: { pool, provider, key, source, snapshots }`, once the environment's key is known; `snapshots` is always false. `environment.step`: `data: { step: "restore" | "provision" | "setup", command, outcome: "ok" | "failed" | "skipped", exitCode, ms, output, outputChars, truncated }`, one for the restore, each provisioning step and the setup script; `command` is at most 240 characters and `output` the last 2048 characters of what it printed, cleaned and redacted. They show in the transcript as notices (`id: "environment-<seq>"`) before the agent's first message. A failed setup (`environment.failed`) sets `stateReason: "environment_failed"` until it is retried.
- `environment.built`: `data: { key, setupMs? }`, the environment was set up. (`environment.restored`, once sent when a snapshot was restored, is no longer.)
- `environment.detected`: `data: { toolchains, dependencies }` (comma-separated tool names), a repository with no `.pim/env.json` whose files named what to install.
- `environment.failed`: `data: { key, error }`; `environment.restore_failed` is no longer sent.
- `environment.provision_failed`: `data: { step, error }`, a provisioning step that failed (`step` is `mise`, `toolchain:<tool>` or `dependencies:<tool>`); the thread went on, and `environment.built` has `provisionFailures`.
- `thread.waiting_input`: `data: { reason, harness, operationId }`: a CLI harness thread's input waits for the person to connect the harness (`reason: "login_required"`): to sign in with their subscription, or to give their API key.
- `harness.api_retry`: `data: { attempt, maxRetries, delayMs, error, status }`: the CLI is retrying a model request.
- `harness.permission_denied`: `data: { tool, message }`: the CLI refused a tool call nothing allowed.
- `harness.notice`: `data: { message }`: the CLI warned of something that didn't stop the turn (Codex's error items, an Amp background subagent that failed).
- `thread.retrying`: `data: { operationId, reason, error, retryAt }`: a turn failed for a transient error, such as a model provider's error, a 429 or 5xx, a dropped network or WebSocket connection, or a workspace or harness that couldn't be started, and is tried again once after 30 to 60 seconds, in the same workspace so its work is kept. `error` is the original error, which also shows as the thread's `stateDetail` while `stateReason` is `retrying`. The retry is a turn of its own (its operation starts with `retry-`, and it is told to continue where it left off), so its spend counts once as it is made and a thread over its budget isn't retried. A retry that fails too, an abort, an auth failure, an exhausted budget or usage limit, and a 4xx other than 429 fail the thread as before, so a turn is retried at most once. A person's steer withdraws a retry that is waiting and goes at once.
- `workspace.suspended`: `data: { reason: "idle" }`: the storage sweep suspended the retained workspace two minutes after its last execution ended and released its slot. A slot is execution admission only, released the moment a turn, check or push ends, so a retained idle workspace never holds a pool slot; the next turn, check or push reacquires admission atomically on the same placement and workspace. The thread remains `idle`, with `slot: "none"`; a steer reacquires a slot, possibly queueing, before resuming the kept checkout. The scheduler also sweeps idle slots every 30 seconds as a recovery path.
- `workspace.lost`: `data: { operationId, error }`: the workspace stopped answering for longer than a minute, or its backend said it has no such workspace (its container, the workspace manager or its host died). It was let go with its volume kept, and is made again from that volume on its next use. A CLI harness's turn cut off by it ends `workspace_lost` and goes on by itself in the new workspace, resuming the CLI's session, with `thread.resumed` (`data: { attempt, reason: "workspace_lost" }`) and the prompt "You were interrupted by an infrastructure restart; continue where you left off."; pi's turn goes on as it was, the command that ran told it was lost. It goes on by itself at most three times in a row, counting the turns it went on with after an eviction of its own; the next loss fails the thread with `stateReason: "workspace_lost"` and `thread.turn_ended` (`outcome: "error"`, `reason: "workspace_lost"`). `workspace.retry`: `data: { attempt, error }`, the workspace couldn't be made again yet, or its backend couldn't be reached while the thread went on after one, and is tried again: at once when it was found down, or, when its backend couldn't be reached, after a minute, then two, then four. These count toward the three as well.
- `workspace.overflow`: `data: { from, to }`: the thread took its slot in another pool than the one it would run in first (`from` and `to` are pool ids), as when the first pool is full and it runs in the next one instead. It happens only before the thread makes its first workspace; after that it stays on its backend. A thread pinned with `pool` or `provider` never overflows, and its `placementReason` is `pinned`; the pin is kept when it is resumed, steered or retried, as it is placed on that pool for good.
- `workspace.restored`: `data: { from, savedAt? }`: the workspace's volume was lost too, so the repository was cloned again and the thread's work put back: from its last autosave (`from: "autosave"`), made every three minutes of a turn and at each turn's end that changed something, without touching the checkout, as a commit the workspace keeps as `refs/pim/autosave` (pushed nowhere) and a git bundle of up to 1 MiB the thread keeps, the changes not committed then left uncommitted; or, without one, from its base. A CLI that keeps its sessions in the workspace (Claude Code, Codex, Mistral Vibe) starts a new session, told the task and what it last said.

For a `claude-code` thread, each turn is one `model_call` with the turn's tokens and what the CLI estimates it cost (`provider: "claude-code"`). For a `codex`, `antigravity` or `muse` thread it is the turn's tokens with no cost (`provider: "codex"`, `"antigravity"`, `"meta"`), since the CLI reports no dollars. An Amp thread's cost is what its messages report (one `model_call` per message that carries `usage.credits`, taken as dollars); a message that reports none adds nothing, and a thread none of whose messages report any is unmetered: `spentUsd` stays 0 and a budget is not enforced against them ([coding-codex.md](coding-codex.md), [coding-orbs.md](coding-orbs.md)).

### The live stream

`GET /coding/threads/:id/events` is newline-delimited JSON (`application/x-ndjson`), one object a line; with `Accept: text/event-stream` each object is an SSE `data:` line instead. The first is pi's `snapshot` of the conversation, then one `{ type: "events", events }` per change, and `{ type: "output", … }` for what the `bash` and `test` tools print as they run. A `claude-code`, `codex` or `amp` thread's messages arrive as `entry_appended` events once each is complete, and Claude Code's text and thinking as it writes them as `{ type: "partial", kind: "text" | "thinking", text }`, each a piece to add to what came before. Codex and Amp print each message whole.

The stream carries `snapshot`, `run_start`, `entry_appended` and `run_end` (plus the thread's state), each message once Forge has recorded it; `Accept: text/event-stream` is not offered, and `output` and `partial` lines (a command's output as it prints, a CLI's text as it is written) are not sent.

## Starting a thread

```http
POST /api/coding/threads
{ "repo": "https://github.com/acme/widgets", "task": "Fix the flaky date test", "budgetUsd": 5, "operationId": "a3c1…" }
```

```json
{ "id": "6d0f…", "url": "/coding/6d0f…", "status": "queued", "position": 2, "reason": "slots_full", "state": "queued", "queue": { "position": 2, "reason": "slots_full" }, "…": "…" }
```

- `repo` must be `https://github.com/<owner>/<name>` (`invalid`), and one the deployment allows (`forbidden`).
- `profile` is the thread's model, and a thread is never started without one: `{ providerId, model }` (`provider` is accepted for `providerId`), with an optional `thinking` or `effort` (`minimal`, `low`, `medium`, `high` or `xhigh`; a pi thread reasons at `low` when it names neither). A missing profile, or one without a `providerId` or a `model`, is refused with `400 invalid` saying which, and nothing is created: there is no space or deployment default to fall back on. The web page's start form asks for the model the same way, with nothing chosen beforehand. For a CLI harness, `providerId` is the harness and `model` is the CLI's own model name, or `default` for the CLI's own choice; for `amp`, `providerId` is Amp's provider and `model` its model (see [coding-orbs.md](coding-orbs.md)). Threads started before this have no profile, and keep running on what they were started with.
- `resolvedProfile` records the provider and model resolved at start and updates on each model call (and when a CLI reports its model). `source` is `explicit` for a named profile (every thread started now), or `space default` on an older thread that took the space model; a CLI using its own default says `harness default`. A CLI that has not reported its model yet says `default`, not an invented model name. Older threads have null until observed, with a null source when their original choice is unknown. This is separate from `provider` and `pool`, which name compute, not the model provider. The header badge, transcript notices and `coding_inspect` (`resolved_profile`) expose it.
- `budgetUsd` is the most it spends on its model; without it a thread has no budget and runs until it finishes. With one, at it the thread stops, `failed` with `stateReason: "budget"`, until continued with a bigger one. Not enforced for Codex, Antigravity, Muse Code and Amp, which report no cost.
- `parent` must be a thread of this space (`not_found`).
- `harness` is the coding agent that runs it: `pi` by default, `claude-code`, Anthropic's Claude Code CLI ([coding-claude-code.md](coding-claude-code.md)), `codex`, OpenAI's Codex CLI ([coding-codex.md](coding-codex.md)), `antigravity`, Google's Antigravity CLI ([coding-antigravity.md](coding-antigravity.md)), or `muse`, Meta's Muse Code CLI ([coding-muse.md](coding-muse.md)), each run in the thread's workspace with the person's own subscription (Muse Code also with their own Model API key), or `mistral-vibe`, Mistral's Vibe CLI ([coding-vibe.md](coding-vibe.md)), or `amp`, Amp's agent-hosted Orbs ([coding-orbs.md](coding-orbs.md)), each run with the person's own API key. A `claude-code` thread's `profile` is `{ providerId: "claude-code", model: "default" }`, the CLI's own model, unless it is given one with that `providerId`, whose `model` the CLI is asked for (`--model`); a `codex` thread's likewise, with `providerId: "codex"` (`-m`), an `antigravity` thread's with `providerId: "antigravity"` and a model such as `gemini-4-neon` (`--model`, with `effort` as `--effort`), a `muse` thread's with `providerId: "meta"` and a Standard-mode Muse model such as `muse-spark-1.2` or `muse-ember-1.1` (`--model`, with `effort` as `--reasoning-effort`; `default` is `muse-spark-1.2`, and a Contributor model or another maker's is refused with `invalid`), and a `mistral-vibe` thread's with `providerId: "mistral-vibe"` and one of Vibe's model aliases (`--model`, on a new session only). An `amp` thread's `model` is one of Amp's modes, `low`, `medium`, `high` or `ultra`; another fails its turn.
- `chat` is the chat the thread is started from, for the chat list to show it under that chat. A thread an agent starts records its own chat, so it needs none.
- `rebuildEnvironment` is a boolean, false by default. When true, the thread starts with a freshly rebuilt environment: its workspace is made from a clean clone, the repository's setup script is run from scratch, and nothing is reused. This is useful when you need a fresh environment, such as after changing dependencies or the setup script.

## Agents

Every agent can start and follow threads with the `coding_*` tools ([`packages/server/src/coding-tools.ts`](../packages/server/src/coding-tools.ts)): `coding_start`; `coding_inspect`, which only reads and whose `view` is `status` (the default; with the thread's `environment`: every field of its `CodingEnvironment` that isn't null or empty, its timings, toolchains and check commands included, and `cache_hit`, true when it was restored from a snapshot; with no thread, a list of the person's threads), `transcript`, `transcript_output`, `diff` or `tests`; `coding_steer`; `coding_run_check`, the explicit way to run a check in the thread workspace (with the steer permission), whose result is recorded as a command with its real duration; `coding_commands`, the thread structured, paged command telemetry (command, cwd, destination, status, exit code, real start, end and duration, and where its output is read; values a harness does not report stay `null`); `coding_interrupt`, which stops the turn under way and drops pending work while keeping the workspace, branch and session; and `coding_stop`, which stops the turn and keeps the work, or with `archive` ends the thread for good while retaining its workspace — files and harness session included, in the cloud as on an outpost; nothing is torn down. Deleting workspace files is the separate `coding_discard_workspace`, whose result reports the workspace as discarded only once it is actually gone (pending while a deferred discard still has to run). A thread can also start on a person's own paired Outpost: in codemode, `await withOutpostContext(name, async (mac) => mac.coding.start({ repo, task, harness, profile }))` captures the device and its connection, registers it as a coding destination through the same service the coding page uses, and persists that placement, so the thread stays on that machine (its central harness login restored from the vault, never a new sign-in there) and every later steer, check or interrupt runs there or not at all. Saved status, transcript, diff and recorded checks read while the outpost is offline. The same admission rule applies in the cloud: pool size counts active provisioning, turns and checks only, never retained workspaces, whose storage is reclaimed separately after the idle grace and never by deleting retained work to free a slot. The tools take a thread's ID, its `/coding/<id>` page, or for an Amp thread its `T-…` ID or `https://ampcode.com/threads/T-…` page; the `status`, `transcript` and `transcript_output` views also read an Amp thread Pim didn't start, with the space's own Amp login. They are offered when the space has a sandbox provider or an Amp token. The `transcript` view reads what a thread said ([`packages/coding/src/transcript.ts`](../packages/coding/src/transcript.ts)): its messages oldest first, at most 50 at a time from an `offset` (or, with `tail`, the latest ones, answering with the `offset` they start at), of one `role` (`user`, `assistant`, `tool` or `notice`) when asked, each cut to what fits — with `summary`, one line of each — and `transcript_output` reads one message whole by the id the page gave it, paged by lines as `read` pages a file; both redact what looks like a credential, as the thread's own tools do. The `tests` view only reads recorded checks; giving it a `command` is refused with a pointer to `coding_run_check`, since inspection never executes. A thread an agent starts is `createdBy: { type: "agent", agent, chat }`, and when each of its turns ends that chat is woken with a message saying how it went.

An agent that started a thread has no tool to push it, open a pull request or merge it; they were `coding_push`, `coding_open_pull_request` and `coding_merge`. The coding agent does the first two itself, in its workspace, when its work is ready: it pushes its own branch through the git broker (see [Coding environment](coding-environment.md)) and opens the pull request with `node ../.config/pim/git/helper.mjs pull-request --title … --body …`, which calls the broker's `POST /api/coding/git/<owner>/<name>.git/pull-request` with the push token (it answers `{ url, number, title, base, head }`, opening the pull request from the thread's own branch into the branch it started from, or returning the open one; it never merges). Merging into the default branch is a person's, on the git host: the broker refuses every push to it, so branch protection there is the approval before it. `POST …/push`, `POST …/pull-request` and `Forge.merge` keep their own permissions and approvals for the person's own use.

## Harness logins

Harnesses run the unmodified vendor CLIs, Claude Code (`claude-code`), Codex (`codex`), Antigravity (`antigravity`) and Muse Code (`muse`), inside the person's own workspace, signed in with their own subscription through the CLI's own login (Muse Code also with an API key, kept as an entry of its own beside the login, which wins when both are there). Pim keeps each person's login per harness in their own space: the CLI's credential and config files only (the lists are `HARNESS_FILES` in [`packages/shared/src/harnesses.ts`](../packages/shared/src/harnesses.ts)), packed into one archive of at most 512 KiB and sealed with AES-256-GCM under a key derived from the Directory's own. Pim never opens the files. A login is put into a workspace before a harness runs only when that workspace is one of the same person's threads, and what the CLI changed, such as refreshed tokens, is kept afterwards unless a newer login or a disconnect came first. The disclosures a person accepts before connecting are `HARNESS_DISCLOSURES` in the same file.

Mistral Vibe (`mistral-vibe`) and Amp (`amp`) sign in with an API key instead: a Mistral API key, or an Amp access token (which starts with `sgamp_`). The person saves it once with `PUT …/api-key`; Pim seals it with the same key and binding as a login, in the same table, and never returns it, any part of it, or its length. A run of the harness reads it from the vault and hands it to the CLI in the environment variable the harness declares (`apiKeyEnv`: `MISTRAL_API_KEY`, `AMP_API_KEY`), never on its command line, with no config files restored or written back and no lock taken (`authEnv` in [`packages/coding/src/harness/auth.ts`](../packages/coding/src/harness/auth.ts)). The runner replaces the key with `[redacted]` in every line the CLI prints before anything reads it, so it never reaches the transcript, the log, test runs or the thread's state. A thread on such a harness without a key waits with `login_required`, and goes on when the key is saved. A key is 16 to 512 characters of letters, digits and `._~+/=-`.

| Method | Path | Answers |
| --- | --- | --- |
| GET | `/coding/vault` | `{ harnesses: [{ harness, connected, updatedAt, byteLength }] }`, one per harness |
| GET | `/coding/vault/:harness` | `{ harness, connected, updatedAt, byteLength }`; an unknown harness is `404`. `byteLength` is always `null` for an API key |
| DELETE | `/coding/vault/:harness` | The same, now disconnected: the login or API key is deleted |
| PUT | `/coding/vault/:harness/api-key` | `{ apiKey }`, for `mistral-vibe` or `amp`: stores the key, replacing any before it, and goes on with the person's threads that waited for it. Answers `{ harness, connected: true, updatedAt, byteLength: null }`; a key that doesn't look right is `400` with why, never quoting it, and another harness is `404` |
| POST | `/coding/vault/:harness/login` | `LoginStatus`: starts the CLI's own sign-in in a short-lived workspace of the person's, ending one already under way, and answers once the CLI printed what the person needs: `state: "waiting_code"` with `url`, and for `codex` the `userCode` to enter there |
| GET | `/coding/vault/:harness/login` | `LoginStatus` of the sign-in under way, `state: "none"` without one. A `codex` sign-in ends by itself, so the web app polls this until it is `connected` or `failed` |
| POST | `/coding/vault/claude-code/login/code` | `{ code }`, the code the sign-in page shows. Pim hands it to the CLI on its standard input, waits for the CLI to save its login and keeps that in the vault: `state: "connected"`, or `failed` with `error`. `codex` takes no code here (`400`) |
| DELETE | `/coding/vault/:harness/login` | Ends the sign-in and deletes its workspace: `state: "none"` |

```ts
type LoginStatus = { harness: "claude-code" | "codex"; state: "none" | "starting" | "waiting_code" | "completing" | "connected" | "failed"; url: string | null; userCode: string | null; error: string | null };
```

Claude Code's sign-in is `claude auth login`: the person signs in at `url` and pastes the code the page shows. Codex's is `codex login --device-auth`: the person enters `userCode` at `url` (`https://auth.openai.com/codex/device`), and the CLI, which polls OpenAI meanwhile, exits once they have; Pim then keeps its login, and threads that waited for it go on.

No route returns or accepts a login's contents: Pim reads nothing the CLI prints but the URL and the code to enter, and keeps neither code nor what it prints. A guest's account has none (`403`).

## Live activity and stalls

Thread details include an `activity` record, also used by the web app and
`pim_diagnostics` (`now`, `stalls`, and `coding`). List rows fetch activity only
for threads indexed as `running`, at most eight at once, and omit it if a
thread's activity cannot be read. Other states are not woken for activity.
Chats expose the same record at `GET /api/sessions/:session/activity`, with
the chat's usual access checks. No feature flag is needed.

The record has `running`, `lastActivityAt` (epoch milliseconds), `current`
(the pending tools' names, short redacted summaries, `startedAt`, `elapsedMs`
and `timeoutMs`), up to 120 timeline `steps`, and `stalls`. Completed tool
steps include `exitCode` where the harness reports one and `outputBytes`,
the UTF-8 size of the retained tool-result content serialized as JSON, not
necessarily the full output before truncation. Unknown values are null.
Model durations are null when the harness did not report them.

Summaries select operational arguments only: commands, file paths, thread
ids and URL paths. They do not include prompts, request bodies or environment
objects. Secret-shaped values, authorization, URL queries and email addresses
are scrubbed before summaries are cut to about 200 characters. URL hosts stay
redacted under diagnostics' existing address policy.

A pending tool is stalled past its declared timeout (on an agent-hosted
thread, plus one poll interval, since results are mirrored on a poll) or after
five minutes without observed output. A status or wait tool's `timeout_ms`
(such as `shell_command_status`) is how long one look waits, not a command
timeout. A harness that prints nothing until a tool call ends (the CLI
harnesses and agent-hosted threads) has no quiet-output stall, and a quiet
command still inside its own declared timeout is shown with
`actionable: false`. A running coding thread is also stalled after fifteen
minutes without transcript/output activity. Heartbeats and polls that find
nothing are not output: only new messages or an advancing last-event time
from the agent's cloud are progress, so a live scheduler cannot make a silent
command look healthy. A stall is a warning, not proof that the process is
dead; commands may legitimately be quiet.

The stalls are judged after the thread's turn has been advanced, so a result
mirrored on the same poll is not a stall. The agent that started a running
coding thread is woken at most twice for one quiet spell (the time since the
thread's last progress): once for the first actionable stall, and once more,
marked `escalated`, when the spell becomes a command past its declared timeout
or reaches 45 minutes. Progress, or the turn's end, starts a new spell. A
thread the person started, a thread that is no longer running, and a parent
chat that is gone get none, and no chat is ever told of another chat's long
tool call: the stall only shows in the chat's own activity. The existing chat
watchdog's stop policy is unchanged.
CLI and agent-hosted harnesses can only expose tool calls and activity that
they report; absence of command details is shown as working, never invented.
