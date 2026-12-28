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
  reschedule when a trigger changes. Nothing polls.
- `src/do/runner.ts` — `RunnerDO`: one shard per owner (`runner:<ownerId>`; the legacy
  `runner` name is unscoped), woken on command admission or by maintenance, it
  drains the projector, the command relay, the runtime Runner and the task settler —
  each scoped to the shard's owner — to
  idle, bridges live hints to `LiveRelayDO`, arms an alarm only while work remains, and
  closes its database connections so Neon can suspend. The Runner is the real one:
  `@pim/server`'s agent host (model catalog, prompt sections, the tool registry) over
  `@pim/runtime`'s durable Runner, codemode on the sandboxd sidecar (`src/codemode.ts`),
  and the
  Outpost relay bus to `LiveRelayDO` (`src/runtime.ts`'s `liveRelayBusOf`). It is built
  for a drain and stopped at idle, so a sleeping object holds no lease, timer or
  connection. Forge's coding assembly and the host-operations tools are left out (no
  Docker, no host filesystem, no host daemon in workerd): the coding tools answer that
  they cannot run, and no turn depends on them.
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
