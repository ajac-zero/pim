# Pim on Cloudflare Workers

`@pim/worker` runs Pim's backend natively in `workerd`: the Gate's fetch API, the Live
and Outpost WebSockets as hibernating Durable Objects, and the idle-quiet maintenance
and runner loops as Durable Object alarms — over PostgreSQL (a Neon `-pooler` URL or
Hyperdrive) and R2 (or any S3-compatible store). It reuses the Web-standard seams of
`@pim/app`, `@pim/live` and `@pim/server`; the Node Compose and Quickstart deployments
are unchanged. Codemode scripts run on the sandboxd sidecar (`services/sandboxd`) wherever
Pim runs: on Cloudflare, by default, in a per-owner container behind the `SANDBOXD` binding
(`SandboxdContainerDO`); set `PIM_SANDBOXD_URL` (and `PIM_SANDBOXD_SECRET`) instead to reach
an external sidecar.

## Pieces

- `src/index.ts` — the Worker entry: the fetch handler plus the Durable Object classes.
- `src/do/family.ts` and `src/family/` — `ConversationFamilyDO`, what it keeps beside pi's tables, its search export and
  how the Worker hands it chat changes (see "Conversation families").
- `src/do/user-index.ts`, `src/sink/` and `src/search.ts` — each owner's search index, what feeds it and the search route.
- `src/fetch.ts` — routing: `/healthz` and `/readyz` before anything else, then the
  ingress secret (`PIM_INGRESS_SECRET`, the header the proxy sets) when one is
  configured. Live (`/live`, `/api/ws`) and Outpost (`/api/computer/connect`,
  `/api/outpost/connect`) WebSocket upgrades are authenticated here and go straight to
  the owner's `LiveRelayDO` shard (`live:<ownerId>`; unauthenticated upgrades fail
  fast with 401 instead of reaching an object);
  `/snapshot/...` reads answer from the Live hub; everything else is the Gate
  (`createFetchGate`). A successful mutating request wakes the owner's `RunnerDO`
  shard (`runner:<ownerId>`; the legacy unscoped Runner when the route authenticated
  nobody, as public auth and webhook routes do) and the Maintenance object through
  `waitUntil`, after its writes have committed.
- `src/do/live-relay.ts` — `LiveRelayDO`: one hibernating object per owner
  (`live:<ownerId>`) holding that owner's Live browser sockets and Outpost sockets
  (`ctx.acceptWebSocket`, so idle sockets cost no compute). What a wake must rebuild — the Live principal, an Outpost's token — is
  sealed in its storage under the socket's tag, an Outpost's with its session, so a wake keeps
  its incarnation. A `ping` is answered by the runtime without waking the object, and while a
  computer is connected an alarm drops it once it has been silent for 100 seconds. Internal endpoints (`/internal/pulse`,
  `/internal/notice`, `/internal/revoke`, `/internal/say`, `/internal/status`) are how
  the other isolates publish into its hub.
- `src/do/maintenance.ts` — `MaintenanceDO`: an exact-deadline alarm computed by
  `@pim/app`'s `nextMaintenanceDueAt` (the same computation the Node role's timer
  uses), a pass of the portable sweeps when it fires — waking only the Runner shards
  of owners with pending work — and a `/wake` endpoint to
  reschedule when a trigger changes. While a command waits to be taken it also looks again
  30 seconds later and wakes that owner's shard, in case the first wake never arrived;
  it takes owners in turn, 500 a pass, and leaves a command that is not due yet.
  Nothing polls.
- `src/do/runner.ts` — `RunnerDO`: one shard per owner (`runner:<ownerId>`; the legacy
  `runner` name is unscoped), woken on command admission or by maintenance. `/wake`
  records that there is work and answers 202 at once; the drain runs in the object's
  alarm, so a caller that gives up (a Gate's `waitUntil` ends after 30 seconds) takes
  nothing with it. A drain takes the projector, the command relay, the runtime Runner and
  the task settler — each scoped to the shard's owner — to idle, bridges live hints to
  `LiveRelayDO`, and closes its database connections so Neon can suspend. The Runner is
  the real one:
  `@pim/server`'s agent host (model catalog, prompt sections, the tool registry) over
  `@pim/runtime`'s durable Runner, codemode on the sandboxd sidecar (`src/codemode.ts`),
  and the
  Outpost relay bus to `LiveRelayDO` (`src/runtime.ts`'s `liveRelayBusOf`). It is built
  for a drain and stopped at idle, so a sleeping object holds no lease, timer or
  connection. Forge's coding assembly and the host-operations tools are left out (no
  Docker, no host filesystem, no host daemon in workerd): the coding tools answer that
  they cannot run, and no turn depends on them.

  An alarm is armed before a drain begins, so one lost with its isolate is taken up
  again. A drain that makes no progress for two minutes resets the object, and that alarm
  starts over. Afterwards the alarm is armed only for what PostgreSQL still owes the
  shard, from 5 seconds up to 5 minutes apart while nothing moves. A partition that fails
  to open is left for 5 seconds (or until new work arrives for it) and holds up no other.

  To see what a shard is doing, set `PIM_DEBUG_TOKEN` (16 characters or more) and read
  `GET /internal/runner-status?ownerId=o_...` with it in `x-pim-debug`, through the proxy
  where `PIM_INGRESS_SECRET` is set. `lastError` is the latest failure the drain carried
  on past: where it happened, a category, a code where there is a known one (PostgreSQL's
  SQLSTATE, a network code) and the time. `lastStall` is the step a drain stopped at before
  the object was reset. The errors' own words are in the Worker's log only.
- `src/r2-objects.ts` — `R2ObjectStore`, `ObjectStore` over the `OBJECTS` R2 binding.
  Without the binding, `PIM_S3_*` selects `S3ObjectStore`, so a self-hosted `workerd`
  against MinIO or SeaweedFS behaves identically.
- `src/do/sandboxd-container.ts` — `SandboxdContainerDO`: one owner's sandboxd sidecar
  as a Cloudflare Container (`sandboxd:<ownerId>`), started airgapped (`basic`,
  `enableInternet: false`) on first use, asleep after five idle minutes, every fetch
  (WebSocket upgrades included) forwarded to the sidecar on port 8080 once it answers
  `/healthz`. A running container keeps its image until it sleeps and restarts.
- `src/codemode.ts` — codemode on sandboxd: `createWorkerCodemodeSandbox` builds
  `@pim/server`'s sandboxd client from this Worker's `PIM_SANDBOXD_URL` and
  `PIM_SANDBOXD_SECRET` when set, else through the `SANDBOXD` binding to the owner's
  container shard, so scripts run in the Rust psychoscript sidecar
  (`services/sandboxd`), off the Runner's thread. There is no in-Worker QuickJS
  sandbox; without a configured sidecar, codemode cannot run.
- `src/env.ts` — bindings and variables: `DB` (Hyperdrive) or `PIM_DATABASE_URL`,
  `OBJECTS` (R2) or `PIM_S3_*`, `PIM_PUBLIC_URL`, `PIM_INGRESS_SECRET`, and the
  `PIM_KEK_*` keys. The pool is our own (`WorkerPgPool` in `env.ts`), not `pg`'s,
  and it pools nothing: every checkout is a fresh `pg` client, ended on release
  (with one retry when the connection itself fails). In workerd a client reused for
  a second transaction never answers its next `BEGIN`, and `pg`'s pool additionally
  queues checkouts behind a pulse that never comes — both proven against a real
  PostgreSQL by the conformance test below. The Neon pooler or Hyperdrive absorbs a
  connection per checkout. A drained object closes any still open before it sleeps,
  so Neon can suspend.

## Conversation families

`ConversationFamilyDO` (binding `FAMILY`, one object per `family:<ownerId>:<partitionId>`) runs one conversation family
entirely in one Durable Object: pi-durable over `SqlitePiStorage` on the object's SQLite, with the production agent
host. **Every chat this Worker makes is kept in one.** The transaction that makes the chat also registers its partition
in `pim_runtime.partitions` as the object's, under a lease that never expires, so no PostgreSQL Runner claims it
(`src/family/routing.ts`). A fork stays in its parent's family. A chat made before this, or by a Node process, stays on
PostgreSQL; no chat moves between the two, and neither path falls back to the other. The transcript is written in one
place only.

**Do not roll back to a Worker without this routing while objects still hold chats:** an earlier Worker leaves their
commands queued and shows no transcript for them. Hand the families back first (see "Rolling back").

How a family's chat is served, through the same routes and Live frames as any chat:

- **Commands.** The Gate admits each into the application's ledger as always. The owner's `RunnerDO` hands it on
  (`CommandRelay`, `src/family/deliver.ts`): the object stores it before answering, so a failed delivery is made again
  and a repeated one is taken once. This covers messages, stop, fork, queued changes, retries, compaction, approval
  decisions and timeouts, task results, triggers, held retries and coding wakes. The object applies each with the same
  handlers as the PostgreSQL Runner (`@pim/runtime/commands`).
- **Live and history.** `LiveRelayDO` replays a family's `chat:` topic from the family's own log, and the family sends
  new events to it directly, with no PostgreSQL between. `/api/snapshot/chat/<id>`, `read_chat`, retry, fork, task
  settlement and notifications read the family (`App.keptChats`).
- **Shared links and export.** A public shared link and account export read a family's chat from its object, under the
  same share and owner checks as any chat.
- **Stalled runs.** The object stops a run that makes no progress as the Runner does (`PIM_RUN_STALL_MS`,
  `PIM_STOP_GRACE_MS`, `@pim/runtime/watchdog`), on its one alarm. A run that ignores the stop is abandoned and its
  storage closed, so nothing it writes late is kept, and the chat takes the next message.
- **Sidebar.** A new chat is listed from the application's table as soon as it is made, with or without search. A family
  tells its chat's line (busy, queued, context size) at the start and end of a run and when its queue changes
  (`src/family/status.ts`); title, unread and Done come from the application's chat feed.

The object's methods are for this Worker's own code. Each names the scope (`ownerId`, `partitionId`, `kind`).

- A command is stored in the object before it is applied, once per `commandId`. An alarm applies what is pending and
  drives the run with no client attached, and recovers it after a restart. A call that had reached another service is
  not sent again.
- Live events are written in the same transaction as the commit they show, about four times a second while an answer
  streams, and the last 500 of each chat are kept. An older cursor gets `snapshot_required`. A chat's events add a `meta`
  event (`{ busy }`), which the sidebar topic carries for other chats.
- Streamed steps use `sourcePolicy: "progress-markers"`: a marker copies no text and only says that what is shown is out
  of date. The object then reads `pi.live` as it is, and drops what it read if a commit landed meanwhile or the chat
  already shows something as new. Markers are not kept, so after a restart it reads each chat at work again.
- The source outbox keeps every commit until a consumer acknowledges it with `trimOutbox(scope, through, { limit })`.
  Read it with `outbox(scope, { after })`, going on while `more`. The call trims one page, and the alarm trims one page a
  wake until it has trimmed through, so the consumer does not call again. A read from before what was trimmed answers
  `outbox_trimmed`.
- If `sync()` fails, the batches' ids are kept, and the next open says of each whether it landed. pi takes a submission once per
  request id, so a command applied again adds nothing.
- Answers carry `directReply` as under the Runner. It is on every answer, so take what the person was told from
  `replyOfMessage` or `replyOfProjected` (`@pim/shared/transcript`), which leave out text beside a tool call, thinking,
  tool results and failed answers.
- It needs compatibility date 2025-05-05 or later, and PostgreSQL to admit commands and to read the agent for each model
  request. An answer already streaming goes on without it.

### Search over conversation families

With `USER_INDEX` (one `UserIndexDO` per owner) and `SEARCH_QUEUE` bound, each family exports its titles, the person's
messages and the agent's finished replies to its owner's index (`src/sink/`, `src/family/search.ts`). The export shares
the family's one alarm with execution and never holds up a chat: what the index has not applied is kept in the family and
sent again, so a lost queue message or an unreachable index only delays search. The outbox is never trimmed past what
search has read, and a family whose outbox was trimmed before search existed reads its history from its own tables.

- **Chat changes.** Titles, Done, the agent and deletes are read from the application, versioned by the owner's chat
  feed. The Worker hands the feed to the families after a request that changed something, and maintenance retries what
  failed (`src/family/changes.ts`). A deleted chat stops its run and says nothing more.
- **`GET /api/search?q=&limit=&cursor=`** (`src/search.ts`) checks every hit against the application and the family that
  stores it, so deleted, renamed or retried-away text is not returned even before the index hears of it. It answers
  `{ hits, nextCursor, index: { complete, families, behind, unindexedChats, changesPending, degraded } }`: show that the
  results may be partial when `complete` is false. Chats that no family holds are counted in `unindexedChats`; they are
  not searched. It answers 503 when the index does not, and 501 without the bindings. The web sidebar's search lists
  its matches under the chats whose titles match, and says when they may be incomplete.
- **Erasing an account** has each family delete the pictures only its records name and then its storage, then erases the
  owner's index, before the PostgreSQL rows that list the families go. Only the Worker can do this: the Node maintenance
  role leaves an account with families in place. Nothing else collects unreferenced pictures, as before.

### Rolling back

A family's chats can be handed back to PostgreSQL, which then serves them as it serves any chat
(`src/family/handback.ts`):

1. Set `PIM_FAMILY_CHATS=off` and deploy, so new chats are placed on PostgreSQL.
2. As an admin, in a browser session, `GET /api/admin/families` lists who still has families. For each owner,
   `POST /api/admin/families/evacuate` with `{ "ownerId": "o_..." }` hands back at most 20 a request; repeat until
   `remaining` is 0.
3. Only then roll back to a Worker without this routing.

Each result says what became of one family:

- `handed_back` or `already`: PostgreSQL holds it.
- `draining`: `running` tasks are still at work, so nothing of it was handed over. The family now holds new messages,
  which the application keeps and delivers once PostgreSQL holds the chat; a stop and an approval still go through.
  Ask again when the runs have ended. The hold lapses after `drainSeconds` (600 by default, at most 3600) without
  another request, so an abandoned rollback heals itself. A run that stalls is ended by the watchdog as usual.
- `failed`: it is still its object's, untouched. `effects_uncertain` means a task that has not ended made a tool call
  whose outcome is not known: stop that chat, then ask again.

Nothing that is running is handed over, so no model request is paid for twice. A call waiting on a person, a retry
that is not due soon and input queued behind such a call go over as they are.

**For a run that will not end,** add `"stop": true`. It ends the runs at work as the stop button does, except that
messages queued behind them stay queued (they run with the chat's next message), and it never sends a tool call again.
What became of a call that was out stays unknown (`needs_reconciliation` in `pim_runtime.external_operations`).

The object copies its conversations, entries and state to PostgreSQL in one transaction, a page at a time, compares what
was written, and releases the partition's lease. An object lost on the way is woken by its alarm and asks PostgreSQL
which of the two holds the family, waiting for a commit still under way. It keeps its sealed copy until the account is
erased. A PostgreSQL chat is never moved into a family.

`test/family-workerd.test.ts` runs the class in Miniflare against a real PostgreSQL with stand-ins for the model, the
external service and sandboxd: first calling the object directly, then as a deployment's database login with the real
index and queue, then through the public gateway as the web app does.
`pnpm --filter @pim/worker bench` compares a turn's latency and writes on the PostgreSQL path and on a family
(`test/family-bench.test.ts` says how and what it cannot tell).

## Running

```sh
pnpm --filter @pim/worker dev            # wrangler dev, locally in workerd
pnpm --filter @pim/worker deploy:dry-run # the bundle proof: wrangler deploy --dry-run
pnpm --filter @pim/worker test           # unit tests, the bundle build, and Miniflare
```

The full conformance proof is `test/workerd-e2e.test.ts`: the wrangler-built bundle in
real workerd (Miniflare) against a real migrated PostgreSQL and a real S3/MinIO bucket
(or Miniflare R2 when no `PIM_S3_ENDPOINT` is set), with the Compose stand-in model
making a codemode tool call — probes, ingress and auth, an object round-trip, a chat
turn persisted and projected over a real Live WebSocket, an Outpost reconnect, and a
maintenance alarm firing. It runs when `PIM_WORKERD_E2E_DATABASE_URL` is set, and in
CI as the `Workerd smoke` job against PostgreSQL 17 and MinIO services.

Before a real deploy, follow `deploy/cloudflare/README.md`: it has the operator steps
for Neon, R2, secrets and the web app. The database must already be migrated; the
Worker does not run migrations.

## Not yet in workerd

- Scaling pictures down: sharp cannot load, so a whole picture of at most 1 MB, which is what both apps send, is taken
  as it is and a larger one is refused.
- Forge's assembly (coding sandboxes on Docker, the pool scheduler, Amp threads) and
  the host-operations tools: they need a host filesystem, a Docker daemon or a host
  daemon workerd has not got, so the coding tools answer that they cannot run and the
  host-operations tools are not offered. Forge's wakes and costs, the update check,
  and the watch renewals stay with the Node maintenance role.
- Compat routes that need them: the model and boot screens, connector screens and the
  app bridge, the admin screens, computer files and host operations, and diagnostics
  (`src/compat.ts` lists what is served). Their paths answer 404 here.
- The desktop-screen and browser-takeover sockets (`/api/computer/screen`,
  `/api/browser/live`), which the Node Gate bridges in-process.
- Presigned object URLs from an R2 binding (presigning needs the S3 API; set
  `PIM_S3_*` for those).
